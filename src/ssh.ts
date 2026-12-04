import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { channel } from "./channel";
import { WINDOWS } from "./platform";
import { proxy } from "./proxy";
import { localTranscript } from "./sessions";

/** Single-quotes a word for a POSIX shell. */
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Client keepalives, so a silent dead link fails in about a minute instead of hanging the protocol.
 * Passed on the command line, so nothing in ~/.ssh/config has to change. OpenSSH keeps the first
 * value it sees: an earlier `-o` in `CC_REMOTE_SSH` still wins, and these beat the config file.
 */
const KEEPALIVE = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];

/**
 * The ssh command, like rsync's RSYNC_RSH: `CC_REMOTE_SSH="ssh -p 2222"`, plus keepalives when
 * that command is ssh. By default sessions share one connection, since an ACP client may open
 * several at once and probe besides. Windows' OpenSSH can't multiplex, so there each session has
 * its own.
 */
export const rsh = () => {
  const custom = Bun.env.CC_REMOTE_SSH?.split(/\s+/).filter(Boolean);
  if (custom?.length) return /^ssh(\.exe)?$/i.test(custom[0]!.split(/[\\/]/).pop()!) ? [...custom, ...KEEPALIVE] : custom;
  if (WINDOWS) return ["ssh", ...KEEPALIVE];
  const socket = `/tmp/cc-remote-${userInfo().uid}-%C`;
  return ["ssh", "-o", "ControlMaster=auto", "-o", `ControlPath=${socket}`, "-o", "ControlPersist=10m", ...KEEPALIVE];
};

/** Native installs of claude live in ~/.local/bin, which non-interactive ssh shells often leave off PATH. */
export const REMOTE_PATH = `PATH="$HOME/.local/bin:$PATH"`;

/** A local path as a POSIX path for the host: `C:\Users\me` becomes `/C/Users/me`. */
const posix = (path: string) => path.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1");

/** The host folder a local directory maps to, relative to the host's home. */
export const hostDir = (cwd: string) => `.cc-remote/ws/${hostname()}${posix(cwd)}`;

/** Enters a stable per-directory folder on the host, so sessions and --continue have a home. */
const enter = (cwd: string) => {
  const dir = `"$HOME"/${quote(hostDir(cwd))}`;
  return `mkdir -p ${dir} && cd ${dir}`;
};

/** The shell command the host runs: enter the folder, then exec claude. */
export function remoteCommand(args: string[], env: Record<string, string>, cwd: string): string {
  const vars = Object.entries(env).map(([k, v]) => quote(`${k}=${v}`));
  return `${enter(cwd)} && ${REMOTE_PATH} exec env ${vars.join(" ")} claude ${args.map(quote).join(" ")}`;
}

/**
 * Copies a transcript from stdin into claude's projects folder on the host, unless one is there.
 * The folder name is claude's: the real path with every non-alphanumeric turned to `-`.
 */
export function uploadCommand(sessionId: string, cwd: string): string {
  const projects = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;
  const file = `"$P"/${quote(`${sessionId}.jsonl`)}`;
  return `${enter(cwd)} && P=${projects} && mkdir -p "$P" && if [ -f ${file} ]; then cat >/dev/null; else cat >${file}; fi`;
}

/** Runs claude on the host with these arguments, for `cc-remote --cli`. */
export function runRemote(host: string, args: string[], cwd: string): Promise<number> {
  const [ssh, ...flags] = rsh();
  const tty = process.stdin.isTTY && process.stdout.isTTY ? "-t" : "-T";
  const child = spawn(ssh!, [...flags, tty, host, remoteCommand(args, {}, cwd)], { stdio: "inherit" });
  return new Promise((done) => child.on("exit", (code) => done(code ?? 1)));
}

const argument = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

export const daemonEnabled = () => Bun.env.CC_REMOTE_DAEMON !== "off";

export type HostProbe = { root?: boolean; sandbox?: boolean; version?: string; ms: number };

const probeCache = new Map<string, { result: HostProbe; until: number }>();

/**
 * Probes remote uid, `IS_SANDBOX`, and (when daemon is enabled) `cc-remoted version` in one SSH
 * round-trip. Caches permanently once daemon version is found (or valid uid when daemon is off),
 * otherwise retries after 60s.
 */
export async function probeHost(host: string, fresh = false, timeoutMs = 4000): Promise<HostProbe> {
  const checkDaemon = daemonEnabled();
  const key = `${host}\0${Bun.env.CC_REMOTE_SSH ?? ""}\0${checkDaemon ? "1" : "0"}`;
  const hit = !fresh ? probeCache.get(key) : undefined;
  if (hit && Date.now() < hit.until) return hit.result;

  const uidCmd = `printf '%s\\t%s\\t' "$(id -u)" "\${IS_SANDBOX:-}"`;
  const cmd = checkDaemon ? `${uidCmd}; ${REMOTE_PATH} cc-remoted version 2>/dev/null || true` : uidCmd;

  const start = Date.now();
  let result: HostProbe;
  try {
    const proc = Bun.spawn([...rsh(), "-T", host, cmd], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        Promise.all([proc.exited, new Response(proc.stdout).text()])
          .then(([code, text]) => ({ code, text }))
          .catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            try { proc.kill(); } catch {}
            resolve(null);
          }, timeoutMs);
        }),
      ]);
      const ms = Date.now() - start;
      if (out && out.code === 0) {
        const parts = out.text.split("\t");
        if (parts.length >= 3 && /^\d+$/.test(parts[0]!)) {
          const root = parts[0] === "0";
          const sandbox = parts[1] === "1";
          const version = checkDaemon ? parts.slice(2).join("\t").trim() || undefined : undefined;
          result = { root, sandbox, ...(version ? { version } : {}), ms };
        } else {
          result = { ms };
        }
      } else {
        result = { ms };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    result = { ms: Date.now() - start };
  }
  const permanent = checkDaemon ? Boolean(result.version) : result.root !== undefined;
  probeCache.set(key, { result, until: permanent ? Infinity : Date.now() + 60_000 });
  return result;
}

/** Backward-compatible alias for `probeHost`. */
export const probeDaemon = (host: string, fresh = false): Promise<HostProbe> => probeHost(host, fresh);

/**
 * The SDK normally spawns claude locally and talks to it over stdin/stdout. We hand it ssh
 * instead; the protocol, tool calls included, rides over the same two pipes.
 */
export function spawner(host: string, cwd: string, env: Record<string, string>, useDaemon = false) {
  return (options: SpawnOptions): SpawnedProcess => {
    // ssh forwards no environment, so pass along what the SDK and ACP added for claude.
    const added = Object.fromEntries(
      Object.entries(options.env).filter(
        (e): e is [string, string] => e[1] !== undefined && process.env[e[0]] !== e[1] && e[0] !== "CLAUDE_CONFIG_DIR",
      ),
    );
    const [ssh, ...flags] = rsh();
    const base = [ssh!, ...flags, "-T", host];

    // A session the host has never seen (a fork, or one a local claude wrote) goes up first.
    const resume = argument(options.args, "--resume");
    const transcript = resume ? localTranscript(resume, cwd) : undefined;
    const upload = transcript && resume ? [...base, uploadCommand(resume, cwd)] : undefined;
    const mergedEnv = { ...added, ...env };

    if (useDaemon) {
      const ch = channel({
        ssh: base,
        spawn: { argv: ["claude", ...options.args], cwd: hostDir(cwd), env: mergedEnv },
        signal: options.signal,
        upload: transcript && upload ? { cmd: upload, file: transcript } : undefined,
      });
      return proxy(ch, { cwd, hostDir: hostDir(cwd), mode: argument(options.args, "--permission-mode") ?? "default" });
    }

    const main = [...base, remoteCommand(options.args, mergedEnv, cwd)];
    let command = main;
    if (transcript && upload) {
      if (WINDOWS) {
        // Windows has no sh to chain the two; there the upload finishes before claude starts.
        const fd = openSync(transcript, "r");
        spawnSync(ssh!, upload.slice(1), { stdio: [fd, "ignore", "inherit"], windowsHide: true });
        closeSync(fd);
      } else {
        command = ["sh", "-c", `${upload.map(quote).join(" ")} <${quote(transcript)}; exec ${main.map(quote).join(" ")}`];
      }
    }

    const child = spawn(command[0]!, command.slice(1), { stdio: ["pipe", "pipe", "pipe"], signal: options.signal, windowsHide: true });
    child.stderr!.on("data", (chunk) => process.stderr.write(chunk));
    return proxy(child, { cwd, hostDir: hostDir(cwd), mode: argument(options.args, "--permission-mode") ?? "default" });
  };
}
