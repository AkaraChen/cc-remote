import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channel } from "../../src/channel";
import { ask } from "../../src/daemon";
import type { SpawnLike } from "../../src/proxy";
import { projectKey } from "../../src/sessions";
import { hostDir, probeHost, rsh, spawner, uploadTranscript } from "../../src/ssh";
import {
  createLineParser,
  encodeMsg,
  PROTOCOL,
  type ClientMsg,
  type InstanceInfo,
  type ServerMsg,
} from "../../src/wire";

const root = mkdtempSync(join(tmpdir(), "cc-remote-daemon-e2e-"));
const mainTs = join(import.meta.dir, "../../src/main.ts");
const fakesshPath = join(import.meta.dir, "fakessh");

const homes: string[] = [];
const daemonPids = new Set<number>();
const children = new Set<ChildProcess>();

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function trackDaemon(home: string): number {
  const pid = Number(readFileSync(join(home, ".cc-remote/daemon.pid"), "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid daemon.pid in ${home}`);
  daemonPids.add(pid);
  return pid;
}

function cleanupSync() {
  for (const c of children) try { c.kill("SIGKILL"); } catch {}
  for (const h of homes) {
    try {
      const p = Number(readFileSync(join(h, ".cc-remote/daemon.pid"), "utf8").trim());
      if (p > 0) daemonPids.add(p);
    } catch {}
  }
  for (const pid of daemonPids) try { process.kill(pid, "SIGKILL"); } catch {}
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}

process.on("exit", cleanupSync);
process.on("SIGINT", () => { cleanupSync(); process.exit(1); });
process.on("SIGTERM", () => { cleanupSync(); process.exit(1); });

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function makeHome(name: string): string {
  const h = join(root, name);
  mkdirSync(join(h, ".local/bin"), { recursive: true });
  homes.push(h);
  return h;
}

function writeScript(path: string, content: string) {
  rmSync(path, { force: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function writeMockClaude(home: string, jsBody: string) {
  writeScript(join(home, ".local/bin/claude"), `#!/usr/bin/env bun\n${jsBody}\n`);
}

function makeSshWrap(home: string, name = "ssh.sh", pidLog?: string, claudeConfigDir?: string): string {
  const p = join(home, name);
  const logLine = pidLog ? `echo $$ >> ${JSON.stringify(pidLog)}\n` : "";
  const cfgLine = claudeConfigDir ? `export CLAUDE_CONFIG_DIR=${JSON.stringify(claudeConfigDir)}\n` : "";
  writeScript(
    p,
    `#!/bin/sh\nexport FAKE_HOST_HOME=${JSON.stringify(home)} REAL_HOME=${JSON.stringify(process.env.HOME ?? "")}\n${cfgLine}${logLine}exec ${JSON.stringify(fakesshPath)} "$@"\n`,
  );
  return p;
}

async function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, mainTs, ...args], {
    env: { ...process.env, HOME: home, CC_REMOTE_NO_SYSTEMD: "1", ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr };
}

function waitExit(proc: SpawnLike, timeoutMs = 10_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for exit")), timeoutMs);
    proc.once("exit", (code: number | null, signal: NodeJS.Signals | null) => { clearTimeout(t); resolve({ code, signal }); });
    proc.once("error", (err: Error) => { clearTimeout(t); reject(err); });
  });
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const orig = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: any[]) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return (orig as any)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { result, stderr: out };
  } finally {
    process.stderr.write = orig;
  }
}

function attachDirect(
  home: string,
  hello: ClientMsg,
  onFirst?: (first: ServerMsg, proc: ChildProcess, send: (msg: ClientMsg) => void) => void,
) {
  return new Promise<{ code: number | null; first: ServerMsg; msgs: ServerMsg[] }>((resolve, reject) => {
    const proc = spawn(join(home, ".local/bin/cc-remoted"), ["attach"], {
      env: { ...process.env, HOME: home, CC_REMOTE_NO_SYSTEMD: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(proc);
    let first: ServerMsg | undefined;
    const msgs: ServerMsg[] = [];
    const send = (msg: ClientMsg) => { if (proc.stdin!.writable) proc.stdin!.write(encodeMsg(msg)); };
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("attachDirect timeout")); }, 8000);
    const parser = createLineParser((line) => {
      if (!line) return;
      const msg = JSON.parse(line) as ServerMsg;
      if (!first) {
        first = msg;
        onFirst?.(msg, proc, send);
      } else {
        msgs.push(msg);
      }
    });
    proc.stdout!.on("data", parser.push);
    proc.on("close", (code) => {
      clearTimeout(timer);
      children.delete(proc);
      if (!first) return reject(new Error(`attach closed without response (code=${code})`));
      resolve({ code, first, msgs });
    });
    send(hello);
  });
}

async function pollUntil<T>(fn: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(25)) {
    const v = await fn();
    if (v !== undefined) return v;
  }
  throw new Error("pollUntil timed out");
}

async function step(name: string, fn: () => Promise<void>) {
  const t0 = Date.now();
  await fn();
  console.log(`PASS ${name} (${Date.now() - t0}ms)`);
}

// 1. No daemon zero regression (CC_REMOTE_DAEMON=off & uninstalled host)
await step("1. no-daemon zero regression", async () => {
  const h1 = makeHome("h1");
  writeMockClaude(h1, `
    import { createInterface } from "node:readline";
    console.log(JSON.stringify({ type: "system", subtype: "init" }));
    createInterface({ input: process.stdin }).on("line", (l) => {
      console.log(JSON.stringify({ echo: l }));
      if (l === "quit") process.exit(0);
    });
  `);
  const wrap1 = makeSshWrap(h1);
  const prevSsh = Bun.env.CC_REMOTE_SSH, prevDaemon = Bun.env.CC_REMOTE_DAEMON;
  try {
    Bun.env.CC_REMOTE_SSH = wrap1;
    Bun.env.CC_REMOTE_DAEMON = "off";
    const ac = new AbortController();
    const proc = spawner("fakehost", join(root, "cwd1"), {}, false)({ command: "claude", args: [], signal: ac.signal, env: {} });
    const lines: string[] = [];
    proc.stdout!.on("data", (c: Buffer) => lines.push(c.toString("utf8")));
    proc.stdin!.write("ping\nquit\n");
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("no-daemon exit timeout")), 5000);
      proc.once("exit", () => { clearTimeout(t); res(); });
    });
    const out = lines.join("");
    assert(out.includes('"echo":"ping"') && out.includes('"echo":"quit"'), `unexpected direct ssh output: ${out}`);
    assert(!existsSync(join(h1, ".cc-remote/daemon.db")), "daemon.db should not exist");
    assert(!existsSync(join(h1, ".cc-remote/daemon.sock")), "daemon.sock should not exist");

    const h1b = makeHome("h1b");
    Bun.env.CC_REMOTE_SSH = makeSshWrap(h1b);
    delete Bun.env.CC_REMOTE_DAEMON;
    const probe = await probeHost("fakehost-no-daemon", true);
    assert(!probe.version, `expected uninstalled host, got ${probe.version}`);
  } finally {
    if (prevSsh === undefined) delete Bun.env.CC_REMOTE_SSH; else Bun.env.CC_REMOTE_SSH = prevSsh;
    if (prevDaemon === undefined) delete Bun.env.CC_REMOTE_DAEMON; else Bun.env.CC_REMOTE_DAEMON = prevDaemon;
  }
});

// 2. Mid-stream reconnect (kill -9 on ssh)
await step("2. mid-stream reconnect across kill -9", async () => {
  const h2 = makeHome("h2");
  assert((await runCli(h2, ["daemon", "install"])).code === 0, "install h2");
  trackDaemon(h2);

  const claudePidLog = join(h2, "claude-pid.log");
  const stdinLog = join(h2, "stdin.log");
  const sshPidLog = join(h2, "ssh-pids.log");
  writeMockClaude(h2, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    appendFileSync(${JSON.stringify(claudePidLog)}, process.pid + "\\n");
    console.log(JSON.stringify({ type: "init", pid: process.pid }));
    createInterface({ input: process.stdin }).on("line", (l) => {
      appendFileSync(${JSON.stringify(stdinLog)}, l + "\\n");
      console.log(JSON.stringify({ type: "ack", line: l }));
      if (l === "quit") process.exit(0);
    });
    for (let i = 1; i <= 40; i++) {
      console.log(JSON.stringify({ type: "tick", n: i }));
      await Bun.sleep(20);
    }
  `);
  const wrap = makeSshWrap(h2, "ssh.sh", sshPidLog);
  const ch = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h2", env: {} } });

  let exitedEarly = false;
  const exitP = waitExit(ch).then((r) => { exitedEarly = true; return r; });
  const msgs: any[] = [];
  let buf = "", killedSsh = false, sentDuring = false, sentQuit = false;
  let beforeAck = false, duringAck = false;

  ch.stdout!.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      msgs.push(m);
      if (m.type === "ack" && m.line === "before") beforeAck = true;
      if (m.type === "ack" && m.line === "during") duringAck = true;
    }
  });

  ch.stdin!.write("before\n");
  await pollUntil(async () => (beforeAck && msgs.some((m) => m.type === "tick" && m.n >= 10) ? true : undefined));
  assert(!exitedEarly, "channel exited before disconnect test");

  const sshPid1 = Number(readFileSync(sshPidLog, "utf8").trim().split("\n").at(-1));
  process.kill(sshPid1, "SIGKILL");
  killedSsh = true;
  await Bun.sleep(60);
  ch.stdin!.write("during\n");
  sentDuring = true;

  await pollUntil(async () => (duringAck && msgs.some((m) => m.type === "tick" && m.n === 40) ? true : undefined), 8000);
  assert(!exitedEarly, "channel exited mid-stream on ssh kill");
  ch.stdin!.write("quit\n");
  sentQuit = true;
  const res = await exitP;
  assert(killedSsh && sentDuring && sentQuit && res.code === 0, `unexpected exit code ${res.code}`);

  const ticks = msgs.filter((m) => m.type === "tick").map((m) => m.n);
  assert(ticks.length === 40 && ticks.every((n, i) => n === i + 1), `ticks mismatch: count=${ticks.length}`);
  assert(readFileSync(claudePidLog, "utf8").trim().split("\n").length === 1, "claude respawned across disconnect");
  assert(readFileSync(sshPidLog, "utf8").trim().split("\n").length >= 2, "expected reconnect ssh process");
  assert(readFileSync(stdinLog, "utf8").trim().split("\n").join(",") === "before,during,quit", `stdin mismatch: ${readFileSync(stdinLog, "utf8")}`);
});

// 3. Uplink lossless delivery & idempotency across lost ack_in / duplicate seq
await step("3. uplink lossless delivery and daemon idempotency", async () => {
  const h3 = makeHome("h3");
  assert((await runCli(h3, ["daemon", "install"])).code === 0, "install h3");
  trackDaemon(h3);

  const stdinLog = join(h3, "stdin.log");
  writeMockClaude(h3, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", (l) => {
      appendFileSync(${JSON.stringify(stdinLog)}, l + "\\n");
      console.log(JSON.stringify({ echo: l }));
      if (l === "quit") process.exit(0);
    });
  `);

  const attemptFile = join(h3, "attempt.txt");
  const sabotageSsh = join(h3, "sabotage-ackin-ssh");
  writeScript(sabotageSsh, `#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const n = (existsSync(${JSON.stringify(attemptFile)}) ? Number(readFileSync(${JSON.stringify(attemptFile)}, "utf8")) : 0) + 1;
writeFileSync(${JSON.stringify(attemptFile)}, String(n));
const env = { ...process.env, FAKE_HOST_HOME: ${JSON.stringify(h3)}, REAL_HOME: process.env.HOME ?? "" };
if (n === 1) {
  const child = spawn(${JSON.stringify(fakesshPath)}, process.argv.slice(2), { env, stdio: ["pipe", "pipe", "inherit"] });
  process.stdin.pipe(child.stdin!);
  let buf = "";
  child.stdout!.on("data", (c: Buffer) => {
    buf += c.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "ack_in") {
        // Daemon already processed 'in' and emitted ack_in; kill ssh before forwarding ack_in.
        child.kill("SIGKILL");
        process.exit(255);
      }
      process.stdout.write(line + "\\n");
    }
  });
} else {
  const child = spawn(${JSON.stringify(fakesshPath)}, process.argv.slice(2), { env, stdio: "inherit" });
  child.on("close", (code) => process.exit(code ?? 1));
}
`);

  const ch = channel({ ssh: [sabotageSsh, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h3", env: {} } });
  let out = "";
  ch.stdout!.on("data", (c: Buffer) => { out += c.toString("utf8"); });
  ch.stdin!.write("once\n");
  await pollUntil(async () => (Number(existsSync(attemptFile) ? readFileSync(attemptFile, "utf8") : "0") >= 2 && out.includes('"echo":"once"') ? true : undefined), 8000);
  ch.stdin!.write("twice\nquit\n");
  const res = await waitExit(ch, 8000);
  assert(res.code === 0, `expected exit 0, got ${res.code}`);
  assert(readFileSync(stdinLog, "utf8").trim().split("\n").join(",") === "once,twice,quit", `duplicate uplink: ${readFileSync(stdinLog, "utf8")}`);

  // Also verify daemon directly ignores duplicate/stale seq <= inst.inSeq.
  const rawLog = join(h3, "raw-stdin.log");
  writeMockClaude(h3, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", (l) => {
      appendFileSync(${JSON.stringify(rawLog)}, l + "\\n");
      if (l === "quit") process.exit(0);
    });
  `);
  const dupRes = await attachDirect(
    h3,
    { type: "hello", protocol: PROTOCOL, id: randomUUID(), out: 0, spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h3-raw", env: {} } },
    (first, _proc, send) => {
      assert(first.type === "ok" && first.in === 0, `unexpected first: ${JSON.stringify(first)}`);
      send({ type: "in", seq: 1, line: "raw1" });
      send({ type: "in", seq: 1, line: "raw1-dup" });
      send({ type: "in", seq: 2, line: "quit" });
      send({ type: "in", seq: 2, line: "quit-dup" });
    },
  );
  assert(dupRes.msgs.some((m) => m.type === "exit" && m.code === 0), "raw idempotency exit missing");
  assert(readFileSync(rawLog, "utf8").trim().split("\n").join(",") === "raw1,quit", `daemon accepted duplicate seq: ${readFileSync(rawLog, "utf8")}`);
});

// 4. >256 KiB large output and >64 KiB single line across disconnect
await step("4. >256 KiB large output and >64 KiB single line across disconnect", async () => {
  const h4 = makeHome("h4");
  assert((await runCli(h4, ["daemon", "install"])).code === 0, "install h4");
  trackDaemon(h4);

  const lineA = "A".repeat(255) + "\n"; // 256 bytes
  const part1 = lineA.repeat(64) + "PAUSE\n"; // ~16 KiB
  const bigSingleLine = JSON.stringify({ type: "big", payload: "K".repeat(96 * 1024) }) + "\n"; // >96 KiB single line
  const part2Lines: string[] = [bigSingleLine];
  for (let i = 0; i < 1200; i++) part2Lines.push(`B_${String(i).padStart(4, "0")}_${"X".repeat(250)}\n`); // ~312 KiB
  const part2 = part2Lines.join("") + "END\n";
  const expected = Buffer.from(part1 + part2, "utf8");
  assert(expected.length > 350 * 1024, "expected payload > 350 KiB");

  writeMockClaude(h4, `
    const lineA = "A".repeat(255) + "\\n";
    process.stdout.write(lineA.repeat(64) + "PAUSE\\n");
    await Bun.sleep(200);
    process.stdout.write(JSON.stringify({ type: "big", payload: "K".repeat(96 * 1024) }) + "\\n");
    for (let i = 0; i < 1200; i++) process.stdout.write("B_" + String(i).padStart(4, "0") + "_" + "X".repeat(250) + "\\n");
    process.stdout.write("END\\n");
    process.stdout.end(() => process.exit(0));
  `);
  const sshPidLog = join(h4, "ssh-pids.log");
  const ch = channel({ ssh: [makeSshWrap(h4, "ssh.sh", sshPidLog), "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h4", env: {} } });

  const chunks: Buffer[] = [];
  let killed = false;
  ch.stdout!.on("data", (c: Buffer) => {
    chunks.push(c);
    if (!killed && Buffer.concat(chunks).toString("utf8").includes("PAUSE\n")) {
      killed = true;
      const pid = Number(readFileSync(sshPidLog, "utf8").trim().split("\n").at(-1));
      process.kill(pid, "SIGKILL");
    }
  });

  const res = await waitExit(ch, 10_000);
  assert(killed && res.code === 0, `large replay failed: killed=${killed} code=${res.code}`);
  const got = Buffer.concat(chunks);
  assert(Buffer.compare(got, expected) === 0, `large replay byte mismatch: got=${got.length} expected=${expected.length}`);
});

// 5. Pre-ack disconnect avoids duplicate spawn
await step("5. pre-ack disconnect avoids duplicate spawn", async () => {
  const h5 = makeHome("h5");
  assert((await runCli(h5, ["daemon", "install"])).code === 0, "install h5");
  trackDaemon(h5);

  const spawnsLog = join(h5, "spawns.log");
  writeMockClaude(h5, `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(spawnsLog)}, process.pid + "\\n");
    process.stdout.write('{"type":"init","seq":0}\\n');
    for (let i = 1; i <= 5; i++) process.stdout.write(JSON.stringify({ type: "tick", n: i }) + "\\n");
    await Bun.sleep(200);
    process.exit(0);
  `);

  const attemptFile = join(h5, "attempt.txt");
  const sabotageSsh = join(h5, "sabotage-ssh");
  writeScript(sabotageSsh, `#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const n = (existsSync(${JSON.stringify(attemptFile)}) ? Number(readFileSync(${JSON.stringify(attemptFile)}, "utf8")) : 0) + 1;
writeFileSync(${JSON.stringify(attemptFile)}, String(n));
const env = { ...process.env, FAKE_HOST_HOME: ${JSON.stringify(h5)}, REAL_HOME: process.env.HOME ?? "" };
if (n === 1) {
  const child = spawn(${JSON.stringify(fakesshPath)}, process.argv.slice(2), { env, stdio: ["pipe", "pipe", "inherit"] });
  process.stdin.pipe(child.stdin!);
  child.stdout!.once("data", () => {
    // Daemon already received hello+spawn and emitted ok; kill before forwarding ok to client.
    child.kill("SIGKILL");
    process.exit(255);
  });
} else {
  const child = spawn(${JSON.stringify(fakesshPath)}, process.argv.slice(2), { env, stdio: "inherit" });
  child.on("close", (code) => process.exit(code ?? 1));
}
`);

  const ch = channel({ ssh: [sabotageSsh, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h5", env: {} } });
  const chunks: Buffer[] = [];
  ch.stdout!.on("data", (c: Buffer) => chunks.push(c));
  const res = await waitExit(ch, 8000);
  assert(res.code === 0, `expected exit 0, got ${res.code}`);
  assert(Number(readFileSync(attemptFile, "utf8")) === 2, "expected 2 ssh attempts");
  assert(readFileSync(spawnsLog, "utf8").trim().split("\n").length === 1, "claude was spawned more than once");
  const out = Buffer.concat(chunks).toString("utf8");
  assert(out.startsWith('{"type":"init","seq":0}\n'), `lost init line: ${out.slice(0, 80)}`);
  for (let i = 1; i <= 5; i++) assert(out.includes(`"n":${i}`), `missing tick ${i}`);
});

// 6. Active close (kill & AbortSignal) immediately kills remote instance and cleans spool
await step("6. active close immediately kills remote instance and drops spool", async () => {
  const h6 = makeHome("h6");
  assert((await runCli(h6, ["daemon", "install"])).code === 0, "install h6");
  trackDaemon(h6);
  const dDir = join(h6, ".cc-remote");

  writeMockClaude(h6, `
    console.log(JSON.stringify({ type: "ready", pid: process.pid }));
    setInterval(() => {}, 1000);
  `);

  const sshPidLog = join(h6, "ssh-pids.log");
  const wrap = makeSshWrap(h6, "ssh.sh", sshPidLog);

  // A. Connected channel.kill()
  const chA = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h6a", env: {} } });
  let outA = "";
  chA.stdout!.on("data", (c: Buffer) => { outA += c.toString("utf8"); });
  await pollUntil(async () => (outA.includes('"ready"') ? true : undefined));
  const pidA = JSON.parse(outA.trim().split("\n")[0]!).pid as number;
  assert(alive(pidA), "pidA should be alive");
  const exitPA = waitExit(chA);
  chA.kill("SIGTERM");
  await exitPA;
  await pollUntil(async () => {
    const s = await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir);
    return !alive(pidA) && s.instances.length === 0 ? true : undefined;
  });

  // B. Disconnected channel.kill() sends async cc-remoted kill
  const chB = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h6b", env: {} } });
  let outB = "";
  chB.stdout!.on("data", (c: Buffer) => { outB += c.toString("utf8"); });
  await pollUntil(async () => (outB.includes('"ready"') ? true : undefined));
  const pidB = JSON.parse(outB.trim().split("\n")[0]!).pid as number;
  process.kill(Number(readFileSync(sshPidLog, "utf8").trim().split("\n").at(-1)), "SIGKILL");
  await Bun.sleep(30);
  const exitPB = waitExit(chB);
  chB.kill("SIGTERM");
  await exitPB;
  await pollUntil(async () => {
    const s = await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir);
    return !alive(pidB) && s.instances.length === 0 ? true : undefined;
  });

  // C. AbortSignal kills remote instance
  const ac = new AbortController();
  const chC = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h6c", env: {} }, signal: ac.signal });
  let outC = "";
  chC.stdout!.on("data", (c: Buffer) => { outC += c.toString("utf8"); });
  await pollUntil(async () => (outC.includes('"ready"') ? true : undefined));
  const pidC = JSON.parse(outC.trim().split("\n")[0]!).pid as number;
  const exitPC = waitExit(chC);
  ac.abort(new Error("cancelled"));
  await exitPC.catch(() => {});
  await pollUntil(async () => {
    const s = await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir);
    return !alive(pidC) && s.instances.length === 0 ? true : undefined;
  });
});

// 7. True exit code and stderr fidelity (startup crash, offline crash, signal)
await step("7. true exit code and stderr fidelity", async () => {
  const h7 = makeHome("h7");
  assert((await runCli(h7, ["daemon", "install"])).code === 0, "install h7");
  trackDaemon(h7);

  // A. Startup crash with non-zero code and stderr
  writeMockClaude(h7, `
    process.stderr.write("fatal startup error\\n");
    process.exit(42);
  `);
  const wrap = makeSshWrap(h7);
  const startup = await captureStderr(async () => {
    const ch = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h7a", env: {} } });
    return waitExit(ch, 5000);
  });
  assert(startup.result.code === 42, `expected exit code 42, got ${startup.result.code}`);
  assert(startup.stderr.includes("fatal startup error"), `missing startup stderr: ${startup.stderr}`);
  await pollUntil(async () => ((await ask<{ instances: InstanceInfo[] }>({ status: true }, join(h7, ".cc-remote"))).instances.length === 0 ? true : undefined));

  // B. Offline crash while ssh disconnected replays remaining stdout + stderr tail + exit code
  const sshPidLog = join(h7, "ssh-pids.log");
  const wrapLog = makeSshWrap(h7, "ssh-log.sh", sshPidLog);
  writeMockClaude(h7, `
    process.stdout.write("READY\\n");
    await Bun.sleep(250);
    process.stdout.write("OFFLINE_OUT\\n");
    process.stderr.write("offline crash tail\\n");
    process.exit(7);
  `);
  const offline = await captureStderr(async () => {
    const ch = channel({ ssh: [wrapLog, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h7b", env: {} } });
    let out = "", killed = false;
    ch.stdout!.on("data", (c: Buffer) => {
      out += c.toString("utf8");
      if (!killed && out.includes("READY\n")) {
        killed = true;
        process.kill(Number(readFileSync(sshPidLog, "utf8").trim().split("\n").at(-1)), "SIGKILL");
      }
    });
    const res = await waitExit(ch, 8000);
    return { res, out, killed };
  });
  assert(offline.result.killed && offline.result.res.code === 7, `expected exit 7, got ${offline.result.res.code}`);
  assert(offline.result.out === "READY\nOFFLINE_OUT\n", `unexpected offline stdout: ${JSON.stringify(offline.result.out)}`);
  assert(offline.stderr.includes("offline crash tail"), `missing offline stderr: ${offline.stderr}`);

  // C. Signal exit propagation
  writeMockClaude(h7, `
    process.stdout.write("RUN\\n");
    await Bun.sleep(80);
    process.kill(process.pid, "SIGKILL");
  `);
  const chSig = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h7c", env: {} } });
  const sigRes = await waitExit(chSig, 5000);
  assert(sigRes.code === null && sigRes.signal === "SIGKILL", `expected SIGKILL, got ${JSON.stringify(sigRes)}`);
  await pollUntil(async () => ((await ask<{ instances: InstanceInfo[] }>({ status: true }, join(h7, ".cc-remote"))).instances.length === 0 ? true : undefined));
});

// 8. --steal takeover mutual exclusion
await step("8. --steal takeover kicks old client cleanly without fighting", async () => {
  const h8 = makeHome("h8");
  assert((await runCli(h8, ["daemon", "install"])).code === 0, "install h8");
  trackDaemon(h8);
  const dDir = join(h8, ".cc-remote");

  writeMockClaude(h8, `
    import { createInterface } from "node:readline";
    console.log("READY");
    createInterface({ input: process.stdin }).on("line", (l) => {
      console.log("ECHO:" + l);
      if (l === "QUIT") process.exit(0);
    });
  `);

  const sshPidLog = join(h8, "ssh-pids.log");
  const wrap = makeSshWrap(h8, "ssh.sh", sshPidLog);
  const chA = channel({ ssh: [wrap, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h8", env: {} } });
  let outA = "";
  chA.stdout!.on("data", (c: Buffer) => { outA += c.toString("utf8"); });
  await pollUntil(async () => (outA.includes("READY\n") ? true : undefined));

  const s = await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir);
  assert(s.instances.length === 1, "expected 1 instance");
  const inst = s.instances[0]!;

  // Non-steal attach receives busy and leaves Client A intact.
  const noSteal = await attachDirect(h8, { type: "hello", protocol: PROTOCOL, id: inst.id, out: 1 });
  assert(noSteal.first.type === "error" && noSteal.first.code === "busy", `expected busy, got ${JSON.stringify(noSteal.first)}`);

  // Simulate another client stealing the same session id via steal: true.
  const exitPA = waitExit(chA, 5000);
  const stealRes = await attachDirect(
    h8,
    { type: "hello", protocol: PROTOCOL, id: inst.id, out: 1, steal: true },
    (first, _proc, send) => {
      assert(first.type === "ok", `steal failed: ${JSON.stringify(first)}`);
      send({ type: "in", seq: 1, line: "AFTER_STEAL" });
      send({ type: "in", seq: 2, line: "QUIT" });
    },
  );
  const resA = await exitPA;
  assert(resA.code === 1, `expected stolen old client to exit with code 1, got ${resA.code}`);
  assert(
    stealRes.msgs.some((m) => m.type === "out" && m.line === "ECHO:AFTER_STEAL") &&
      stealRes.msgs.some((m) => m.type === "exit" && m.code === 0),
    `steal session did not complete cleanly: ${JSON.stringify(stealRes.msgs)}`,
  );
  // Wait briefly and verify Client A did not attempt any reconnects after being stolen.
  const sshCountAfter = readFileSync(sshPidLog, "utf8").trim().split("\n").length;
  await Bun.sleep(300);
  assert(readFileSync(sshPidLog, "utf8").trim().split("\n").length === sshCountAfter, "stolen client reconnected");
});

// 9. Spool trim (CC_REMOTE_SPOOL_BYTES=1024)
await step("9. spool trim enforces cap and returns gone for trimmed or out-of-range seq", async () => {
  const h9 = makeHome("h9");
  assert((await runCli(h9, ["daemon", "install"], { CC_REMOTE_SPOOL_BYTES: "1024" })).code === 0, "install h9");
  trackDaemon(h9);

  writeMockClaude(h9, `
    import { createInterface } from "node:readline";
    process.stdout.write("READY\\n");
    createInterface({ input: process.stdin }).on("line", async (l) => {
      if (l === "FLOOD") {
        for (let b = 0; b < 40; b++) {
          let batch = "";
          for (let i = 0; i < 4; i++) batch += "F" + String(b * 4 + i).padStart(4, "0") + "_" + "Z".repeat(121) + "\\n";
          process.stdout.write(batch);
          await Bun.sleep(2);
        }
        process.stdout.write("AFTER_FLOOD\\n");
      }
      if (l === "QUIT") process.exit(0);
    });
  `);

  const id = randomUUID();
  const dDir = join(h9, ".cc-remote");
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(join(h9, ".local/bin/cc-remoted"), ["attach"], {
      env: { ...process.env, HOME: h9, CC_REMOTE_NO_SYSTEMD: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(proc);
    let sentFlood = false;
    const t = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("flood attach timeout")); }, 8000);
    const parser = createLineParser((raw) => {
      const m = JSON.parse(raw) as ServerMsg;
      if (m.type === "out" && m.line === "READY" && !sentFlood) {
        sentFlood = true;
        proc.stdin!.write(encodeMsg({ type: "in", seq: 1, line: "FLOOD" }));
      }
      if (m.type === "out" && m.line === "AFTER_FLOOD") {
        clearTimeout(t);
        proc.kill("SIGKILL");
        children.delete(proc);
        resolve();
      }
    });
    proc.stdout!.on("data", parser.push);
    proc.stdin!.write(encodeMsg({ type: "hello", protocol: PROTOCOL, id, out: 0, spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h9", env: {} } }));
  });

  const inst1 = await pollUntil(async () => {
    const s = await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir);
    const inst = s.instances.find((x) => x.id === id);
    return inst?.state === "detached" ? inst : undefined;
  });
  assert(inst1.baseSeq > 0 && inst1.bytes <= 1024, `expected trimmed baseSeq>0 and bytes<=1024, got ${JSON.stringify(inst1)}`);

  const goneLow = await attachDirect(h9, { type: "hello", protocol: PROTOCOL, id, out: 0 });
  assert(goneLow.first.type === "error" && goneLow.first.code === "gone", `expected gone for out=0, got ${JSON.stringify(goneLow.first)}`);

  const goneHigh = await attachDirect(h9, { type: "hello", protocol: PROTOCOL, id, out: inst1.outSeq + 5 });
  assert(goneHigh.first.type === "error" && goneHigh.first.code === "gone", `expected gone for out>outSeq, got ${JSON.stringify(goneHigh.first)}`);

  const okRes = await attachDirect(h9, { type: "hello", protocol: PROTOCOL, id, out: inst1.baseSeq }, (first, _proc, send) => {
    assert(first.type === "ok", `unexpected first: ${JSON.stringify(first)}`);
    send({ type: "in", seq: 2, line: "QUIT" });
  });
  assert(
    okRes.msgs.some((m) => m.type === "out" && m.line === "AFTER_FLOOD") &&
      okRes.msgs.some((m) => m.type === "exit" && m.code === 0),
    `expected tail replay + exit 0, got ${JSON.stringify(okRes.msgs)}`,
  );
});

// 10. Protocol mismatch (v1/v999/refused) fails fast without reconnect loop
await step("10. protocol mismatch fails fast without reconnect", async () => {
  const h10 = makeHome("h10");
  for (const [name, payload] of [
    ["future-proto", '{"type":"ok","protocol":999,"in":0}'],
    ["legacy-v1", '{"error":"invalid request"}'],
    ["refused", '{"type":"error","code":"refused","message":"protocol mismatch; run cc-remote daemon install on host"}'],
  ] as const) {
    const countFile = join(h10, `${name}-count.txt`);
    const badSsh = join(h10, `${name}-ssh`);
    writeScript(badSsh, `#!/bin/sh
n=$(( $(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0) + 1 ))
echo "$n" > ${JSON.stringify(countFile)}
printf '%s\n' ${JSON.stringify(payload)}
sleep 5
`);
    const t0 = Date.now();
    const ch = channel({ ssh: [badSsh, "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h10", env: {} } });
    const res = await waitExit(ch, 3000);
    const elapsed = Date.now() - t0;
    assert(res.code === 1 && elapsed < 1500, `${name}: expected fast code=1 exit, got code=${res.code} in ${elapsed}ms`);
    assert(Number(readFileSync(countFile, "utf8").trim()) === 1, `${name}: channel retried on mismatch`);
  }
});

// 11. Exited instance replays remaining tail and returns gone after delivery
await step("11. exited instance tail replay and gone after delivery", async () => {
  const h11 = makeHome("h11");
  assert((await runCli(h11, ["daemon", "install"])).code === 0, "install h11");
  trackDaemon(h11);

  writeMockClaude(h11, `
    process.stdout.write("LINE1\\n");
    await Bun.sleep(150);
    process.stdout.write("LINE2\\nTAIL\\n");
    process.exit(0);
  `);

  const id = randomUUID();
  const dDir = join(h11, ".cc-remote");
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(join(h11, ".local/bin/cc-remoted"), ["attach"], {
      env: { ...process.env, HOME: h11, CC_REMOTE_NO_SYSTEMD: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(proc);
    const t = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("timeout waiting LINE1")); }, 5000);
    const parser = createLineParser((raw) => {
      const m = JSON.parse(raw) as ServerMsg;
      if (m.type === "out" && m.line === "LINE1") {
        clearTimeout(t);
        proc.kill("SIGKILL");
        children.delete(proc);
        resolve();
      }
    });
    proc.stdout!.on("data", parser.push);
    proc.stdin!.write(encodeMsg({ type: "hello", protocol: PROTOCOL, id, out: 0, spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h11", env: {} } }));
  });

  const exitedInst = await pollUntil(async () => {
    const s = await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir);
    const found = s.instances.find((i) => i.id === id);
    return found?.state === "exited" ? found : undefined;
  });

  const tailRes = await attachDirect(h11, { type: "hello", protocol: PROTOCOL, id, out: 1 });
  assert(tailRes.first.type === "ok", `expected ok, got ${JSON.stringify(tailRes.first)}`);
  const tailOut = tailRes.msgs.filter((m) => m.type === "out").map((m) => (m as Extract<ServerMsg, { type: "out" }>).line);
  assert(tailOut.join(",") === "LINE2,TAIL", `unexpected tail lines: ${tailOut.join(",")}`);
  assert(tailRes.msgs.some((m) => m.type === "exit" && m.code === 0), "expected exit 0 after tail");
  await pollUntil(async () => ((await ask<{ instances: InstanceInfo[] }>({ status: true }, dDir)).instances.length === 0 ? true : undefined));

  const endRes = await attachDirect(h11, { type: "hello", protocol: PROTOCOL, id, out: exitedInst.outSeq });
  assert(endRes.first.type === "error" && endRes.first.code === "gone", `expected gone at end, got ${JSON.stringify(endRes.first)}`);
});

// 12. CC_REMOTE_SSH quoted paths/ControlMaster and byte-size transcript upload
await step("12. CC_REMOTE_SSH quoted paths, ControlMaster, and byte-size transcript upload", async () => {
  const h12 = makeHome("h12");
  const spacedDir = join(h12, "dir with spaces");
  mkdirSync(spacedDir, { recursive: true });
  const localClaudeDir = join(h12, "local-claude");
  const remoteClaudeDir = join(h12, "remote-claude");
  mkdirSync(localClaudeDir, { recursive: true });
  mkdirSync(remoteClaudeDir, { recursive: true });

  const quotedSsh = join(spacedDir, "ssh");
  writeScript(
    quotedSsh,
    `#!/bin/sh\nexport FAKE_HOST_HOME=${JSON.stringify(h12)} REAL_HOME=${JSON.stringify(process.env.HOME ?? "")} CLAUDE_CONFIG_DIR=${JSON.stringify(remoteClaudeDir)}\nexec ${JSON.stringify(fakesshPath)} "$@"\n`,
  );

  const cwd = join(root, "cwd12");
  mkdirSync(cwd, { recursive: true });
  const sid = randomUUID();
  const localDir = join(localClaudeDir, "projects", projectKey(cwd));
  mkdirSync(localDir, { recursive: true });
  const localFile = join(localDir, `${sid}.jsonl`);

  const prevSsh = Bun.env.CC_REMOTE_SSH, prevCfg = Bun.env.CLAUDE_CONFIG_DIR;
  try {
    Bun.env.CC_REMOTE_SSH = `${JSON.stringify(quotedSsh)} -p 2222`;
    Bun.env.CLAUDE_CONFIG_DIR = localClaudeDir;

    const parsedRsh = rsh();
    assert(parsedRsh[0] === quotedSsh && parsedRsh[1] === "-p" && parsedRsh[2] === "2222", `bad rsh split: ${JSON.stringify(parsedRsh)}`);
    if (process.platform !== "win32") assert(parsedRsh.includes("ControlMaster=auto"), "expected ControlMaster=auto for custom ssh");

    const sshBase = [...parsedRsh, "-T", "fakehost"];
    // Locate remote transcript path using hostDir(cwd).
    const remoteHostProj = join(remoteClaudeDir, "projects", projectKey(join(h12, hostDir(cwd))));
    const remoteFile = join(remoteHostProj, `${sid}.jsonl`);

    // A. Missing remote -> uploaded atomically without leftover .tmp
    const smallBody = '{"n":1}\n';
    writeFileSync(localFile, smallBody);
    await uploadTranscript(sshBase, sid, cwd, localFile);
    assert(readFileSync(remoteFile, "utf8") === smallBody, "missing remote transcript was not uploaded");
    assert(!readdirSync(remoteHostProj).some((f) => f.endsWith(".tmp")), "leftover .tmp file after upload");

    // B. Remote smaller than local -> overwritten with larger local
    const largeBody = '{"n":1}\n{"n":2,"pad":"' + "Z".repeat(200) + '"}\n';
    writeFileSync(localFile, largeBody);
    await uploadTranscript(sshBase, sid, cwd, localFile);
    assert(readFileSync(remoteFile, "utf8") === largeBody, "larger local transcript did not replace smaller remote");

    // C. Remote larger than local -> preserved untouched
    writeFileSync(localFile, '{"n":1}\n');
    await uploadTranscript(sshBase, sid, cwd, localFile);
    assert(readFileSync(remoteFile, "utf8") === largeBody, "smaller local transcript overwrote larger remote");

    // D. Direct spawner with --resume uploads async and runs mock claude
    const sid2 = randomUUID();
    const localFile2 = join(localDir, `${sid2}.jsonl`);
    writeFileSync(localFile2, '{"resumed":true}\n');
    writeMockClaude(h12, `
      import { readFileSync } from "node:fs";
      const file = ${JSON.stringify(join(remoteHostProj, `${sid2}.jsonl`))};
      console.log("REMOTE_TRANSCRIPT=" + readFileSync(file, "utf8").trim());
      process.exit(0);
    `);
    const proc = spawner("fakehost", cwd, {}, false)({ command: "claude", args: ["--resume", sid2], signal: new AbortController().signal, env: {} });
    let out = "";
    proc.stdout!.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    const res = await new Promise<{ code: number | null }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("direct resume timeout")), 5000);
      proc.once("exit", (code) => { clearTimeout(t); resolve({ code }); });
    });
    assert(res.code === 0 && out.includes('REMOTE_TRANSCRIPT={"resumed":true}'), `direct resume failed: code=${res.code} out=${out}`);
  } finally {
    if (prevSsh === undefined) delete Bun.env.CC_REMOTE_SSH; else Bun.env.CC_REMOTE_SSH = prevSsh;
    if (prevCfg === undefined) delete Bun.env.CLAUDE_CONFIG_DIR; else Bun.env.CLAUDE_CONFIG_DIR = prevCfg;
  }
});

// 13. daemon install upgrade restart, stop, uninstall, and door() auto-start
await step("13. daemon install upgrade restarts running daemon, stop, uninstall, and auto-start", async () => {
  const h13a = makeHome("h13a");
  assert((await runCli(h13a, ["daemon", "install"])).code === 0, "install h13a first");
  const p1 = trackDaemon(h13a);
  assert(alive(p1), "h13a first daemon should be alive");
  assert((await runCli(h13a, ["daemon", "install"])).code === 0, "install h13a upgrade");
  const p2 = trackDaemon(h13a);
  assert(p2 !== p1, "daemon install upgrade did not restart into a new daemon PID");
  await pollUntil(async () => (!alive(p1) && alive(p2) ? true : undefined));
  const v = await ask<{ protocol: number; pid: number }>({ version: true }, join(h13a, ".cc-remote"));
  assert(v.protocol === PROTOCOL && v.pid === p2, `unexpected upgraded daemon version: ${JSON.stringify(v)}`);
  assert((await runCli(h13a, ["daemon", "stop"])).code === 0, "stop h13a");
  assert(!alive(p2), "h13a daemon still alive after stop");

  const h13b = makeHome("h13b");
  assert((await runCli(h13b, ["daemon", "install"])).code === 0, "install h13b");
  const pb = trackDaemon(h13b);
  assert(existsSync(join(h13b, ".local/bin/cc-remoted")), "wrapper should exist");
  assert((await runCli(h13b, ["daemon", "uninstall"])).code === 0, "uninstall h13b");
  assert(!alive(pb), "h13b daemon still alive after uninstall");
  assert(!existsSync(join(h13b, ".local/bin/cc-remoted")), "wrapper should be removed");

  const h13c = makeHome("h13c");
  assert((await runCli(h13c, ["daemon", "install"])).code === 0, "install h13c");
  const pc1 = trackDaemon(h13c);
  assert((await runCli(h13c, ["daemon", "stop"])).code === 0, "stop h13c");
  assert(!alive(pc1), "h13c first daemon should be stopped");
  writeMockClaude(h13c, `process.stdout.write("AUTO\\n"); process.exit(0);`);
  const autoRes = await attachDirect(
    h13c,
    { type: "hello", protocol: PROTOCOL, id: randomUUID(), out: 0, spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h13c", env: {} } },
  );
  assert(
    autoRes.first.type === "ok" &&
      autoRes.msgs.some((m) => m.type === "out" && m.line === "AUTO") &&
      autoRes.msgs.some((m) => m.type === "exit" && m.code === 0),
    `unexpected auto-start attach: ${JSON.stringify(autoRes)}`,
  );
  const pc2 = trackDaemon(h13c);
  assert(alive(pc2), "h13c auto-started daemon should be alive");
  assert((await runCli(h13c, ["daemon", "stop"])).code === 0, "stop h13c auto-started");
  assert(!alive(pc2), "h13c auto-started daemon should be dead");
});

// 14. Invalid command spawn (ENOENT) isolates sibling session
await step("14. invalid command spawn isolates sibling session", async () => {
  const h14 = makeHome("h14");
  assert((await runCli(h14, ["daemon", "install"])).code === 0, "install h14");
  const p14 = trackDaemon(h14);

  writeMockClaude(h14, `
    import { createInterface } from "node:readline";
    process.stdout.write("ALIVE\\n");
    createInterface({ input: process.stdin }).on("line", (l) => {
      if (l === "PING") process.stdout.write("PONG\\n");
      if (l === "QUIT") process.exit(0);
    });
  `);

  const chA = channel({ ssh: [makeSshWrap(h14), "-T", "fakehost"], spawn: { argv: ["claude"], cwd: ".cc-remote/ws/h14", env: {} } });
  let outA = "";
  chA.stdout!.on("data", (c: Buffer) => { outA += c.toString("utf8"); });
  await pollUntil(async () => (outA.includes("ALIVE\n") ? true : undefined));

  const badRes = await attachDirect(
    h14,
    { type: "hello", protocol: PROTOCOL, id: randomUUID(), out: 0, spawn: { argv: ["nonexistent-cc-remote-cmd-xyz"], cwd: ".cc-remote/ws/bad", env: {} } },
  );
  assert(badRes.first.type === "ok", `expected ok before spawn exit, got ${JSON.stringify(badRes.first)}`);
  assert(badRes.msgs.some((m) => m.type === "exit" && m.code !== 0), `expected non-zero exit for ENOENT: ${JSON.stringify(badRes.msgs)}`);
  assert(badRes.msgs.some((m) => m.type === "stderr"), `expected stderr on ENOENT: ${JSON.stringify(badRes.msgs)}`);
  assert(alive(p14), "daemon died on ENOENT spawn");

  chA.stdin!.write("PING\n");
  await pollUntil(async () => (outA.includes("PONG\n") ? true : undefined));
  chA.stdin!.write("QUIT\n");
  const resA = await waitExit(chA, 5000);
  assert(resA.code === 0, `sibling session failed: ${resA.code}`);
});

// 15. Assert zero leftover daemon processes
await step("15. zero leftover daemon processes", async () => {
  for (const h of homes) {
    if (existsSync(join(h, ".cc-remote/daemon.sock"))) await runCli(h, ["daemon", "stop"]);
  }
  await Bun.sleep(50);
  const stillAlive = [...daemonPids].filter(alive);
  assert(stillAlive.length === 0, `leaked daemon PIDs: ${stillAlive.join(", ")}`);
});
