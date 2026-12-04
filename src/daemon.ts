import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import pkg from "../package.json";
import { openSpool } from "./spool";
import {
  createLineParser,
  DEFAULT_SPOOL_BYTES,
  encodeMsg,
  HANDSHAKE_MAX_BYTES,
  PROTOCOL,
  readLine,
  type ClientMsg,
  type Control,
  type InstanceInfo,
  type LineParser,
  type ServerMsg,
  type SpawnSpec,
} from "./wire";

const STDERR_TAIL_BYTES = 8 * 1024;

const envNum = (name: string, fallback: number) => {
  const n = Number(Bun.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

export const daemonDir = () => join(homedir(), ".cc-remote");
export const selfCmd = () =>
  Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/") ? [process.execPath] : [process.execPath, Bun.main];

const dial = (path: string) => new Promise<Socket>((resolve, reject) => {
  const s = connect({ path, allowHalfOpen: true });
  const fail = (err: Error) => { s.off("connect", ok).destroy(); reject(err); };
  const ok = () => { s.off("error", fail); resolve(s); };
  s.once("error", fail).once("connect", ok);
});

/** Sends one control request to the local daemon and returns the parsed JSON response. */
export function ask<T = any>(req: Control, dir = daemonDir(), timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const s = connect({ path: join(dir, "daemon.sock"), allowHalfOpen: true });
    let settled = false;
    const done = (err?: Error, value?: T) => {
      if (settled) return;
      settled = true; clearTimeout(timer); detach(); s.destroy();
      err ? reject(err) : resolve(value as T);
    };
    const timer = setTimeout(() => done(new Error("daemon control timeout")), timeoutMs);
    const detach = readLine(s, (line, _rest, err) => {
      if (err || line === null) return done(err ?? new Error("daemon closed connection"));
      try { done(undefined, JSON.parse(line) as T); } catch (e) { done(e as Error); }
    });
    s.on("error", done).end(`${JSON.stringify(req)}\n`);
  });
}

/** Spawns a detached daemon process with stdout/stderr redirected to daemon.log. */
export function startDaemon(dir = daemonDir()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFd = openSync(join(dir, "daemon.log"), "a", 0o600);
  const [cmd, ...args] = selfCmd();
  spawn(cmd!, [...args, "daemon", "serve"], { detached: true, stdio: ["ignore", logFd, logFd] }).unref();
  closeSync(logFd);
}

/** Waits for the daemon socket to answer `{ version: true }`. */
export async function waitDaemon(dir = daemonDir(), timeoutMs = 5000): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(50)) {
    try { await ask({ version: true }, dir, 300); return; } catch {}
  }
  throw new Error("daemon did not become ready");
}

function bindSocket(server: Server, sockPath: string, dir: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let retried = false;
    const onListen = () => { server.off("error", onErr); resolve(true); };
    const onErr = async (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        try { await ask({ version: true }, dir, 1000); server.off("listening", onListen); return resolve(false); } catch {}
        if (!retried) { retried = true; try { unlinkSync(sockPath); } catch {} return server.listen(sockPath); }
      }
      server.off("listening", onListen); reject(err);
    };
    server.once("listening", onListen).on("error", onErr).listen(sockPath);
  });
}

const sendMsg = (socket: Socket | undefined, msg: ServerMsg) => {
  if (socket && !socket.destroyed && socket.writable) socket.write(encodeMsg(msg));
};

const appendTail = (tail: Buffer, chunk: Buffer): Buffer => {
  if (chunk.length >= STDERR_TAIL_BYTES) return Buffer.from(chunk.subarray(chunk.length - STDERR_TAIL_BYTES));
  const combined = tail.length ? Buffer.concat([tail, chunk]) : chunk;
  return combined.length > STDERR_TAIL_BYTES
    ? Buffer.from(combined.subarray(combined.length - STDERR_TAIL_BYTES))
    : combined;
};

const decodeTail = (tail: Buffer): string => {
  let i = 0;
  // Skip any truncated leading UTF-8 continuation bytes after tail slicing.
  while (i < tail.length && (tail[i]! & 0xc0) === 0x80) i++;
  return tail.subarray(i).toString("utf8");
};

type Instance = {
  id: string;
  argv: string[];
  cwd: string;
  child: ChildProcess;
  started: number;
  outSeq: number;
  baseSeq: number;
  inSeq: number;
  spoolBytes: number;
  state: "running" | "detached" | "exited";
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  exitDelivered: boolean;
  stderrPending: Buffer;
  client?: Socket;
  clientParser?: LineParser;
  linger?: ReturnType<typeof setTimeout>;
};

/** Runs the long-lived daemon process listening on `~/.cc-remote/daemon.sock`. */
export async function serve(dir = daemonDir()): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sockPath = join(dir, "daemon.sock"), pidPath = join(dir, "daemon.pid");
  const cap = envNum("CC_REMOTE_SPOOL_BYTES", DEFAULT_SPOOL_BYTES);
  const keepBytes = Math.max(1, Math.floor(cap / 2));
  const dataMaxBytes = Math.max(cap, DEFAULT_SPOOL_BYTES);
  const lingerMs = envNum("CC_REMOTE_LINGER_MS", 30 * 60 * 1000);
  const server = createServer({ allowHalfOpen: true });
  if (!(await bindSocket(server, sockPath, dir))) return;
  chmodSync(sockPath, 0o600);
  writeFileSync(pidPath, String(process.pid));

  const spool = openSpool(join(dir, "daemon.db")), instances = new Map<string, Instance>();
  let stopping = false;

  const cleanup = () => {
    try {
      if (readFileSync(pidPath, "utf8").trim() === String(process.pid)) { unlinkSync(pidPath); unlinkSync(sockPath); }
    } catch {}
  };
  const dropClient = (inst: Instance) => {
    inst.clientParser?.stop();
    inst.clientParser = undefined;
    const c = inst.client;
    inst.client = undefined;
    c?.end();
  };
  const setLinger = (inst: Instance, fn: () => void) => {
    clearTimeout(inst.linger);
    inst.linger = stopping ? undefined : setTimeout(fn, lingerMs);
  };
  const forget = (inst: Instance) => {
    clearTimeout(inst.linger);
    if (instances.get(inst.id) === inst) instances.delete(inst.id);
    try { spool.drop(inst.id); } catch {}
  };
  const exited = (inst: Instance, code: number | null, signal: NodeJS.Signals | null) => {
    if (inst.state === "exited") return;
    inst.state = "exited";
    inst.exitCode = code;
    inst.signalCode = signal;
    const client = inst.client;
    if (client && !client.destroyed && client.writable) {
      if (inst.stderrPending.length > 0) {
        sendMsg(client, { type: "stderr", text: decodeTail(inst.stderrPending) });
        inst.stderrPending = Buffer.alloc(0);
      }
      sendMsg(client, { type: "exit", code, signal });
      inst.exitDelivered = true;
    }
    dropClient(inst);
    setLinger(inst, () => forget(inst));
  };
  const stopInstance = (inst: Instance) => {
    dropClient(inst);
    if (inst.state !== "exited") {
      inst.state = "exited";
      try { inst.child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        try { if (inst.child.exitCode === null && inst.child.signalCode === null) inst.child.kill("SIGKILL"); } catch {}
      }, 3000).unref();
    }
    forget(inst);
  };
  const appendLine = (inst: Instance, line: string) => {
    const seq = ++inst.outSeq;
    try {
      inst.spoolBytes += spool.append(inst.id, seq, line);
      if (inst.spoolBytes > cap) {
        const trimmed = spool.trim(inst.id, keepBytes, cap);
        inst.baseSeq = Math.max(inst.baseSeq, trimmed.baseSeq);
        inst.spoolBytes = trimmed.bytes;
      }
    } catch (err) {
      console.error(`cc-remoted: spool write failed for ${inst.id}:`, err);
      inst.baseSeq = inst.outSeq;
      inst.spoolBytes = 0;
    }
    sendMsg(inst.client, { type: "out", seq, line });
  };

  const start = (id: string, spec: SpawnSpec): Instance | { error: string } => {
    if (!Array.isArray(spec?.argv) || typeof spec.argv[0] !== "string" || typeof spec.cwd !== "string") {
      return { error: "invalid spawn spec" };
    }
    const cwd = isAbsolute(spec.cwd) ? spec.cwd : join(homedir(), spec.cwd);
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...spec.env,
      PATH: `${join(homedir(), ".local", "bin")}:${spec.env?.PATH ?? process.env.PATH ?? ""}`,
    };
    let child: ChildProcess;
    try {
      mkdirSync(cwd, { recursive: true });
      child = spawn(spec.argv[0], spec.argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const inst: Instance = {
      id, argv: spec.argv, cwd, child, started: Date.now(),
      outSeq: 0, baseSeq: 0, inSeq: 0, spoolBytes: 0,
      state: "detached", exitCode: null, signalCode: null, exitDelivered: false,
      stderrPending: Buffer.alloc(0),
    };
    instances.set(id, inst);

    const stdoutParser = createLineParser((line) => appendLine(inst, line), undefined, Infinity);
    const stderrDecoder = new StringDecoder("utf8");
    const pushStderr = (chunk: Buffer, flush = false) => {
      if (chunk.length) process.stderr.write(chunk);
      const text = flush ? stderrDecoder.end() : stderrDecoder.write(chunk);
      if (!text) return;
      if (inst.client && !inst.client.destroyed && inst.client.writable) {
        sendMsg(inst.client, { type: "stderr", text });
      } else {
        inst.stderrPending = appendTail(inst.stderrPending, Buffer.from(text, "utf8"));
      }
    };

    child.stdin!.on("error", () => {});
    child.stdout!.on("data", stdoutParser.push).on("end", stdoutParser.flush);
    child.stderr!.on("data", (c: Buffer) => pushStderr(c)).on("end", () => pushStderr(Buffer.alloc(0), true));
    child.on("error", (err) => {
      console.error(`cc-remoted: spawn error for ${id}:`, err.message);
      pushStderr(Buffer.from(`spawn failed: ${err.message}\n`));
      exited(inst, (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1, null);
    });
    child.on("close", (code, signal) => exited(inst, code, signal));
    return inst;
  };

  const connectInstance = (
    inst: Instance,
    out: number,
    steal: boolean,
    socket: Socket,
    rest: Buffer,
    fail: (code: "gone" | "busy" | "refused", message: string) => void,
  ) => {
    if (!Number.isInteger(out) || out < inst.baseSeq) return fail("gone", "output trimmed or invalid");
    if (out > inst.outSeq) return fail("gone", "output sequence out of range");
    if (inst.state === "exited" && out === inst.outSeq && inst.stderrPending.length === 0 && inst.exitDelivered) {
      return fail("gone", "session exited");
    }
    if (inst.client && !inst.client.destroyed) {
      if (!steal) return fail("busy", "session is already attached (set CC_REMOTE_STEAL=1 to take over)");
      inst.clientParser?.stop();
      inst.clientParser = undefined;
      const old = inst.client;
      inst.client = undefined;
      old.end(encodeMsg({ type: "error", code: "busy", message: "session stolen" }));
    }

    clearTimeout(inst.linger);
    sendMsg(socket, { type: "ok", protocol: PROTOCOL, in: inst.inSeq });
    try {
      spool.replay(inst.id, out, (seq, line) => sendMsg(socket, { type: "out", seq, line }));
    } catch (err) {
      console.error(`cc-remoted: replay failed for ${inst.id}:`, err);
    }
    if (inst.stderrPending.length > 0) {
      sendMsg(socket, { type: "stderr", text: decodeTail(inst.stderrPending) });
      inst.stderrPending = Buffer.alloc(0);
    }
    if (inst.state === "exited") {
      sendMsg(socket, { type: "exit", code: inst.exitCode, signal: inst.signalCode });
      inst.exitDelivered = true;
      socket.end();
      return setLinger(inst, () => forget(inst));
    }
    if (socket.destroyed) {
      inst.state = "detached";
      return setLinger(inst, () => stopInstance(inst));
    }

    inst.state = "running";
    inst.client = socket;
    const parser = createLineParser(
      (raw) => {
        if (inst.client !== socket || !raw) return;
        let msg: ClientMsg;
        try { msg = JSON.parse(raw) as ClientMsg; } catch {
          sendMsg(socket, { type: "error", code: "refused", message: "invalid json" });
          socket.end();
          return;
        }
        if (msg.type === "in") {
          if (!Number.isInteger(msg.seq) || msg.seq <= 0 || typeof msg.line !== "string") {
            sendMsg(socket, { type: "error", code: "refused", message: "invalid in message" });
            socket.end();
            return;
          }
          if (msg.seq <= inst.inSeq) return;
          if (inst.child.stdin?.writable) inst.child.stdin.write(`${msg.line}\n`);
          inst.inSeq = msg.seq;
          sendMsg(socket, { type: "ack_in", seq: msg.seq });
          return;
        }
        if (msg.type === "close") {
          stopInstance(inst);
        }
      },
      (err) => {
        if (inst.client === socket) {
          sendMsg(socket, { type: "error", code: "refused", message: err.message });
          socket.end();
        }
      },
      dataMaxBytes,
    );
    inst.clientParser = parser;

    const detach = () => {
      if (inst.client === socket) {
        inst.clientParser?.stop();
        inst.clientParser = undefined;
        inst.client = undefined;
        if (inst.state === "running") {
          inst.state = "detached";
          setLinger(inst, () => stopInstance(inst));
        }
      }
    };
    // End socket on EOF so dead clients detach even when claude is silent, without closing claude's stdin.
    socket.on("close", detach).on("error", detach);
    socket.on("data", parser.push).on("end", () => socket.end());
    if (rest.length) parser.push(rest);
    if (socket.readableEnded && inst.client === socket) socket.end();
  };

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    for (const inst of [...instances.values()]) stopInstance(inst);
    server.close();
    try { spool.close(); } catch {}
    cleanup();
    process.exit(0);
  };

  server.on("connection", (socket) => {
    socket.on("error", () => {});
    readLine(socket, (line, rest, err) => {
      if (err) return socket.end(encodeMsg({ type: "error", code: "refused", message: err.message }));
      if (line === null) return socket.destroy();
      const replyRaw = (obj: object) => socket.end(`${JSON.stringify(obj)}\n`);
      const fail = (code: "gone" | "busy" | "refused", message: string) =>
        socket.end(encodeMsg({ type: "error", code, message }));

      let req: Record<string, any>;
      try { req = JSON.parse(line); } catch { return fail("refused", "invalid json"); }
      if (req.version) return replyRaw({ version: pkg.version, protocol: PROTOCOL, pid: process.pid });
      if (req.status) {
        return replyRaw({
          version: pkg.version,
          protocol: PROTOCOL,
          pid: process.pid,
          instances: [...instances.values()].map(
            ({ id, state, child, cwd, started, baseSeq, outSeq, inSeq, spoolBytes }): InstanceInfo =>
              ({ id, state, pid: child.pid, cwd, started, baseSeq, outSeq, inSeq, bytes: spoolBytes }),
          ),
        });
      }
      if (typeof req.kill === "string") {
        const inst = instances.get(req.kill);
        if (!inst) return replyRaw({ gone: true });
        stopInstance(inst);
        return replyRaw({ ok: true });
      }
      if (req.stop) {
        socket.once("close", shutdown);
        return socket.end(`${JSON.stringify({ ok: true, pid: process.pid })}\n`, shutdown);
      }

      if (req.type !== "hello") {
        if (typeof req.since === "number") {
          return fail("refused", `protocol mismatch (daemon=${PROTOCOL}, client=1); run cc-remote daemon install on host`);
        }
        return fail("refused", "invalid request");
      }
      if (req.protocol !== PROTOCOL) {
        return fail("refused", `protocol mismatch (expected ${PROTOCOL}, got ${req.protocol}); run cc-remote daemon install on host`);
      }
      if (typeof req.id !== "string" || !req.id || !Number.isInteger(req.out) || req.out < 0) {
        return fail("refused", "invalid hello");
      }

      let inst = instances.get(req.id);
      if (!inst) {
        if (!req.spawn) return fail("gone", "session not found");
        const created = start(req.id, req.spawn);
        if ("error" in created) return fail("refused", created.error);
        inst = created;
      }
      connectInstance(inst, req.out, Boolean(req.steal), socket, rest, fail);
    }, HANDSHAKE_MAX_BYTES);
  });

  process.on("SIGHUP", () => {}).on("SIGTERM", shutdown).on("SIGINT", shutdown);
  await new Promise<void>(() => {});
}

const pipe = (src: NodeJS.ReadableStream, dst: NodeJS.WritableStream, onEnd?: () => void) => {
  let paused = false;
  src.on("data", (c: Buffer) => { if (!dst.write(c) && !paused) { paused = true; src.pause(); } });
  dst.on("drain", () => { if (paused) { paused = false; src.resume(); } });
  if (onEnd) src.on("end", onEnd);
};

/** Remote door invoked by `cc-remoted attach`: pure dumb stdio <-> daemon.sock pipe. */
export async function door(dir = daemonDir()): Promise<void> {
  const sockPath = join(dir, "daemon.sock");
  let socket: Socket | undefined;
  try { socket = await dial(sockPath); } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "ENOENT" && e.code !== "ECONNREFUSED") throw err;
    startDaemon(dir);
    for (const end = Date.now() + 5000; Date.now() < end && !socket; await Bun.sleep(50)) try { socket = await dial(sockPath); } catch {}
    if (!socket) { console.error("cc-remoted: daemon did not start"); process.exit(1); }
  }
  let done = false;
  const finish = (code: number) => {
    if (done) return;
    done = true; socket.destroy();
    !process.stdout.writable || process.stdout.isTTY ? process.exit(code) : process.stdout.end(() => process.exit(code));
  };
  pipe(socket, process.stdout);
  pipe(process.stdin, socket, () => socket.end());
  socket.on("end", () => finish(0)).on("close", () => finish(0)).on("error", () => finish(1));
  process.stdout.on("error", () => finish(0));
  process.stdin.on("error", () => {}).resume();
  await new Promise<void>(() => {});
}
