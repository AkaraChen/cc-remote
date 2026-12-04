import type { Readable } from "node:stream";

export const PROTOCOL = 2;
export const HANDSHAKE_MAX_BYTES = 64 * 1024;
export const DEFAULT_SPOOL_BYTES = 64 * 1024 * 1024;

/** Native installs of claude live in ~/.local/bin, which non-interactive ssh shells often leave off PATH. */
export const REMOTE_PATH = `PATH="$HOME/.local/bin:$PATH"`;

export type SpawnSpec = { argv: string[]; cwd: string; env: Record<string, string> };

// Client -> Daemon
export type ClientMsg =
  | { type: "hello"; protocol: number; id: string; out: number; spawn?: SpawnSpec; steal?: boolean }
  | { type: "in"; seq: number; line: string }
  | { type: "close" };

// Daemon -> Client
export type ServerMsg =
  | { type: "ok"; protocol: number; in: number }
  | { type: "error"; code: "gone" | "busy" | "refused"; message: string }
  | { type: "out"; seq: number; line: string }
  | { type: "ack_in"; seq: number }
  | { type: "stderr"; text: string }
  | { type: "exit"; code: number | null; signal: NodeJS.Signals | null };

export type InstanceInfo = {
  id: string;
  state: "running" | "detached" | "exited";
  pid?: number;
  cwd: string;
  started: number;
  baseSeq: number;
  outSeq: number;
  inSeq: number;
  bytes: number;
};

export type Control = { version: true } | { status: true } | { kill: string } | { stop: true };

/** Serializes one NDJSON frame for the daemon wire protocol. */
export const encodeMsg = (msg: ClientMsg | ServerMsg): string => `${JSON.stringify(msg)}\n`;

/** Reads one `\n`-delimited line, then detaches and passes the line plus any coalesced tail bytes. */
export function readLine(
  stream: Readable,
  onLine: (line: string | null, rest: Buffer, error?: Error) => void,
  maxBytes = HANDSHAKE_MAX_BYTES,
): () => void {
  const chunks: Buffer[] = [];
  let len = 0, done = false;
  const detach = () => { done = true; stream.off("data", onData).off("end", onEnd).off("close", onEnd).off("error", onError); };
  const finish = (line: string | null, rest: Buffer, error?: Error) => { if (!done) { detach(); onLine(line, rest, error); } };
  const onData = (raw: Buffer | Uint8Array | string) => {
    const c = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const nl = c.indexOf(10);
    if (nl >= 0) {
      if (len + nl > maxBytes) return finish(null, Buffer.alloc(0), new Error(`line exceeds ${maxBytes} bytes`));
      const head = chunks.length ? Buffer.concat([...chunks, c.subarray(0, nl)]) : c.subarray(0, nl);
      return finish((head.at(-1) === 13 ? head.subarray(0, -1) : head).toString("utf8"), c.subarray(nl + 1));
    }
    if ((len += c.length) > maxBytes) return finish(null, Buffer.alloc(0), new Error(`line exceeds ${maxBytes} bytes`));
    if (c.length) chunks.push(c);
  };
  const onEnd = () => finish(null, Buffer.alloc(0));
  const onError = (err: Error) => finish(null, Buffer.alloc(0), err);
  stream.on("data", onData).on("end", onEnd).on("close", onEnd).on("error", onError);
  return detach;
}

export type LineParser = {
  push(chunk: Buffer | Uint8Array | string): void;
  flush(): void;
  stop(): void;
};

/**
 * Splits streamed byte chunks on `\n` (stripping optional `\r`), decoding each complete line
 * from raw UTF-8 bytes so multi-byte sequences spanning chunks never tear.
 */
export function createLineParser(
  onLine: (line: string) => void,
  onError?: (err: Error) => void,
  maxBytes = DEFAULT_SPOOL_BYTES,
): LineParser {
  const chunks: Buffer[] = [];
  let len = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    chunks.length = 0;
    len = 0;
  };

  const fail = (err: Error) => {
    stop();
    onError?.(err);
  };

  return {
    push(raw) {
      if (stopped) return;
      const c = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      let start = 0;
      while (!stopped && start < c.length) {
        const nl = c.indexOf(10, start);
        if (nl < 0) {
          const rem = c.subarray(start);
          if (len + rem.length > maxBytes) return fail(new Error(`line exceeds ${maxBytes} bytes`));
          if (rem.length) { chunks.push(rem); len += rem.length; }
          return;
        }
        const part = c.subarray(start, nl);
        if (len + part.length > maxBytes) return fail(new Error(`line exceeds ${maxBytes} bytes`));
        const full = chunks.length ? Buffer.concat([...chunks, part]) : part;
        chunks.length = 0;
        len = 0;
        const line = (full.at(-1) === 13 ? full.subarray(0, -1) : full).toString("utf8");
        start = nl + 1;
        onLine(line);
      }
    },
    flush() {
      if (stopped || len === 0) return;
      const full = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      chunks.length = 0;
      len = 0;
      const trimmed = full.at(-1) === 13 ? full.subarray(0, -1) : full;
      if (trimmed.length) onLine(trimmed.toString("utf8"));
    },
    stop,
  };
}
