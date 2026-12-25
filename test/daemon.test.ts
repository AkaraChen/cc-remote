import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { openSpool } from "../src/spool";
import { daemonEnabled, hostDir, rsh, splitArgs, uploadCommand, uploadTranscript } from "../src/ssh";
import { createLineParser, PROTOCOL, readLine } from "../src/wire";

const dir = mkdtempSync(join(tmpdir(), "cc-remote-daemon-unit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("wire protocol constants", () => {
  test("uses protocol v2", () => {
    expect(PROTOCOL).toBe(2);
  });
});

describe("readLine", () => {
  test("handles fragmented chunks and coalesced trailing bytes without intercepting later data", () => {
    const stream = new PassThrough();
    const calls: { line: string | null; rest: string; err?: Error }[] = [];
    const tail: string[] = [];

    readLine(stream, (line, rest, err) => {
      calls.push({ line, rest: rest.toString("utf8"), err });
      if (rest.length) tail.push(rest.toString("utf8"));
      stream.on("data", (c: Buffer) => tail.push(c.toString("utf8")));
    });

    stream.write("hel");
    stream.write("lo\npart1\n");
    stream.write("part2\n");

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ line: "hello", rest: "part1\n", err: undefined });
    expect(tail.join("")).toBe("part1\npart2\n");
  });

  test("strips trailing CR in CRLF lines", () => {
    const stream = new PassThrough();
    let result: { line: string | null; rest: string } | undefined;
    readLine(stream, (line, rest) => { result = { line, rest: rest.toString("utf8") }; });
    stream.write("ack\r\nbody");
    expect(result).toEqual({ line: "ack", rest: "body" });
  });

  test("rejects lines exceeding maxBytes both across chunks and on newline chunk", () => {
    const s1 = new PassThrough();
    let err1: Error | undefined;
    readLine(s1, (_line, _rest, err) => { err1 = err; }, 4);
    s1.write("12345");
    expect(err1?.message).toContain("exceeds 4 bytes");

    const s2 = new PassThrough();
    let err2: Error | undefined;
    readLine(s2, (_line, _rest, err) => { err2 = err; }, 4);
    s2.write("12");
    s2.write("345\nrest");
    expect(err2?.message).toContain("exceeds 4 bytes");

    const s3 = new PassThrough();
    let okLine: string | null | undefined;
    let err3: Error | undefined;
    readLine(s3, (line, _rest, err) => { okLine = line; err3 = err; }, 4);
    s3.write("1234\nok");
    expect(err3).toBeUndefined();
    expect(okLine).toBe("1234");
  });

  test("returns null on EOF before newline and supports detach()", async () => {
    const s1 = new PassThrough();
    const got = await new Promise<string | null>((resolve) => {
      readLine(s1, (line) => resolve(line));
      s1.end("partial");
    });
    expect(got).toBeNull();

    const s2 = new PassThrough();
    let called = false;
    const detach = readLine(s2, () => { called = true; });
    detach();
    s2.end("hello\n");
    await Bun.sleep(10);
    expect(called).toBe(false);
  });
});

describe("createLineParser", () => {
  test("reassembles multi-byte UTF-8 across chunks, handles CRLF, and emits multiple lines per chunk", () => {
    const lines: string[] = [];
    const parser = createLineParser((line) => lines.push(line));
    const utf8Line = Buffer.from("你好🚀世界\r\nsecond\nthird", "utf8");
    // Split directly inside multi-byte UTF-8 characters.
    parser.push(utf8Line.subarray(0, 4));
    parser.push(utf8Line.subarray(4, 9));
    parser.push(utf8Line.subarray(9));
    expect(lines).toEqual(["你好🚀世界", "second"]);
    parser.flush();
    expect(lines).toEqual(["你好🚀世界", "second", "third"]);
  });

  test("supports >64 KiB single lines under default limit", () => {
    const lines: string[] = [];
    let err: Error | undefined;
    const parser = createLineParser((line) => lines.push(line), (e) => { err = e; });
    const big = "X".repeat(128 * 1024);
    parser.push(Buffer.from(`${big}\n`));
    expect(err).toBeUndefined();
    expect(lines).toEqual([big]);
  });

  test("reports maxBytes violation and stops processing", () => {
    const lines: string[] = [];
    let err: Error | undefined;
    const parser = createLineParser((line) => lines.push(line), (e) => { err = e; }, 5);
    parser.push(Buffer.from("ok\n123456\nafter\n"));
    expect(lines).toEqual(["ok"]);
    expect(err?.message).toContain("exceeds 5 bytes");
  });

  test("stop() halts processing remaining lines in the same chunk", () => {
    const lines: string[] = [];
    const parser = createLineParser((line) => {
      lines.push(line);
      if (line === "halt") parser.stop();
    });
    parser.push(Buffer.from("one\nhalt\ntwo\n"));
    expect(lines).toEqual(["one", "halt"]);
    parser.flush();
    expect(lines).toEqual(["one", "halt"]);
  });
});

describe("openSpool", () => {
  const collect = (spool: ReturnType<typeof openSpool>, id: string, afterSeq: number) => {
    const items: { seq: number; line: string }[] = [];
    spool.replay(id, afterSeq, (seq, line) => items.push({ seq, line }));
    return items;
  };

  test("appends lines with UTF-8 byte accounting and replays strictly after afterSeq", () => {
    const spool = openSpool(":memory:");
    try {
      expect(spool.append("s1", 1, "")).toBe(1);
      expect(spool.append("s1", 2, "hello")).toBe(6);
      expect(spool.append("s1", 3, "你好")).toBe(7);

      expect(collect(spool, "s1", 0)).toEqual([
        { seq: 1, line: "" },
        { seq: 2, line: "hello" },
        { seq: 3, line: "你好" },
      ]);
      expect(collect(spool, "s1", 1)).toEqual([
        { seq: 2, line: "hello" },
        { seq: 3, line: "你好" },
      ]);
      expect(collect(spool, "s1", 3)).toEqual([]);
    } finally {
      spool.close();
    }
  });

  test("replays >256 KiB total and >64 KiB single lines losslessly in order", () => {
    const spool = openSpool(":memory:");
    try {
      const lines: string[] = [];
      let total = 0;
      for (let i = 1; i <= 10; i++) {
        const line = i === 5 ? `BIG_${"K".repeat(96 * 1024)}` : `L${i}_${"A".repeat(25 * 1024)}`;
        lines.push(line);
        total += spool.append("big", i, line);
      }
      expect(total).toBeGreaterThan(256 * 1024);

      const full = collect(spool, "big", 0);
      expect(full.map((x) => x.line)).toEqual(lines);
      expect(full.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

      const mid = collect(spool, "big", 4);
      expect(mid.map((x) => x.seq)).toEqual([5, 6, 7, 8, 9, 10]);
      expect(mid[0]!.line).toBe(lines[4]);
    } finally {
      spool.close();
    }
  });

  test("trim retains targetBytes, handles oversized single lines, and advances baseSeq cleanly", () => {
    const spool = openSpool(":memory:");
    try {
      // 10 lines * 100 bytes (99 chars + newline) = 1000 bytes.
      for (let i = 1; i <= 10; i++) spool.append("t1", i, `L${String(i).padStart(2, "0")}_${"x".repeat(95)}`);
      const res1 = spool.trim("t1", 500, 1000);
      expect(res1).toEqual({ baseSeq: 5, bytes: 500 });
      expect(collect(spool, "t1", res1.baseSeq).map((x) => x.seq)).toEqual([6, 7, 8, 9, 10]);

      // Single line larger than targetBytes (500) but <= cap (1000) is kept alone.
      spool.append("t2", 1, "A".repeat(99)); // 100 bytes
      spool.append("t2", 2, "B".repeat(799)); // 800 bytes
      expect(spool.trim("t2", 500, 1000)).toEqual({ baseSeq: 1, bytes: 800 });
      expect(collect(spool, "t2", 1).map((x) => x.seq)).toEqual([2]);

      // Single line exceeding cap (1000) is dropped completely.
      spool.append("t3", 1, "A".repeat(99));
      spool.append("t3", 2, "C".repeat(1200));
      expect(spool.trim("t3", 500, 1000)).toEqual({ baseSeq: 2, bytes: 0 });
      expect(collect(spool, "t3", 0)).toEqual([]);
    } finally {
      spool.close();
    }
  });

  test("drop isolates target instance and reopen clears stale rows plus legacy chunks table", () => {
    const dbPath = join(dir, "restart.db");
    const legacy = new Database(dbPath, { create: true });
    legacy.run("CREATE TABLE chunks (id TEXT, offset INTEGER, data BLOB)");
    legacy.run("INSERT INTO chunks VALUES ('old', 0, X'01')");
    legacy.close();

    const s1 = openSpool(dbPath);
    s1.append("a", 1, "alpha");
    s1.append("b", 1, "beta");
    s1.drop("a");
    expect(collect(s1, "a", 0)).toEqual([]);
    expect(collect(s1, "b", 0)).toEqual([{ seq: 1, line: "beta" }]);
    s1.close();

    const s2 = openSpool(dbPath);
    try {
      expect(collect(s2, "b", 0)).toEqual([]);
    } finally {
      s2.close();
    }
  });

  test("appendBatch inserts multiple UTF-8 lines transactionally and handles empty batches", () => {
    const spool = openSpool(":memory:");
    try {
      expect(spool.appendBatch("b1", 1, [])).toBe(0);
      expect(spool.appendBatch("b1", 1, ["", "hello", "你好"])).toBe(14);
      expect(collect(spool, "b1", 0)).toEqual([
        { seq: 1, line: "" },
        { seq: 2, line: "hello" },
        { seq: 3, line: "你好" },
      ]);
    } finally {
      spool.close();
    }
  });

  test("trim handles empty spool and repeated no-op trims cleanly", () => {
    const spool = openSpool(":memory:");
    try {
      expect(spool.trim("empty", 500, 1000)).toEqual({ baseSeq: 0, bytes: 0 });
      spool.appendBatch("t4", 1, Array.from({ length: 10 }, (_, i) => `L${String(i + 1).padStart(2, "0")}_${"x".repeat(95)}`));
      expect(spool.trim("t4", 500, 1000)).toEqual({ baseSeq: 5, bytes: 500 });
      expect(spool.trim("t4", 500, 1000)).toEqual({ baseSeq: 5, bytes: 500 });
      expect(collect(spool, "t4", 5).map((x) => x.seq)).toEqual([6, 7, 8, 9, 10]);
    } finally {
      spool.close();
    }
  });
});

describe("splitArgs, rsh, and uploadCommand", () => {
  test("splitArgs parses quotes, spaces, and Windows paths", () => {
    expect(splitArgs(`ssh -p 2222`)).toEqual(["ssh", "-p", "2222"]);
    expect(splitArgs(`"/path/with spaces/ssh" -i '/my key/id_ed25519' -p 2222`)).toEqual([
      "/path/with spaces/ssh",
      "-i",
      "/my key/id_ed25519",
      "-p",
      "2222",
    ]);
    expect(splitArgs(`"C:\\Program Files\\OpenSSH\\ssh.exe" -p 2222`)).toEqual([
      "C:\\Program Files\\OpenSSH\\ssh.exe",
      "-p",
      "2222",
    ]);
    expect(splitArgs(`"C:\\Program Files\\OpenSSH\\ssh.exe" -S ""`)).toEqual([
      "C:\\Program Files\\OpenSSH\\ssh.exe",
      "-S",
      "",
    ]);
    expect(splitArgs(`ssh -i /my\\ dir/key`)).toEqual(["ssh", "-i", "/my dir/key"]);
  });

  test("rsh preserves ControlMaster on custom ssh unless user sets mux flags", () => {
    const prev = Bun.env.CC_REMOTE_SSH;
    const isWin = process.platform === "win32";
    const expectedSocket = `/tmp/cc-remote-${userInfo().uid}-%C`;
    try {
      Bun.env.CC_REMOTE_SSH = `"/path/with spaces/ssh" -p 2222 -i /tmp/MyKey`;
      const custom = rsh();
      expect(custom.slice(0, 5)).toEqual(["/path/with spaces/ssh", "-p", "2222", "-i", "/tmp/MyKey"]);
      if (!isWin) {
        expect(custom).toContain("ControlMaster=auto");
        expect(custom).toContain(`ControlPath=${expectedSocket}`);
        expect(custom).toContain("ControlPersist=10m");
      }
      expect(custom.slice(-4)).toEqual(["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]);

      for (const suppressed of [
        "ssh -o ControlMaster=no -p 2222",
        "ssh -oControlPath=/tmp/custom.sock",
        'ssh -o "ControlMaster yes"',
        "ssh -S /tmp/sock",
        "ssh -Snone",
        "ssh -M -p 2222",
        "ssh -4M",
      ]) {
        Bun.env.CC_REMOTE_SSH = suppressed;
        const out = rsh();
        expect(out).not.toContain("ControlMaster=auto");
        expect(out.slice(-4)).toEqual(["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]);
      }

      Bun.env.CC_REMOTE_SSH = "tsh ssh";
      expect(rsh()).toEqual(["tsh", "ssh"]);
    } finally {
      if (prev === undefined) delete Bun.env.CC_REMOTE_SSH;
      else Bun.env.CC_REMOTE_SSH = prev;
    }
  });

  test("uploadCommand compares byte size and replaces atomically via temp file", () => {
    const cmd = uploadCommand("sess-1", "/work/app", 4096);
    expect(cmd).toContain("$(wc -c < \"$F\") -lt 4096");
    expect(cmd).toContain('cat > "$F.tmp" && mv "$F.tmp" "$F"');
  });

  test("uploadTranscript sends the file only when the host's copy is missing or smaller", async () => {
    const root = mkdtempSync(join(dir, "upload-")), home = join(root, "home"), log = join(root, "stdin.log");
    mkdirSync(home);
    // Stands in for ssh: runs the command with its own HOME and records how many bytes were sent.
    const fake = join(root, "ssh.sh");
    writeFileSync(fake, `cat > "${root}/in"\nwc -c < "${root}/in" >> "${log}"\nHOME="${home}" CLAUDE_CONFIG_DIR= sh -c "$1" < "${root}/in"\n`);
    const cwd = "/work/app", sid = "sess-1", local = join(root, "local.jsonl");
    const upload = () => uploadTranscript(["sh", fake], sid, cwd, local);
    const sent = () => { const all = readFileSync(log, "utf8").trim().split(/\s+/).map(Number); rmSync(log); return all; };
    const remote = () => {
      const projects = join(home, ".claude/projects"), [project] = readdirSync(projects);
      return join(projects, project!, `${sid}.jsonl`);
    };

    writeFileSync(local, "0123456789");
    await upload();
    expect(existsSync(join(home, hostDir(cwd)))).toBe(true);
    expect(readFileSync(remote(), "utf8")).toBe("0123456789");
    expect(sent()).toEqual([0, 10]);

    await upload();
    expect(sent()).toEqual([0]);

    writeFileSync(remote(), "longer than the local copy");
    await upload();
    expect(readFileSync(remote(), "utf8")).toBe("longer than the local copy");
    expect(sent()).toEqual([0]);

    writeFileSync(remote(), "short");
    await upload();
    expect(readFileSync(remote(), "utf8")).toBe("0123456789");
    expect(sent()).toEqual([0, 10]);
  });
});

describe("daemonEnabled", () => {
  test("respects CC_REMOTE_DAEMON=off", () => {
    const prev = Bun.env.CC_REMOTE_DAEMON;
    try {
      delete Bun.env.CC_REMOTE_DAEMON;
      expect(daemonEnabled()).toBe(true);
      Bun.env.CC_REMOTE_DAEMON = "off";
      expect(daemonEnabled()).toBe(false);
    } finally {
      if (prev === undefined) delete Bun.env.CC_REMOTE_DAEMON;
      else Bun.env.CC_REMOTE_DAEMON = prev;
    }
  });
});

describe("daemon install without systemctl", () => {
  test("fails early with a clean error on Linux when systemctl is absent from PATH", async () => {
    if (process.platform !== "linux") return;
    const realHome = userInfo().homedir;
    const wrapper = join(realHome, ".local", "bin", "cc-remoted");
    const existedBefore = existsSync(wrapper);
    const env: Record<string, string | undefined> = { ...process.env, HOME: realHome, PATH: "" };
    delete env.CC_REMOTE_NO_SYSTEMD;
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "daemon", "install"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("systemctl not found");
    expect(stderr).not.toContain("ENOENT");
    if (!existedBefore) expect(existsSync(wrapper)).toBe(false);
  });
});
