import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { SpawnLike } from "./proxy";
import {
  createLineParser,
  DEFAULT_SPOOL_BYTES,
  encodeMsg,
  HANDSHAKE_MAX_BYTES,
  PROTOCOL,
  readLine,
  REMOTE_PATH,
  type ClientMsg,
  type LineParser,
  type ServerMsg,
  type SpawnSpec,
} from "./wire";

export type ChannelOptions = {
  ssh: string[];
  spawn: SpawnSpec;
  signal?: AbortSignal;
  steal?: boolean;
  remoteCommand?: string;
  killCommand?: (id: string) => string;
  upload?: () => Promise<void>;
};

/** Reconnecting NDJSON channel to the remote `cc-remoted attach` door with bidirectional sequence resume. */
export function channel(opts: ChannelOptions): SpawnLike {
  const id = randomUUID();
  const steal = opts.steal ?? (Bun.env.CC_REMOTE_STEAL === "1" || Bun.env.CC_REMOTE_STEAL === "true");
  const dataMaxBytes = Math.max(Number(Bun.env.CC_REMOTE_SPOOL_BYTES) || 0, DEFAULT_SPOOL_BYTES);
  const stdin = new PassThrough(), stdout = new PassThrough(), events = new EventEmitter();

  let lastOut = 0, nextIn = 0;
  let inQueue: { seq: number; line: string }[] = [];
  let connectedOnce = false, attempted = false, ready = false, finished = false, killed = false;
  let exitCode: number | null = null, signalCode: NodeJS.Signals | null = null, attempt = 0;
  let child: ChildProcess | undefined, reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (code: number | null, signal: NodeJS.Signals | null = null, err?: Error) => {
    if (finished) return;
    finished = true; ready = false;
    clearTimeout(reconnectTimer); reconnectTimer = undefined;
    opts.signal?.removeEventListener("abort", onAbort);
    exitCode = code; signalCode = signal; stdout.end();
    err ? events.emit("error", err) : events.emit("exit", code, signal);
  };

  const remoteKill = () => {
    const [cmd, ...baseArgs] = opts.ssh;
    const killCmd = opts.killCommand ? opts.killCommand(id) : `${REMOTE_PATH} exec cc-remoted kill ${id}`;
    const p = spawn(cmd!, [...baseArgs, killCmd], { stdio: "ignore", windowsHide: true });
    p.on("error", () => {});
    p.unref();
    setTimeout(() => { try { if (p.exitCode === null && p.signalCode === null) p.kill("SIGTERM"); } catch {} }, 5000).unref();
  };

  const stop = (sig: NodeJS.Signals = "SIGTERM", err?: Error) => {
    if (finished) return false;
    killed = true;
    const proc = child;
    child = undefined;
    if (ready && proc?.stdin?.writable) {
      proc.stdin.end(encodeMsg({ type: "close" }));
      setTimeout(() => {
        try { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM"); } catch {}
      }, 1500).unref();
    } else {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill(sig); } catch {}
      }
      if (attempted || connectedOnce) remoteKill();
    }
    finish(null, sig, err);
    return true;
  };

  const onAbort = () => {
    const r = opts.signal?.reason;
    stop("SIGTERM", r instanceof Error ? r : Object.assign(new Error("Aborted"), { name: "AbortError" }));
  };

  const stdinParser = createLineParser(
    (line) => {
      const entry = { seq: ++nextIn, line };
      inQueue.push(entry);
      if (ready && child?.stdin?.writable) child.stdin.write(encodeMsg({ type: "in", seq: entry.seq, line }));
    },
    undefined,
    Infinity,
  );
  stdin.on("data", stdinParser.push).on("end", stdinParser.flush).on("error", () => {});

  const scheduleReconnect = () => {
    if (finished) return;
    const delay = Math.min(3000, 500 * 2 ** attempt++) * (0.75 + Math.random() / 2);
    reconnectTimer = setTimeout(() => { reconnectTimer = undefined; connect(); }, delay);
  };

  const connect = () => {
    if (finished) return;
    attempted = true;
    const [cmd, ...baseArgs] = opts.ssh;
    const proc = spawn(cmd!, [...baseArgs, opts.remoteCommand ?? `${REMOTE_PATH} exec cc-remoted attach`], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = proc;
    let outParser: LineParser | undefined;
    proc.stdin!.on("error", () => {});
    proc.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));

    const hello: ClientMsg = connectedOnce
      ? { type: "hello", protocol: PROTOCOL, id, out: lastOut, ...(steal ? { steal: true } : {}) }
      : { type: "hello", protocol: PROTOCOL, id, out: lastOut, spawn: opts.spawn, ...(steal ? { steal: true } : {}) };
    proc.stdin!.write(encodeMsg(hello));

    const reject = (msg: string, code: number) => {
      console.error(`cc-remote: ${msg}`);
      detachLine();
      outParser?.stop();
      if (child === proc) child = undefined;
      try { proc.kill(); } catch {}
      finish(code, null);
    };

    const onServerLine = (raw: string) => {
      if (finished || child !== proc || !raw) return;
      let msg: ServerMsg;
      try { msg = JSON.parse(raw) as ServerMsg; } catch {
        return reject(`invalid daemon message: ${raw.slice(0, 200)}`, 1);
      }
      switch (msg.type) {
        case "out":
          if (msg.seq > lastOut) {
            lastOut = msg.seq;
            stdout.write(`${msg.line}\n`);
          }
          return;
        case "ack_in":
          while (inQueue.length && inQueue[0]!.seq <= msg.seq) inQueue.shift();
          return;
        case "stderr":
          if (msg.text) process.stderr.write(msg.text);
          return;
        case "exit":
          outParser?.stop();
          if (child === proc) child = undefined;
          try { proc.stdin!.end(); } catch {}
          setTimeout(() => {
            try { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM"); } catch {}
          }, 500).unref();
          finish(msg.code, msg.signal);
          return;
        case "error":
          return reject(`remote session ${msg.code}: ${msg.message}`, 1);
      }
    };

    const detachLine = readLine(proc.stdout!, (line, rest, err) => {
      if (finished || child !== proc) return;
      if (err) return reject(`daemon handshake failed: ${err.message}`, 1);
      if (line === null) return;
      let first: any;
      try { first = JSON.parse(line); } catch {
        return reject(
          `invalid daemon response: ${line.slice(0, 200)}; run \`cc-remote daemon install\` on the remote host`,
          1,
        );
      }
      if (first?.type === "error" && typeof first.code === "string" && typeof first.message === "string") {
        return reject(`remote session ${first.code}: ${first.message}`, 1);
      }
      if (first?.type === "ok" && typeof first.protocol === "number" && typeof first.in === "number") {
        if (first.protocol !== PROTOCOL) {
          return reject(
            `daemon protocol mismatch (expected ${PROTOCOL}, got ${first.protocol}); run \`cc-remote daemon install\` on the remote host`,
            1,
          );
        }
        connectedOnce = true;
        attempt = 0;
        ready = true;
        while (inQueue.length && inQueue[0]!.seq <= first.in) inQueue.shift();
        for (const q of inQueue) {
          if (proc.stdin!.writable) proc.stdin!.write(encodeMsg({ type: "in", seq: q.seq, line: q.line }));
        }
        outParser = createLineParser(
          onServerLine,
          (streamErr) => reject(`daemon stream error: ${streamErr.message}`, 1),
          dataMaxBytes,
        );
        proc.stdout!.on("data", outParser.push);
        if (rest.length) outParser.push(rest);
        return;
      }
      const got = typeof first?.protocol === "number" ? `protocol ${first.protocol}` : "legacy response";
      return reject(
        `daemon protocol mismatch (expected protocol ${PROTOCOL}, got ${got}); run \`cc-remote daemon install\` on the remote host`,
        1,
      );
    }, HANDSHAKE_MAX_BYTES);

    proc.on("error", (err) => {
      if (finished || child !== proc) return;
      detachLine(); outParser?.stop(); ready = false; child = undefined;
      if (!connectedOnce && (err as NodeJS.ErrnoException).code === "ENOENT") return finish(null, null, err);
      scheduleReconnect();
    });
    proc.on("close", () => {
      if (finished || child !== proc) return;
      detachLine(); outParser?.stop(); ready = false; child = undefined;
      scheduleReconnect();
    });
  };

  if (opts.signal?.aborted) {
    queueMicrotask(onAbort);
  } else {
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.upload) {
      opts.upload().catch(() => {}).finally(() => { if (!finished) connect(); });
    } else {
      connect();
    }
  }

  return {
    stdin, stdout,
    get killed() { return killed; }, get exitCode() { return exitCode; }, get signalCode() { return signalCode; },
    kill: (signal) => stop(signal),
    on: (e, l) => events.on(e, l), once: (e, l) => events.once(e, l), off: (e, l) => events.off(e, l),
  };
}
