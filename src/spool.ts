import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Spool = {
  append(id: string, seq: number, line: string): number;
  replay(id: string, afterSeq: number, write: (seq: number, line: string) => void): void;
  trim(id: string, targetBytes: number, cap?: number): { baseSeq: number; bytes: number };
  drop(id: string): void;
  close(): void;
};

/** Opens the line-level SQLite spool in WAL mode and clears leftover rows from any prior daemon run. */
export function openSpool(path: string): Spool {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    DROP TABLE IF EXISTS chunks;
    CREATE TABLE IF NOT EXISTS lines (
      id    TEXT    NOT NULL,
      seq   INTEGER NOT NULL,
      line  TEXT    NOT NULL,
      bytes INTEGER NOT NULL,
      PRIMARY KEY (id, seq)
    ) WITHOUT ROWID;
    DELETE FROM lines;
  `);

  const insert = db.query("INSERT INTO lines (id, seq, line, bytes) VALUES (?, ?, ?, ?)");
  const selectReplay = db.query("SELECT seq, line FROM lines WHERE id = ? AND seq > ? ORDER BY seq");
  const selectSizesDesc = db.query("SELECT seq, bytes FROM lines WHERE id = ? ORDER BY seq DESC");
  const delUpTo = db.query("DELETE FROM lines WHERE id = ? AND seq <= ?");
  const delAll = db.query("DELETE FROM lines WHERE id = ?");

  return {
    append(id, seq, line) {
      const bytes = Buffer.byteLength(line, "utf8") + 1;
      insert.run(id, seq, line, bytes);
      return bytes;
    },
    replay(id, afterSeq, write) {
      for (const row of selectReplay.iterate(id, afterSeq) as Iterable<{ seq: number; line: string }>) {
        write(row.seq, row.line);
      }
    },
    trim(id, targetBytes, cap = targetBytes * 2) {
      let keptBytes = 0;
      let firstKeptSeq: number | null = null;
      let deleteUpTo: number | null = null;
      for (const row of selectSizesDesc.all(id) as { seq: number; bytes: number }[]) {
        const fitTarget = keptBytes + row.bytes <= targetBytes;
        const fitSingle = firstKeptSeq === null && row.bytes <= cap;
        if (fitTarget || fitSingle) {
          keptBytes += row.bytes;
          firstKeptSeq = row.seq;
        } else {
          deleteUpTo = row.seq;
          break;
        }
      }
      if (deleteUpTo !== null) {
        delUpTo.run(id, deleteUpTo);
        return { baseSeq: deleteUpTo, bytes: keptBytes };
      }
      return { baseSeq: firstKeptSeq !== null ? firstKeptSeq - 1 : 0, bytes: keptBytes };
    },
    drop(id) { delAll.run(id); },
    close() { db.close(); },
  };
}
