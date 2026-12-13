import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json";
import { home, selfCmd } from "./platform";
import { PROTOCOL, quote, type InstanceInfo } from "./wire";

const USAGE = "Usage: cc-remote daemon <install|uninstall|status|kill <id>|stop>";
const WRAPPER = join(home, ".local/bin/cc-remoted");
const UNIT = join(home, ".config/systemd/user/cc-remoted.service");
const ctl = (...args: string[]) => Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "inherit", stderr: "inherit" }).exitCode ?? 1;
const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
const wantSystemd = () =>
  process.platform === "linux" && !Bun.env.CC_REMOTE_NO_SYSTEMD && home === userInfo().homedir;
const systemdAvailable = () =>
  wantSystemd() && Boolean(Bun.which("systemctl")) &&
  Bun.spawnSync(["systemctl", "--user", "show-environment"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

/** Handles `cc-remote daemon <subcommand>` and `cc-remoted <subcommand>`. */
export async function runDaemonCli(argv: string[]): Promise<number> {
  const [sub, arg] = argv;
  if (!sub || sub === "-h" || sub === "--help") { console.log(USAGE); return 0; }
  if (sub === "version") { console.log(`${pkg.version} (protocol ${PROTOCOL})`); return 0; }

  const { ask, door, serve, startDaemon, waitDaemon } = await import("./daemon");
  const stopDaemon = async (): Promise<boolean> => {
    let pid: number | undefined;
    try { pid = (await ask<{ pid?: number }>({ stop: true })).pid; } catch { return false; }
    for (let i = 0; pid && i < 80; i++) {
      try { process.kill(pid, 0); await Bun.sleep(25); } catch { break; }
    }
    return true;
  };
  const tryAsk = async <T>(req: Parameters<typeof ask>[0], log = console.error): Promise<T | undefined> => {
    try { return await ask<T>(req); } catch { log("daemon: not running"); return undefined; }
  };

  if (sub === "serve") { await serve(); return 0; }
  if (sub === "attach") { await door(); return 0; }
  if (sub === "stop") { console.log((await stopDaemon()) ? "stopped" : "daemon: not running"); return 0; }
  if (sub === "install") {
    if (wantSystemd() && !Bun.which("systemctl")) {
      console.error("cc-remote: systemctl not found in PATH; systemd is required on Linux (set CC_REMOTE_NO_SYSTEMD=1 to run a background daemon)");
      return 1;
    }
    put(WRAPPER, `#!/bin/sh\n# cc-remoted ${pkg.version} protocol=${PROTOCOL}\nexec ${selfCmd().map(quote).join(" ")} daemon "$@"\n`);
    chmodSync(WRAPPER, 0o755);
    let label = "background daemon";
    if (systemdAvailable()) {
      put(UNIT, `[Unit]\nDescription=cc-remote daemon\n\n[Service]\nExecStart=${WRAPPER} serve\nRestart=on-failure\nRestartSec=2\n\n[Install]\nWantedBy=default.target\n`);
      ctl("daemon-reload");
      const code = ctl("enable", "cc-remoted.service") || ctl("restart", "cc-remoted.service");
      if (code !== 0) return code;
      Bun.spawnSync(["loginctl", "enable-linger", userInfo().username], { stdout: "ignore", stderr: "ignore" });
      label = "systemd user service";
    } else await stopDaemon().then(() => startDaemon());
    await waitDaemon();
    console.log(`installed cc-remoted (${label})`);
    return 0;
  }
  if (sub === "uninstall") {
    if (existsSync(UNIT) && systemdAvailable()) {
      ctl("disable", "--now", "cc-remoted.service");
      rmSync(UNIT, { force: true });
      ctl("daemon-reload");
    } else await stopDaemon();
    rmSync(WRAPPER, { force: true });
    console.log("uninstalled cc-remoted");
    return 0;
  }
  if (sub === "status") {
    const s = await tryAsk<{ version: string; protocol: number; pid: number; instances: InstanceInfo[] }>({ status: true }, console.log);
    if (!s) return 1;
    console.log(`daemon: v${s.version} (protocol ${s.protocol}, pid ${s.pid}), ${s.instances.length} instance(s)`);
    for (const i of s.instances) console.log(`  ${i.id}  ${i.state}  pid=${i.pid ?? "-"}  lines=${i.baseSeq}..${i.outSeq}  bytes=${i.bytes}  ${i.cwd}`);
    return 0;
  }
  if (sub === "kill") {
    if (!arg) { console.error("usage: cc-remote daemon kill <id>"); return 1; }
    const res = await tryAsk<{ gone?: boolean }>({ kill: arg });
    if (!res) return 1;
    if (res.gone) { console.error(`not found: ${arg}`); return 1; }
    console.log(`killed ${arg}`);
    return 0;
  }
  console.error(`unknown daemon command: ${sub}\n${USAGE}`);
  return 1;
}
