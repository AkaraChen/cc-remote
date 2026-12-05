import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { SpawnLike } from "./proxy";
import { createLineParser, DEFAULT_SPOOL_BYTES, encodeMsg, HANDSHAKE_MAX_BYTES, PROTOCOL, quote, REMOTE_PATH, type ServerMsg, type SpawnSpec } from "./wire";

export type ChannelOptions = {
  ssh: string[]; spawn: SpawnSpec; signal?: AbortSignal; steal?: boolean;
  remoteCommand?: string; killCommand?: (id: string) => string; onReject?: () => void;
};

const killIfAlive = (p: ChildProcess | undefined, sig: NodeJS.Signals = "SIGTERM") => {
  if (p && p.exitCode === null && p.signalCode === null) try { p.kill(sig); } catch {}
};
const killSoon = (p: ChildProcess, ms: number) => setTimeout(() => killIfAlive(p), ms).unref();

/** Reconnecting NDJSON channel to the remote `cc-remoted attach` door with bidirectional sequence resume. */
export function channel(opts: ChannelOptions): SpawnLike {
  const id = randomUUID();
  const steal = opts.steal ?? (Bun.env.CC_REMOTE_STEAL === "1" || Bun.env.CC_REMOTE_STEAL === "true");
  const dataMaxBytes = Math.max(Number(Bun.env.CC_REMOTE_SPOOL_BYTES) || 0, DEFAULT_SPOOL_BYTES);
  const stdin = new PassThrough(), stdout = new PassThrough(), events = new EventEmitter();
  const inQueue: { seq: number; line: string }[] = [];
  let lastOut = 0, nextIn = 0, attempt = 0, connectedOnce = false, attempted = false, ready = false, finished = false, killed = false;
  let exitCode: number | null = null, signalCode: NodeJS.Signals | null = null, chunkOut = "";
  let child: ChildProcess | undefined, reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let sink = {
    line: (l: string) => { chunkOut += `${l}\n`; },
    flush: () => { if (chunkOut) { stdout.write(chunkOut); chunkOut = ""; } },
    end: () => { sink.flush(); stdout.end(); },
  };

  const ack = (seq: number) => { while (inQueue.length && inQueue[0]!.seq <= seq) inQueue.shift(); };
  const finish = (code: number | null, signal: NodeJS.Signals | null = null, err?: Error) => {
    if (finished) return;
    finished = true;
    ready = false;
    clearTimeout(reconnectTimer);
    opts.signal?.removeEventListener("abort", onAbort);
    exitCode = code;
    signalCode = signal;
    sink.end();
    err ? events.emit("error", err) : events.emit("exit", code, signal);
  };
  const stop = (sig: NodeJS.Signals = "SIGTERM", err?: Error) => {
    if (finished) return false;
    killed = true;
    const proc = child;
    child = undefined;
    if (ready && proc?.stdin?.writable) {
      proc.stdin.end(encodeMsg({ type: "close" }));
      killSoon(proc, 1500);
    } else {
      killIfAlive(proc, sig);
      if (attempted) {
        const [cmd, ...base] = opts.ssh;
        const p = spawn(cmd!, [...base, opts.killCommand ? opts.killCommand(id) : `${REMOTE_PATH} exec cc-remoted kill ${quote(id)}`], { stdio: "ignore", windowsHide: true });
        p.on("error", () => {}).unref();
        killSoon(p, 5000);
      }
    }
    finish(null, sig, err);
    return true;
  };
  const onAbort = () => {
    const r = opts.signal?.reason;
    stop("SIGTERM", r instanceof Error ? r : Object.assign(new Error("Aborted"), { name: "AbortError" }));
  };
  const pushIn = (line: string) => {
    const entry = { seq: ++nextIn, line };
    inQueue.push(entry);
    if (ready && child?.stdin?.writable) child.stdin.write(encodeMsg({ type: "in", seq: entry.seq, line }));
  };
  const stdinParser = createLineParser(pushIn, undefined, Infinity);
  stdin.on("data", stdinParser.push).on("end", stdinParser.flush).on("error", () => {});

  const connect = () => {
    if (finished) return;
    attempted = true;
    const [cmd, ...base] = opts.ssh;
    const proc = spawn(cmd!, [...base, opts.remoteCommand ?? `${REMOTE_PATH} exec cc-remoted attach`], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child = proc;
    let handshaked = false;
    proc.stdin!.on("error", () => {});
    proc.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    proc.stdin!.write(encodeMsg({ type: "hello", protocol: PROTOCOL, id, out: lastOut, ...(connectedOnce ? {} : { spawn: opts.spawn }), ...(steal ? { steal: true } : {}) }));

    const detach = () => {
      parser.stop();
      ready = false;
      if (child === proc) child = undefined;
    };
    const reject = (msg: string, code: number) => {
      console.error(`cc-remote: ${msg}`);
      if (!connectedOnce) opts.onReject?.();
      detach();
      killIfAlive(proc);
      finish(code, null);
    };
    const installHint = "; run `cc-remote daemon install` on the remote host";
    const parser = createLineParser(
      (raw) => {
        if (finished || child !== proc || (!raw && handshaked)) return;
        let m: Record<string, any>;
        try { m = JSON.parse(raw); } catch {
          return reject(handshaked ? `invalid daemon message: ${raw.slice(0, 200)}` : `invalid daemon response: ${raw.slice(0, 200)}${installHint}`, 1);
        }
        if (m?.type === "error" && typeof m.code === "string" && typeof m.message === "string") {
          return reject(`remote session ${m.code}: ${m.message}`, 1);
        }
        if (!handshaked) {
          if (m?.type !== "ok" || m.protocol !== PROTOCOL || typeof m.in !== "number") {
            const got = typeof m?.protocol === "number" ? `protocol ${m.protocol}` : "legacy response";
            return reject(`daemon protocol mismatch (expected protocol ${PROTOCOL}, got ${got})${installHint}`, 1);
          }
          handshaked = connectedOnce = ready = true;
          attempt = 0;
          parser.setMaxBytes(dataMaxBytes);
          ack(m.in);
          if (inQueue.length && proc.stdin!.writable) proc.stdin!.write(inQueue.map((q) => encodeMsg({ type: "in", seq: q.seq, line: q.line })).join(""));
          return;
        }
        const msg = m as ServerMsg;
        if (msg.type === "out" && msg.seq > lastOut) {
          lastOut = msg.seq;
          sink.line(msg.line);
        } else if (msg.type === "ack_in") ack(msg.seq);
        else if (msg.type === "stderr" && msg.text) process.stderr.write(msg.text);
        else if (msg.type === "exit") {
          detach();
          try { proc.stdin!.end(); } catch {}
          killSoon(proc, 500);
          finish(msg.code, msg.signal);
        }
      },
      (err) => { if (!finished && child === proc) reject(handshaked ? `daemon stream error: ${err.message}` : `daemon handshake failed: ${err.message}`, 1); },
      HANDSHAKE_MAX_BYTES,
    );
    const onEnd = (err?: Error) => {
      if (finished || child !== proc) return;
      detach();
      if (err && !connectedOnce && (err as NodeJS.ErrnoException).code === "ENOENT") return finish(null, null, err);
      const delay = Math.min(3000, 500 * 2 ** attempt++) * (0.75 + Math.random() / 2);
      reconnectTimer = setTimeout(connect, delay);
    };
    proc.stdout!.on("data", (c: Buffer) => { parser.push(c); sink.flush(); });
    proc.on("error", onEnd).on("close", () => onEnd());
  };

  if (opts.signal?.aborted) queueMicrotask(onAbort);
  else { opts.signal?.addEventListener("abort", onAbort, { once: true }); connect(); }

  return {
    stdin, stdout,
    get killed() { return killed; }, get exitCode() { return exitCode; }, get signalCode() { return signalCode; },
    kill: (signal) => stop(signal),
    on: (e, l) => events.on(e, l), once: (e, l) => events.once(e, l), off: (e, l) => events.off(e, l),
    sendLine: pushIn,
    onLine: (line, flush, end) => { sink = { line, flush, end }; },
  };
}
