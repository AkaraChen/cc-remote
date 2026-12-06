import type { Readable } from "node:stream";

export const PROTOCOL = 2;
export const HANDSHAKE_MAX_BYTES = 64 * 1024;
export const DEFAULT_SPOOL_BYTES = 64 * 1024 * 1024;
export const REMOTE_PATH = `PATH="$HOME/.local/bin:$PATH"`;
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export type SpawnSpec = { argv: string[]; cwd: string; env: Record<string, string> };
export type ClientMsg =
  | { type: "hello"; protocol: number; id: string; out: number; spawn?: SpawnSpec; steal?: boolean }
  | { type: "in"; seq: number; line: string }
  | { type: "close" };
export type ServerMsg =
  | { type: "ok"; protocol: number; in: number }
  | { type: "error"; code: "gone" | "busy" | "refused"; message: string }
  | { type: "out"; seq: number; line: string }
  | { type: "ack_in"; seq: number }
  | { type: "stderr"; text: string }
  | { type: "exit"; code: number | null; signal: NodeJS.Signals | null };
export type InstanceInfo = {
  id: string; state: "running" | "detached" | "exited"; pid?: number; cwd: string;
  started: number; baseSeq: number; outSeq: number; inSeq: number; bytes: number;
};
export type Control = { version: true } | { status: true } | { kill: string } | { stop: true };
export const encodeMsg = (msg: ClientMsg | ServerMsg): string => `${JSON.stringify(msg)}\n`;

const stripCr = (b: Buffer, start: number, end: number) =>
  b.toString("utf8", start, end > start && b[end - 1] === 13 ? end - 1 : end);

/** Splits streamed byte chunks on `\n` (stripping `\r`), decoding UTF-8 lines cleanly across chunk boundaries. */
export function createLineParser(
  onLine: (line: string) => void,
  onError?: (err: Error) => void,
  maxBytes = DEFAULT_SPOOL_BYTES,
) {
  let carry: Buffer | undefined, tailBuf: Buffer | undefined;
  let tailPos = 0, stopped = false, limit = maxBytes;

  const stop = (): Buffer => {
    stopped = true;
    const rest = tailBuf ? tailBuf.subarray(tailPos) : Buffer.alloc(0);
    carry = tailBuf = undefined;
    tailPos = 0;
    return rest;
  };

  return {
    push(raw: Buffer | Uint8Array | string) {
      if (stopped) return;
      const c = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      for (let start = 0; !stopped && start < c.length;) {
        const nl = c.indexOf(10, start);
        const end = nl < 0 ? c.length : nl;
        const span = end - start;
        if ((carry?.length ?? 0) + span > limit) {
          stop();
          return onError?.(new Error(`line exceeds ${limit} bytes`));
        }
        if (nl < 0) {
          if (span > 0) carry = carry ? Buffer.concat([carry, c.subarray(start)]) : c.subarray(start);
          break;
        }
        const full = carry ? (span > 0 ? Buffer.concat([carry, c.subarray(start, end)]) : carry) : undefined;
        const line = full ? stripCr(full, 0, full.length) : stripCr(c, start, end);
        carry = undefined;
        tailBuf = c;
        tailPos = start = nl + 1;
        onLine(line);
      }
      tailBuf = undefined;
      tailPos = 0;
    },
    flush() {
      if (stopped || !carry?.length) return;
      const line = stripCr(carry, 0, carry.length);
      carry = undefined;
      if (line) onLine(line);
    },
    stop,
    setMaxBytes(n: number) { limit = n; },
  };
}

/** Reads one `\n`-delimited line, then detaches and passes the line plus any coalesced tail bytes. */
export function readLine(
  stream: Readable,
  onLine: (line: string | null, rest: Buffer, error?: Error) => void,
  maxBytes = HANDSHAKE_MAX_BYTES,
): () => void {
  let done = false;
  const off = () => {
    done = true;
    parser.stop();
    stream.off("data", parser.push).off("end", onEnd).off("close", onEnd).off("error", onErr);
  };
  const end = (line: string | null, rest: Buffer = Buffer.alloc(0), error?: Error) => {
    if (done) return;
    off();
    onLine(line, rest, error);
  };
  const parser = createLineParser((l) => end(l, parser.stop()), (e) => end(null, undefined, e), maxBytes);
  const onEnd = () => end(null);
  const onErr = (err: Error) => end(null, undefined, err);
  stream.on("data", parser.push).on("end", onEnd).on("close", onEnd).on("error", onErr);
  return off;
}
