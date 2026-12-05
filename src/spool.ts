import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Opens the line-level SQLite spool in WAL mode and clears leftover rows from any prior daemon run. */
export function openSpool(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    DROP TABLE IF EXISTS chunks;
    CREATE TABLE IF NOT EXISTS lines (id TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (id, seq)) WITHOUT ROWID;
    DELETE FROM lines;
  `);

  const insert = db.query("INSERT INTO lines (id, seq, line, bytes) VALUES (?, ?, ?, ?)");
  const selectReplay = db.query("SELECT seq, line FROM lines WHERE id = ? AND seq > ? ORDER BY seq");
  const trimQuery = db.query<{ delSeq: number | null; minKept: number | null; keptBytes: number }, [string, number, number]>(`
    WITH r AS (SELECT seq, bytes, ROW_NUMBER() OVER (ORDER BY seq DESC) rn, SUM(bytes) OVER (ORDER BY seq DESC ROWS UNBOUNDED PRECEDING) cum FROM lines WHERE id = ?1)
    SELECT MAX(CASE WHEN NOT (cum <= ?2 OR (rn = 1 AND bytes <= ?3)) THEN seq END) delSeq,
           MIN(CASE WHEN cum <= ?2 OR (rn = 1 AND bytes <= ?3) THEN seq END) minKept,
           COALESCE(SUM(CASE WHEN cum <= ?2 OR (rn = 1 AND bytes <= ?3) THEN bytes END), 0) keptBytes FROM r
  `);
  const delUpTo = db.query("DELETE FROM lines WHERE id = ? AND seq <= ?");
  const delAll = db.query("DELETE FROM lines WHERE id = ?");

  const append = (id: string, seq: number, line: string): number => {
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    insert.run(id, seq, line, bytes);
    return bytes;
  };
  const insertBatch = db.transaction((id: string, startSeq: number, lines: string[]): number => {
    let total = 0;
    for (let i = 0; i < lines.length; i++) total += append(id, startSeq + i, lines[i]!);
    return total;
  });

  return {
    append,
    appendBatch: (id: string, startSeq: number, lines: string[]): number =>
      (lines.length ? insertBatch(id, startSeq, lines) : 0),
    replay: (id: string, afterSeq: number, write: (seq: number, line: string) => void) => {
      for (const r of selectReplay.values(id, afterSeq) as Iterable<[number, string]>) write(r[0], r[1]);
    },
    trim(id: string, targetBytes: number, cap = targetBytes * 2): { baseSeq: number; bytes: number } {
      const row = trimQuery.get(id, targetBytes, cap)!;
      if (row.delSeq === null) return { baseSeq: row.minKept !== null ? row.minKept - 1 : 0, bytes: row.keptBytes };
      delUpTo.run(id, row.delSeq);
      return { baseSeq: row.delSeq, bytes: row.keptBytes };
    },
    drop: (id: string) => { delAll.run(id); },
    close: () => db.close(),
  };
}
export type Spool = ReturnType<typeof openSpool>;
