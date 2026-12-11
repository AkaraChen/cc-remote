#!/usr/bin/env bun
import acpPkg from "@agentclientprotocol/claude-agent-acp/package.json";
import pkg from "../package.json";
import { home, selfCmd, WINDOWS } from "./platform";

const UPDATE_CMD = WINDOWS
  ? "irm https://raw.githubusercontent.com/AkaraChen/cc-remote/main/installer.ps1 | iex"
  : "curl -fsSL https://raw.githubusercontent.com/AkaraChen/cc-remote/main/installer.sh | sh";

const USAGE = `Usage: cc-remote [--host <host>]
       cc-remote [--host <host>] --cli <claude arguments...>
       cc-remote [--host <host>] doctor
       cc-remote daemon <install|uninstall|status|kill <id>|stop>

Claude Code as an ACP agent, with the model on a remote host and the tools on this machine.
Point an ACP client (Zed, paseo, ...) at \`cc-remote --host <host>\`.

  --host <host>    ssh host where claude is installed and logged in
                   (else $CC_REMOTE_HOST, else ~/.config/cc-remote/host)
  --cli <args...>  run claude on the host with these arguments, e.g. --cli auth login
  doctor           check the connection and the remote claude version
  daemon <cmd>     manage the optional server-side reconnect daemon
  -v, --version    print the version
  -h, --help       print this help

  CC_REMOTE_SSH="ssh -p 2222"   ssh command to use, like rsync's RSYNC_RSH
  CC_REMOTE_DAEMON=off          disable the optional server daemon

Update:
  ${UPDATE_CMD}`;

const MIN_CLAUDE = "2.1.248";
function fail(message: string): never {
  console.error(`cc-remote: ${message}`);
  process.exit(1);
}
const older = (a: string, b: string) => {
  const [x, y] = [a, b].map((s) => s.split(/[.-]/).map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! < y![i]!;
  return false;
};

function parse(argv: string[]) {
  const args = { host: undefined as string | undefined, cli: undefined as string[] | undefined, daemon: undefined as string[] | undefined, doctor: false, version: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--cli") { args.cli = argv.slice(i + 1); break; }
    if (a === "daemon") { args.daemon = argv.slice(i + 1); break; }
    if (a === "--host") args.host = argv[++i] ?? fail("--host needs a value");
    else if (a.startsWith("--host=")) args.host = a.slice(7);
    else if (a === "doctor") args.doctor = true;
    else if (a === "-v" || a === "--version") args.version = true;
    else if (a === "-h" || a === "--help") args.help = true;
    else fail(`unknown argument ${a}. See cc-remote --help`);
  }
  return args;
}

async function host(flag?: string): Promise<string> {
  const file = Bun.file(`${home}/.config/cc-remote/host`);
  const found = flag ?? Bun.env.CC_REMOTE_HOST ?? ((await file.exists()) ? (await file.text()).trim() : "");
  return found || fail("no host. Pass --host, set CC_REMOTE_HOST, or write the host to ~/.config/cc-remote/host");
}

async function doctor(target: string) {
  const { daemonEnabled, probeHost, rsh } = await import("./ssh");
  console.log(`cc-remote ${pkg.version} (claude-agent-acp ${acpPkg.version})`);
  console.log(`host: ${target} via ${rsh().join(" ")}`);
  const probe = await probeHost(target, true, 15_000, true);
  if (!probe.claude) fail(`could not run claude on ${target}`);
  console.log(`remote claude: ${probe.claude}`);
  if (older(probe.claude.split(" ")[0]!, MIN_CLAUDE)) fail(`remote claude is older than ${MIN_CLAUDE}. Run \`claude update\` on ${target}.`);
  if (probe.root) console.log(`remote user: root (${probe.sandbox ? "IS_SANDBOX=1" : "bypassPermissions disabled"})`);
  console.log(`daemon: ${!daemonEnabled() ? "disabled" : probe.version ? `${probe.version} (${probe.ms}ms)` : `not installed (${probe.ms}ms)`}`);
  console.log("ok");
}

async function serve(target: string) {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((w: string | Error, ...rest: [{ code?: string }?]) => {
    if (rest[0]?.code !== "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") emitWarning(w, ...(rest as []));
  }) as typeof process.emitWarning;

  const [{ chmodSync, mkdirSync, writeFileSync }, { tmpdir, userInfo }, { join }, { setQueryOptionsTransform }, { acpProtocolsFromEnv, serveAcp }, { remote }, { killAll }, { quote }] = await Promise.all([
    import("node:fs"), import("node:os"), import("node:path"),
    import("@agentclientprotocol/claude-agent-acp"), import("@agentclientprotocol/claude-agent-acp/dist/serve.js"),
    import("./options"), import("./tools"), import("./wire"),
  ]);

  process.on("exit", killAll);
  const name = `claude-${Bun.hash(target).toString(36)}`, command = [...selfCmd(), "--host", target, "--cli"];
  const dir = WINDOWS ? join(tmpdir(), "cc-remote") : `/tmp/cc-remote-${userInfo().uid}`;
  const file = join(dir, WINDOWS ? `${name}.cmd` : name);
  mkdirSync(dir, { recursive: true, ...(WINDOWS ? {} : { mode: 0o700 }) });
  writeFileSync(file, WINDOWS ? `@echo off\r\n${command.map((a) => `"${a}"`).join(" ")} %*\r\n` : `#!/bin/sh\nexec ${command.map(quote).join(" ")} "$@"\n`);
  if (!WINDOWS) chmodSync(file, 0o755);
  process.env.CLAUDE_CODE_EXECUTABLE = file;

  setQueryOptionsTransform(remote(target));
  for (const k of ["log", "info", "warn", "debug"] as const) console[k] = console.error;
  process.on("unhandledRejection", (reason) => console.error("cc-remote: unhandled rejection:", reason));
  const acp = serveAcp(undefined, { protocols: acpProtocolsFromEnv(Bun.env.CLAUDE_AGENT_ACP_PROTOCOL) });
  const shutdown = async () => {
    await acp.dispose().catch((e: unknown) => console.error("cc-remote: cleanup failed:", e));
    process.exit(0);
  };
  acp.closed.then(shutdown);
  process.on("SIGTERM", shutdown).on("SIGINT", shutdown).stdin.resume();
}

const args = parse(process.argv.slice(2));
if (args.help) console.log(USAGE);
else if (args.version) console.log(`${pkg.version} (cc-remote, claude-agent-acp ${acpPkg.version})`);
else if (args.daemon) process.exit(await (await import("./daemon-cli")).runDaemonCli(args.daemon));
else {
  const target = await host(args.host);
  if (args.cli) process.exit(await (await import("./ssh")).runRemote(target, args.cli, process.cwd()));
  else if (args.doctor) await doctor(target);
  else await serve(target);
}
