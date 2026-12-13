import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import pkg from "../package.json";
import { home, selfCmd } from "./platform";
import {
  createLineParser, DEFAULT_SPOOL_BYTES, encodeMsg, HANDSHAKE_MAX_BYTES, PROTOCOL, readLine,
  type ClientMsg, type Control, type InstanceInfo, type ServerMsg, type SpawnSpec,
} from "./wire";

const STDERR_TAIL_BYTES = 8 * 1024;
const envNum = (name: string, fallback: number) => {
  const n = Number(Bun.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
export const daemonDir = () => join(home, ".cc-remote");

const dial = (path: string) => new Promise<Socket>((resolve, reject) => {
  const s = connect({ path, allowHalfOpen: true });
  s.once("connect", () => resolve(s.removeAllListeners("error")));
  s.once("error", (err) => { s.destroy(); reject(err); });
});

async function poll<T>(fn: () => Promise<T>, timeoutMs: number, msg: string): Promise<T> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(50)) {
    try { return await fn(); } catch {}
  }
  throw new Error(msg);
}

/** Sends one control request to the local daemon and returns the parsed JSON response. */
export async function ask<T = any>(req: Control, dir = daemonDir(), timeoutMs = 2000): Promise<T> {
  const s = await dial(join(dir, "daemon.sock"));
  return new Promise((resolve, reject) => {
    const finish = (err?: Error, val?: T) => {
      clearTimeout(timer);
      detach();
      s.destroy();
      err ? reject(err) : resolve(val as T);
    };
    const timer = setTimeout(() => finish(new Error("daemon control timeout")), timeoutMs);
    const detach = readLine(s, (line, _rest, err) => {
      if (err || line === null) return finish(err ?? new Error("daemon closed connection"));
      try { finish(undefined, JSON.parse(line) as T); } catch (e) { finish(e as Error); }
    });
    s.on("error", finish).end(`${JSON.stringify(req)}\n`);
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
export const waitDaemon = (dir = daemonDir(), timeoutMs = 5000): Promise<unknown> =>
  poll(() => ask({ version: true }, dir, 300), timeoutMs, "daemon did not become ready");

async function bindSocket(server: Server, sockPath: string, dir: string): Promise<boolean> {
  for (let retried = false; ; retried = true) {
    try {
      await new Promise<void>((res, rej) => server.once("listening", res).once("error", rej).listen(sockPath));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      if (await ask({ version: true }, dir, 1000).then(() => true, () => false)) return false;
      if (retried) throw err;
      try { unlinkSync(sockPath); } catch {}
    } finally { server.removeAllListeners("listening").removeAllListeners("error"); }
  }
}

const send = (s: Socket | undefined, data: string | ServerMsg): boolean => {
  if (!data || !s || s.destroyed || !s.writable) return false;
  s.write(typeof data === "string" ? data : encodeMsg(data));
  return true;
};

type Instance = {
  id: string; cwd: string; child: ChildProcess; started: number;
  outSeq: number; baseSeq: number; inSeq: number; bytes: number;
  state: "running" | "detached" | "exited";
  exitCode: number | null; signalCode: NodeJS.Signals | null; exitDelivered: boolean;
  stderrPending: string; client?: Socket; drop?: (end?: boolean) => void; linger?: ReturnType<typeof setTimeout>;
};

/** Runs the long-lived daemon process listening on `~/.cc-remote/daemon.sock`. */
export async function serve(dir = daemonDir()): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sockPath = join(dir, "daemon.sock"), pidPath = join(dir, "daemon.pid");
  const cap = envNum("CC_REMOTE_SPOOL_BYTES", DEFAULT_SPOOL_BYTES);
  const lingerMs = envNum("CC_REMOTE_LINGER_MS", 30 * 60 * 1000);
  const server = createServer({ allowHalfOpen: true });
  if (!(await bindSocket(server, sockPath, dir))) return;
  chmodSync(sockPath, 0o600);
  writeFileSync(pidPath, String(process.pid));

  const { openSpool } = await import("./spool");
  const spool = openSpool(join(dir, "daemon.db")), instances = new Map<string, Instance>();
  const info = { version: pkg.version, protocol: PROTOCOL, pid: process.pid };
  let stopping = false;

  const setLinger = (inst: Instance, fn: () => void) => {
    clearTimeout(inst.linger);
    inst.linger = stopping ? undefined : setTimeout(fn, lingerMs);
  };
  const detachInst = (inst: Instance) => { inst.state = "detached"; setLinger(inst, () => stopInstance(inst)); };
  const forget = (inst: Instance) => {
    clearTimeout(inst.linger);
    if (instances.get(inst.id) === inst) instances.delete(inst.id);
    try { spool.drop(inst.id); } catch {}
  };
  const flushStderr = (inst: Instance, socket = inst.client) => {
    if (inst.stderrPending && send(socket, { type: "stderr", text: inst.stderrPending })) inst.stderrPending = "";
  };
  const deliverExit = (inst: Instance, socket = inst.client) => {
    flushStderr(inst, socket);
    if (send(socket, { type: "exit", code: inst.exitCode, signal: inst.signalCode })) inst.exitDelivered = true;
  };
  const exited = (inst: Instance, code: number | null, signal: NodeJS.Signals | null) => {
    if (inst.state === "exited") return;
    inst.state = "exited";
    inst.exitCode = code;
    inst.signalCode = signal;
    deliverExit(inst);
    inst.drop?.();
    inst.exitDelivered ? forget(inst) : setLinger(inst, () => forget(inst));
  };
  const stopInstance = (inst: Instance) => {
    inst.drop?.();
    if (inst.state !== "exited") {
      inst.state = "exited";
      try { inst.child.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { if (inst.child.exitCode === null && inst.child.signalCode === null) inst.child.kill("SIGKILL"); } catch {} }, 3000).unref();
    }
    forget(inst);
  };
  const start = (id: string, spec: SpawnSpec): Instance | { error: string } => {
    if (!Array.isArray(spec?.argv) || typeof spec.argv[0] !== "string" || typeof spec.cwd !== "string") return { error: "invalid spawn spec" };
    const cwd = isAbsolute(spec.cwd) ? spec.cwd : join(home, spec.cwd);
    const env = { ...process.env, ...spec.env, PATH: `${join(home, ".local", "bin")}:${spec.env?.PATH ?? process.env.PATH ?? ""}` };
    let child: ChildProcess;
    try {
      mkdirSync(cwd, { recursive: true });
      child = spawn(spec.argv[0], spec.argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }

    const inst: Instance = {
      id, cwd, child, started: Date.now(), outSeq: 0, baseSeq: 0, inSeq: 0, bytes: 0,
      state: "detached", exitCode: null, signalCode: null, exitDelivered: false, stderrPending: "",
    };
    instances.set(id, inst);
    const pending: string[] = [];
    const flushOut = () => {
      if (!pending.length) return;
      const batch = pending.splice(0), firstSeq = inst.outSeq + 1;
      inst.outSeq += batch.length;
      try {
        inst.bytes += spool.appendBatch(inst.id, firstSeq, batch);
        if (inst.bytes > cap) {
          const t = spool.trim(inst.id, Math.max(1, Math.floor(cap / 2)), cap);
          inst.baseSeq = Math.max(inst.baseSeq, t.baseSeq);
          inst.bytes = t.bytes;
        }
      } catch (err) {
        console.error(`cc-remoted: spool write failed for ${inst.id}:`, err);
        inst.baseSeq = inst.outSeq;
        inst.bytes = 0;
      }
      send(inst.client, batch.map((line, i) => encodeMsg({ type: "out", seq: firstSeq + i, line })).join(""));
    };
    const stdoutParser = createLineParser((line) => pending.push(line), undefined, Infinity);
    const pushStderr = (text: string) => {
      if (!text) return;
      process.stderr.write(text);
      if (!send(inst.client, { type: "stderr", text })) inst.stderrPending = (inst.stderrPending + text).slice(-STDERR_TAIL_BYTES);
    };
    child.stdin!.on("error", () => {});
    child.stdout!
      .on("data", (c: Buffer) => { stdoutParser.push(c); flushOut(); })
      .on("end", () => { stdoutParser.flush(); flushOut(); });
    child.stderr!.setEncoding("utf8").on("data", pushStderr);
    child.on("error", (err) => {
      console.error(`cc-remoted: spawn error for ${id}:`, err.message);
      pushStderr(`spawn failed: ${err.message}\n`);
      exited(inst, (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1, null);
    }).on("close", (code, signal) => exited(inst, code, signal));
    return inst;
  };
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    for (const inst of [...instances.values()]) stopInstance(inst);
    server.close();
    try { spool.close(); } catch {}
    try { if (readFileSync(pidPath, "utf8").trim() === String(process.pid)) { unlinkSync(pidPath); unlinkSync(sockPath); } } catch {}
    process.exit(0);
  };

  server.on("connection", (socket) => {
    socket.on("error", () => {});
    let attached: Instance | undefined;
    const endJson = (obj: object, cb?: () => void) => { parser.stop(); socket.end(`${JSON.stringify(obj)}\n`, cb); };
    const fail = (code: "gone" | "busy" | "refused", message: string) => endJson({ type: "error", code, message });

    const onLine = (raw: string) => {
      if (attached && (attached.client !== socket || !raw)) return;
      let req: Record<string, any>;
      try { req = JSON.parse(raw); } catch { return fail("refused", "invalid json"); }
      if (attached) {
        const msg = req as ClientMsg;
        if (msg.type === "close") return void stopInstance(attached);
        if (msg.type !== "in") return;
        if (!Number.isInteger(msg.seq) || msg.seq <= 0 || typeof msg.line !== "string") return fail("refused", "invalid in message");
        if (msg.seq <= attached.inSeq) return;
        if (attached.child.stdin?.writable) attached.child.stdin.write(`${msg.line}\n`);
        attached.inSeq = msg.seq;
        return void send(socket, { type: "ack_in", seq: msg.seq });
      }

      if (req.version || req.status) {
        return endJson(req.status ? {
          ...info,
          instances: [...instances.values()].map(({ id, state, child, cwd, started, baseSeq, outSeq, inSeq, bytes }): InstanceInfo =>
            ({ id, state, pid: child.pid, cwd, started, baseSeq, outSeq, inSeq, bytes })),
        } : info);
      }
      if (typeof req.kill === "string") {
        const inst = instances.get(req.kill);
        if (inst) stopInstance(inst);
        return endJson(inst ? { ok: true } : { gone: true });
      }
      if (req.stop) { socket.once("close", shutdown); return endJson({ ok: true, pid: process.pid }, shutdown); }
      if (req.type !== "hello" || req.protocol !== PROTOCOL) {
        const msg = typeof req.since === "number" || req.type === "hello"
          ? `protocol mismatch (expected ${PROTOCOL}, got ${req.protocol ?? 1}); run cc-remote daemon install on host`
          : "invalid request";
        return fail("refused", msg);
      }
      if (typeof req.id !== "string" || !req.id || !Number.isInteger(req.out) || req.out < 0) return fail("refused", "invalid hello");

      let inst = instances.get(req.id);
      if (!inst) {
        if (!req.spawn) return fail("gone", "session not found");
        const created = start(req.id, req.spawn);
        if ("error" in created) return fail("refused", created.error);
        inst = created;
      }
      if (req.out < inst.baseSeq || req.out > inst.outSeq) return fail("gone", "output sequence out of range or trimmed");
      if (inst.state === "exited" && req.out === inst.outSeq && !inst.stderrPending && inst.exitDelivered) return fail("gone", "session exited");
      if (inst.client && !inst.client.destroyed) {
        if (!req.steal) return fail("busy", "session is already attached (set CC_REMOTE_STEAL=1 to take over)");
        send(inst.client, { type: "error", code: "busy", message: "session stolen" });
        inst.drop?.();
      }

      clearTimeout(inst.linger);
      send(socket, { type: "ok", protocol: PROTOCOL, in: inst.inSeq });
      try {
        let buf = "";
        spool.replay(inst.id, req.out, (seq, line) => {
          buf += encodeMsg({ type: "out", seq, line });
          if (buf.length >= 65536) { send(socket, buf); buf = ""; }
        });
        send(socket, buf);
      } catch (err) { console.error(`cc-remoted: replay failed for ${inst.id}:`, err); }

      if (inst.state === "exited") {
        deliverExit(inst, socket);
        parser.stop();
        socket.end();
        return inst.exitDelivered ? forget(inst) : setLinger(inst, () => forget(inst));
      }
      flushStderr(inst, socket);
      if (socket.destroyed) { parser.stop(); return detachInst(inst); }

      attached = inst;
      inst.state = "running";
      inst.client = socket;
      parser.setMaxBytes(Math.max(cap, DEFAULT_SPOOL_BYTES));
      const onClose = () => inst!.drop?.(false);
      inst.drop = (end = true) => {
        if (inst!.client !== socket) return;
        parser.stop();
        socket.off("close", onClose).off("error", onClose);
        inst!.client = inst!.drop = undefined;
        if (end) socket.end();
        else if (inst!.state === "running") detachInst(inst!);
      };
      socket.on("close", onClose).on("error", onClose);
      if (socket.readableEnded && inst.client === socket) socket.end();
    };

    const parser = createLineParser(
      onLine,
      (err) => { if (!attached || attached.client === socket) fail("refused", err.message); },
      HANDSHAKE_MAX_BYTES,
    );
    socket.on("data", parser.push).on("end", () => { parser.stop(); attached ? socket.end() : socket.destroy(); });
  });

  process.on("SIGHUP", () => {}).on("SIGTERM", shutdown).on("SIGINT", shutdown);
  await new Promise<void>(() => {});
}

/** Remote door invoked by `cc-remoted attach`: pure dumb stdio <-> daemon.sock pipe. */
export async function door(dir = daemonDir()): Promise<void> {
  const sockPath = join(dir, "daemon.sock");
  let socket: Socket;
  try { socket = await dial(sockPath); } catch (err) {
    if (!["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    startDaemon(dir);
    socket = await poll(() => dial(sockPath), 5000, "cc-remoted: daemon did not start").catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
  }
  let done = false;
  const finish = (code: number) => {
    if (done) return;
    done = true;
    socket.destroy();
    !process.stdout.writable || process.stdout.isTTY ? process.exit(code) : process.stdout.end(() => process.exit(code));
  };
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket);
  socket.on("end", () => finish(0)).on("close", () => finish(0)).on("error", () => finish(1));
  process.stdout.on("error", () => finish(0));
  process.stdin.on("error", () => {});
  await new Promise<void>(() => {});
}
