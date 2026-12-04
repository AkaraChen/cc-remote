import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, openSync, statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { PassThrough } from "node:stream";
import { channel } from "./channel";
import { WINDOWS } from "./platform";
import { proxy, type SpawnLike } from "./proxy";
import { localTranscript } from "./sessions";
import { REMOTE_PATH } from "./wire";

export { REMOTE_PATH };

/** Single-quotes a word for a POSIX shell. */
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Splits a shell-style command string into argv tokens, honoring single quotes, double quotes,
 * and backslash escapes while preserving Windows paths such as `"C:\Program Files\OpenSSH\ssh.exe"`.
 */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quoteChar: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoteChar === "'") {
      if (ch === "'") quoteChar = null;
      else cur += ch;
      continue;
    }
    if (quoteChar === '"') {
      if (ch === '"') { quoteChar = null; continue; }
      if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        cur += input[++i]!;
        continue;
      }
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) { args.push(cur); cur = ""; hasToken = false; }
      continue;
    }
    hasToken = true;
    if (ch === "'" || ch === '"') { quoteChar = ch; continue; }
    if (ch === "\\" && i + 1 < input.length && /[\s'"\\]/.test(input[i + 1]!)) {
      cur += input[++i]!;
      continue;
    }
    cur += ch;
  }
  if (hasToken) args.push(cur);
  return args;
}

/**
 * Client keepalives, so a silent dead link fails in about a minute instead of hanging the protocol.
 * Passed on the command line, so nothing in ~/.ssh/config has to change. OpenSSH keeps the first
 * value it sees: an earlier `-o` in `CC_REMOTE_SSH` still wins, and these beat the config file.
 */
const KEEPALIVE = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
const SSH_VALUE_OPTS = new Set("BbcDEeFIiJLlmOopQRSWw".split(""));

function hasMuxFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") continue;
    if (a === "-M" || a.startsWith("-S")) return true;
    if (a === "-o" || a.startsWith("-o")) {
      const val = a.length > 2 ? a.slice(2) : args[++i] ?? "";
      if (/^control(master|path)[\s=]/i.test(val.trim())) return true;
      continue;
    }
    let takesValue = false;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "M" || ch === "S") return true;
      if (ch === "o") {
        const val = j + 1 < a.length ? a.slice(j + 1) : args[++i] ?? "";
        if (/^control(master|path)[\s=]/i.test(val.trim())) return true;
        takesValue = false;
        break;
      }
      if (SSH_VALUE_OPTS.has(ch)) {
        if (j + 1 === a.length) takesValue = true;
        break;
      }
    }
    if (takesValue) i++;
  }
  return false;
}

const muxFlags = () => [
  "-o", "ControlMaster=auto",
  "-o", `ControlPath=/tmp/cc-remote-${userInfo().uid}-%C`,
  "-o", "ControlPersist=10m",
];

/**
 * The ssh command, like rsync's RSYNC_RSH: `CC_REMOTE_SSH="ssh -p 2222"`, plus keepalives and
 * connection multiplexing (on non-Windows) when that command is ssh and multiplexing isn't already
 * configured. Windows' OpenSSH can't multiplex, so there each session has its own.
 */
export const rsh = () => {
  const custom = Bun.env.CC_REMOTE_SSH ? splitArgs(Bun.env.CC_REMOTE_SSH) : undefined;
  if (custom?.length) {
    const isSsh = /^ssh(\.exe)?$/i.test(custom[0]!.split(/[\\/]/).pop()!);
    if (!isSsh) return custom;
    return [
      ...custom,
      ...(!WINDOWS && !hasMuxFlag(custom.slice(1)) ? muxFlags() : []),
      ...KEEPALIVE,
    ];
  }
  return WINDOWS ? ["ssh", ...KEEPALIVE] : ["ssh", ...muxFlags(), ...KEEPALIVE];
};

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
 * Copies a transcript from stdin into claude's projects folder on the host when missing or smaller
 * than the local copy, replacing via a temporary file so interrupted uploads never corrupt it.
 */
export function uploadCommand(sessionId: string, cwd: string, localBytes: number): string {
  const projects = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;
  const file = `"$P"/${quote(`${sessionId}.jsonl`)}`;
  const bytes = Math.max(0, Math.floor(localBytes));
  return `${enter(cwd)} && P=${projects} && mkdir -p "$P" && F=${file} && if [ ! -f "$F" ] || [ $(wc -c < "$F") -lt ${bytes} ]; then cat > "$F.tmp" && mv "$F.tmp" "$F"; else cat >/dev/null; fi`;
}

/** Asynchronously uploads a local transcript to the host before starting or attaching to claude. */
export function uploadTranscript(
  sshBase: string[],
  sessionId: string,
  cwd: string,
  file: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  let size: number;
  let fd: number;
  try {
    size = statSync(file).size;
    fd = openSync(file, "r");
  } catch {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    const [cmd, ...args] = sshBase;
    let up: ChildProcess;
    try {
      up = spawn(cmd!, [...args, uploadCommand(sessionId, cwd, size)], {
        stdio: [fd, "ignore", "inherit"],
        signal,
        windowsHide: true,
      });
    } catch {
      closeSync(fd);
      return done();
    }
    closeSync(fd);
    up.on("close", done).on("error", done);
  });
}

function spawnAfterUpload(upload: () => Promise<void>, mainCmd: string[], signal?: AbortSignal): SpawnLike {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const events = new EventEmitter();
  let child: ChildProcess | undefined;
  let killed = false;
  let finished = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let stdinEnded = false;

  stdin.on("end", () => { stdinEnded = true; }).on("error", () => {});

  const finish = (code: number | null, sig: NodeJS.Signals | null = null, err?: Error) => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener("abort", onAbort);
    exitCode = code;
    signalCode = sig;
    stdout.end();
    err ? events.emit("error", err) : events.emit("exit", code, sig);
  };

  const onAbort = () => {
    if (finished) return;
    killed = true;
    const r = signal?.reason;
    const err = r instanceof Error ? r : Object.assign(new Error("Aborted"), { name: "AbortError" });
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    finish(null, "SIGTERM", err);
  };

  if (signal?.aborted) {
    queueMicrotask(onAbort);
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
    upload().catch(() => {}).finally(() => {
      if (finished || killed) return;
      const proc = spawn(mainCmd[0]!, mainCmd.slice(1), {
        stdio: ["pipe", "pipe", "pipe"],
        signal,
        windowsHide: true,
      });
      child = proc;
      proc.stdin!.on("error", () => {});
      proc.stderr!.on("data", (chunk) => process.stderr.write(chunk));
      proc.stdout!.on("data", (chunk) => stdout.write(chunk));
      stdin.pipe(proc.stdin!);
      if (stdinEnded && proc.stdin!.writable) proc.stdin!.end();
      proc.on("error", (err) => finish(null, null, err));
      proc.on("close", (code, sig) => finish(code, sig));
    });
  }

  return {
    stdin,
    stdout,
    get killed() { return killed; },
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
    kill: (sig) => {
      if (finished) return false;
      killed = true;
      if (child && child.exitCode === null && child.signalCode === null) child.kill(sig);
      else finish(null, sig);
      return true;
    },
    on: (e, l) => events.on(e, l),
    once: (e, l) => events.once(e, l),
    off: (e, l) => events.off(e, l),
  };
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
    const upload = transcript && resume ? () => uploadTranscript(base, resume, cwd, transcript, options.signal) : undefined;
    const mergedEnv = { ...added, ...env };

    if (useDaemon) {
      const ch = channel({
        ssh: base,
        spawn: { argv: ["claude", ...options.args], cwd: hostDir(cwd), env: mergedEnv },
        signal: options.signal,
        remoteCommand: `${REMOTE_PATH} exec cc-remoted attach`,
        killCommand: (id) => `${REMOTE_PATH} exec cc-remoted kill ${quote(id)}`,
        upload,
      });
      return proxy(ch, { cwd, hostDir: hostDir(cwd), mode: argument(options.args, "--permission-mode") ?? "default" });
    }

    const main = [...base, remoteCommand(options.args, mergedEnv, cwd)];
    if (upload) {
      return proxy(spawnAfterUpload(upload, main, options.signal), {
        cwd,
        hostDir: hostDir(cwd),
        mode: argument(options.args, "--permission-mode") ?? "default",
      });
    }

    const child = spawn(main[0]!, main.slice(1), { stdio: ["pipe", "pipe", "pipe"], signal: options.signal, windowsHide: true });
    child.stderr!.on("data", (chunk) => process.stderr.write(chunk));
    return proxy(child, { cwd, hostDir: hostDir(cwd), mode: argument(options.args, "--permission-mode") ?? "default" });
  };
}
