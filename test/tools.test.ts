import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bash as makeBash,
  createShellTaskBridge,
  edit as makeEdit,
  glob as makeGlob,
  grep as makeGrep,
  notebookEdit as makeNotebookEdit,
  read as makeRead,
  type ShellTaskStatus,
  type StashedResult,
  TASK_OUTPUT_TAIL_BYTES,
  TaskOutputBuffer,
  type TaskOutputSnapshot,
  type ToolStash,
  workspace,
  write as makeWrite,
} from "../src/tools";

const dir = mkdtempSync(join(tmpdir(), "cc-remote-test-"));
const ws = workspace(dir);
const [bash, edit, glob, grep, notebookEdit, read, write] = [makeBash, makeEdit, makeGlob, makeGrep, makeNotebookEdit, makeRead, makeWrite].map((t) => t(ws));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Result = { content: { type: string; text?: string }[]; isError?: boolean };
const call = async (t: { handler: (a: any, e: any) => Promise<unknown> }, input: object) => {
  const r = (await t.handler(input, {})) as Result;
  return { text: r.content.map((c) => c.text ?? `[${c.type}]`).join(""), error: !!r.isError };
};

describe("Write and Read", () => {
  test("creates parent directories and reads back with line numbers", async () => {
    const file = join(dir, "a/b/c.txt");
    expect((await call(write, { file_path: file, content: "one\ntwo\nthree\n" })).text).toBe(`File created successfully at: ${file}`);
    expect((await call(write, { file_path: file, content: "one\ntwo\nthree\n" })).text).toContain("updated successfully");
    expect((await call(read, { file_path: file })).text).toBe("     1\tone\n     2\ttwo\n     3\tthree");
    expect((await call(read, { file_path: file, offset: 2, limit: 1 })).text).toBe("     2\ttwo");
  });
  test("reports missing files and directories", async () => {
    expect(await call(read, { file_path: join(dir, "nope") })).toMatchObject({ error: true });
    expect((await call(read, { file_path: dir })).text).toContain("EISDIR");
  });
  test("returns images as image blocks", async () => {
    await Bun.write(join(dir, "x.png"), new Uint8Array([137, 80, 78, 71]));
    expect((await call(read, { file_path: join(dir, "x.png") })).text).toBe("[image]");
  });
  test("handles empty files, EOF offsets, no trailing newline, and zero limit", async () => {
    const empty = join(dir, "empty.txt");
    await Bun.write(empty, "");
    expect((await call(read, { file_path: empty })).text).toContain("contents are empty");

    const two = join(dir, "two.txt");
    await Bun.write(two, "a\nb\n");
    expect((await call(read, { file_path: two, offset: 3 })).text).toContain("shorter than the provided offset (3). The file has 2 lines.");

    const noNl = join(dir, "nonl.txt");
    await Bun.write(noNl, "x\ny\nz");
    expect((await call(read, { file_path: noNl })).text).toBe("     1\tx\n     2\ty\n     3\tz");
    expect((await call(read, { file_path: noNl, offset: 4 })).text).toContain("shorter than the provided offset (4). The file has 3 lines.");
    expect(await call(read, { file_path: noNl, offset: 2, limit: 0 })).toEqual({ text: "", error: false });

    const multi = join(dir, "multi.txt");
    await Bun.write(multi, "alpha\nbeta\ngamma\ndelta\n");
    expect((await call(read, { file_path: multi, offset: 2, limit: 2 })).text).toBe("     2\tbeta\n     3\tgamma");
  });
});

describe("Edit", () => {
  const file = join(dir, "edit.txt");
  test("replaces a unique match literally", async () => {
    await Bun.write(file, "price: 1\nname: x\n");
    expect((await call(edit, { file_path: file, old_string: "price: 1", new_string: "price: $&" })).error).toBe(false);
    expect(await Bun.file(file).text()).toBe("price: $&\nname: x\n");
  });
  test("refuses ambiguous matches unless replace_all", async () => {
    await Bun.write(file, "a a a");
    expect((await call(edit, { file_path: file, old_string: "a", new_string: "b" })).text).toContain("Found 3 matches");
    await call(edit, { file_path: file, old_string: "a", new_string: "b", replace_all: true });
    expect(await Bun.file(file).text()).toBe("b b b");
  });
  test("reports a missing string and creates files from an empty old_string", async () => {
    expect((await call(edit, { file_path: file, old_string: "zzz", new_string: "y" })).text).toContain("not found");
    const created = join(dir, "new.txt");
    await call(edit, { file_path: created, old_string: "", new_string: "hi" });
    expect(await Bun.file(created).text()).toBe("hi");
  });
});

describe("Bash", () => {
  test("merges stdout and stderr and reports exit codes", async () => {
    expect(await call(bash, { command: "echo out; echo err >&2" })).toEqual({ text: "out\nerr", error: false });
    expect(await call(bash, { command: "echo nope; exit 3" })).toEqual({ text: "Exit code 3\nnope", error: true });
  });
  test("keeps the working directory between calls, per workspace", async () => {
    await call(bash, { command: `mkdir -p sub && cd sub` });
    expect((await call(bash, { command: "pwd -P" })).text).toBe(Bun.spawnSync(["realpath", join(dir, "sub")]).stdout.toString().trim());
    const other = makeBash(workspace(tmpdir()));
    expect((await call(other, { command: "pwd -P" })).text).toBe(Bun.spawnSync(["realpath", tmpdir()]).stdout.toString().trim());
  });
  test("resolves relative paths against the workspace", async () => {
    await call(write, { file_path: "rel.txt", content: "here" });
    expect(await Bun.file(join(dir, "rel.txt")).text()).toBe("here");
  });
  test("runs commands in the background and writes their output to a file", async () => {
    const { text } = await call(bash, { command: "echo bg-ok; sleep 30", run_in_background: true });
    const file = text.match(/written to: (\S+)\./)![1]!;
    await Bun.sleep(300);
    expect(await Bun.file(file).text()).toBe("bg-ok\n");
    const pid = Number(text.match(/ID: (\d+)/)![1]);
    process.kill(-pid, "SIGKILL");
  });
  test("times out and does not wait for background children", async () => {
    const started = Date.now();
    expect((await call(bash, { command: "sleep 30", timeout: 1000 })).text).toContain("timed out");
    expect((await call(bash, { command: "sleep 30 & echo started" })).text).toBe("started");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("Glob and Grep", () => {
  test("finds files newest first and skips node_modules", async () => {
    await Bun.write(join(dir, "g/old.ts"), "export const needle = 1;\n");
    await Bun.sleep(20);
    await Bun.write(join(dir, "g/new.ts"), "const NEEDLE = 2;\n");
    await Bun.write(join(dir, "g/node_modules/dep.ts"), "needle");
    expect((await call(glob, { pattern: "**/*.ts", path: join(dir, "g") })).text).toBe(`${dir}/g/new.ts\n${dir}/g/old.ts`);
  });
  test("searches contents in each output mode", async () => {
    const path = join(dir, "g");
    expect((await call(grep, { pattern: "needle", path })).text).toBe(`Found 1 file\n${dir}/g/old.ts`);
    expect((await call(grep, { pattern: "needle", path, "-i": true, output_mode: "count" })).text.split("\n").sort()).toEqual([`${dir}/g/new.ts:1`, `${dir}/g/old.ts:1`]);
    expect((await call(grep, { pattern: "NEEDLE", path, output_mode: "content" })).text).toBe(`${dir}/g/new.ts:1:const NEEDLE = 2;`);
    expect((await call(grep, { pattern: "absent", path })).text).toBe("No files found");
  });
});

describe("Notebooks", () => {
  const file = join(dir, "nb.ipynb");
  const nb = {
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [
      { id: "intro", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
      { id: "calc", cell_type: "code", metadata: {}, execution_count: 1, source: ["1 + 1"],
        outputs: [{ output_type: "execute_result", data: { "text/plain": ["2"] }, metadata: {}, execution_count: 1 }] },
    ],
  };
  test("Read shows cells with ids and outputs", async () => {
    await Bun.write(file, JSON.stringify(nb));
    const { text } = await call(read, { file_path: file });
    expect(text).toContain('<cell id="intro" type="markdown">\n# Title\n');
    expect(text).toContain('<cell id="calc" type="code">\n1 + 1\n</cell>\n<output>\n2\n</output>');
  });
  test("NotebookEdit replaces, inserts and deletes cells", async () => {
    await Bun.write(file, JSON.stringify(nb));
    await call(notebookEdit, { notebook_path: file, cell_id: "calc", new_source: "2 + 2" });
    let cells = (await Bun.file(file).json()).cells;
    expect(cells[1]).toMatchObject({ source: ["2 + 2"], outputs: [], execution_count: null });

    const inserted = await call(notebookEdit, { notebook_path: file, cell_id: "intro", new_source: "x = 1\ny = 2", cell_type: "code", edit_mode: "insert" });
    cells = (await Bun.file(file).json()).cells;
    expect(cells.map((c: { cell_type: string }) => c.cell_type)).toEqual(["markdown", "code", "code"]);
    expect(cells[1].source).toEqual(["x = 1\n", "y = 2"]);
    expect(inserted.text).toContain(cells[1].id);

    await call(notebookEdit, { notebook_path: file, cell_id: "intro", new_source: "", edit_mode: "delete" });
    expect((await Bun.file(file).json()).cells).toHaveLength(2);
    expect((await call(notebookEdit, { notebook_path: file, cell_id: "nope", new_source: "" })).error).toBe(true);
  });
});

describe("structured ToolStash outputs", () => {
  const stash: ToolStash = new Map();
  const sWs = workspace(dir);
  const sBash = makeBash(sWs, stash);
  const sEdit = makeEdit(sWs, stash);
  const sGlob = makeGlob(sWs, stash);
  const sGrep = makeGrep(sWs, stash);
  const sNb = makeNotebookEdit(sWs, stash);
  const sRead = makeRead(sWs, stash);
  const sWrite = makeWrite(sWs, stash);
  type OutputByTool = { [E in StashedResult as E["tool"]]: E["output"] };
  let seq = 0;
  const invoke = async <T extends StashedResult["tool"]>(
    tool: T,
    t: { handler: (a: any, e: any) => Promise<unknown> },
    input: object,
  ): Promise<{ res: Result; structured: OutputByTool[T] | undefined }> => {
    const id = `req-${++seq}`;
    const res = (await t.handler(input, { requestId: id })) as Result;
    const entry = stash.get(id);
    if (entry) expect(entry.tool).toBe(tool);
    return {
      res,
      structured: entry?.tool === tool ? (entry.output as OutputByTool[T]) : undefined,
    };
  };

  test("Write stashes create and update FileWriteOutput with 3-line context patch", async () => {
    const file = join(dir, "stash/write.txt");
    const created = await invoke("Write", sWrite, { file_path: file, content: "1\n2\n3\n4\n5\n6\n" });
    expect(created.structured).toEqual({
      type: "create",
      filePath: file,
      content: "1\n2\n3\n4\n5\n6\n",
      structuredPatch: [],
      originalFile: null,
    });
    const updated = await invoke("Write", sWrite, { file_path: file, content: "1\n2\n3\n4-mod\n5\n6\n" });
    expect(updated.structured).toMatchObject({
      type: "update",
      filePath: file,
      originalFile: "1\n2\n3\n4\n5\n6\n",
      content: "1\n2\n3\n4-mod\n5\n6\n",
    });
    expect(updated.structured!.structuredPatch).toHaveLength(1);
    expect(updated.structured!.structuredPatch[0]!.lines).toEqual([" 1", " 2", " 3", "-4", "+4-mod", " 5", " 6"]);
  });

  test("Edit stashes single, replace_all multi-hunk, and new-file patches", async () => {
    const file = join(dir, "stash/edit.txt");
    await Bun.write(file, "top x\n2\n3\n4\n5\n6\n7\n8\n9\nbot x\n");
    const multi = await invoke("Edit", sEdit, { file_path: file, old_string: "x", new_string: "Y", replace_all: true });
    expect(multi.structured!.replaceAll).toBe(true);
    expect(multi.structured!.userModified).toBe(false);
    expect(multi.structured!.structuredPatch).toHaveLength(2);
    expect(multi.structured!.structuredPatch[1]!.newStart).toBe(7);

    const created = join(dir, "stash/edit-new.txt");
    const c = await invoke("Edit", sEdit, { file_path: created, old_string: "", new_string: "hello\n" });
    expect(c.structured).toMatchObject({
      filePath: created,
      oldString: "",
      newString: "hello\n",
      originalFile: "",
      userModified: false,
      replaceAll: false,
    });
    expect(c.structured!.structuredPatch[0]!.lines).toEqual(["+hello"]);
  });

  test("Read stashes text slice, empty/EOF edge cases, PNG dimensions, and notebooks", async () => {
    const f = join(dir, "stash/lines.txt");
    await Bun.write(f, "a\nb\nc\nd\n");
    const page = await invoke("Read", sRead, { file_path: f, offset: 2, limit: 2 });
    expect(page.structured).toEqual({
      type: "text",
      file: { filePath: f, content: "b\nc", numLines: 2, startLine: 2, totalLines: 5 },
    });

    const empty = join(dir, "stash/empty.txt");
    await Bun.write(empty, "");
    expect((await invoke("Read", sRead, { file_path: empty })).structured).toEqual({
      type: "text",
      file: { filePath: empty, content: "", numLines: 1, startLine: 1, totalLines: 1 },
    });

    expect((await invoke("Read", sRead, { file_path: f, offset: 99 })).structured).toEqual({
      type: "text",
      file: { filePath: f, content: "", numLines: 0, startLine: 99, totalLines: 5 },
    });

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const pngPath = join(dir, "stash/dot.png");
    await Bun.write(pngPath, png);
    expect((await invoke("Read", sRead, { file_path: pngPath })).structured).toEqual({
      type: "image",
      file: {
        base64: png.toString("base64"),
        type: "image/png",
        originalSize: png.byteLength,
        dimensions: { originalWidth: 1, originalHeight: 1, displayWidth: 1, displayHeight: 1 },
      },
    });

    const nbPath = join(dir, "stash/s.ipynb");
    const sampleNb = {
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [
        { id: "intro", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
        { id: "calc", cell_type: "code", metadata: {}, execution_count: 1, source: ["1 + 1"],
          outputs: [{ output_type: "execute_result", data: { "text/plain": ["2"] }, metadata: {}, execution_count: 1 }] },
      ],
    };
    await Bun.write(nbPath, JSON.stringify(sampleNb));
    const nbRead = await invoke("Read", sRead, { file_path: nbPath });
    expect(nbRead.structured?.type).toBe("notebook");
    if (nbRead.structured?.type === "notebook") {
      expect(nbRead.structured.file.filePath).toBe(nbPath);
      expect(nbRead.structured.file.cells).toHaveLength(2);
    }
  });

  test("Bash separates stdout/stderr on success and omits BashOutput on failure", async () => {
    const okOut = await invoke("Bash", sBash, { command: "echo out-line; echo err-line >&2" });
    expect(okOut.structured).toEqual({ stdout: "out-line", stderr: "err-line", interrupted: false });

    const quiet = await invoke("Bash", sBash, { command: "true" });
    expect(quiet.res.content[0]?.text).toBe("(No output)");
    expect(quiet.structured).toEqual({ stdout: "", stderr: "", interrupted: false });

    const fail = await invoke("Bash", sBash, { command: "echo boom; exit 4" });
    expect(fail.res.isError).toBe(true);
    expect(fail.res.content[0]?.text).toBe("Exit code 4\nboom");
    expect(fail.structured).toBeUndefined();

    const to = await invoke("Bash", sBash, { command: "sleep 10", timeout: 1000 });
    expect(to.res.isError).toBe(true);
    expect(to.structured).toBeUndefined();
  });

  test("Glob, Grep, and NotebookEdit stash structured outputs", async () => {
    const searchDir = join(dir, "stash-search");
    await Bun.write(join(searchDir, "one.ts"), "const alpha = 1;\n");
    const g = await invoke("Glob", sGlob, { pattern: "**/*.ts", path: searchDir });
    expect(g.structured).toMatchObject({
      numFiles: 1,
      filenames: [join(searchDir, "one.ts")],
      truncated: false,
    });
    expect(typeof g.structured!.durationMs).toBe("number");

    const grFiles = await invoke("Grep", sGrep, { pattern: "alpha", path: searchDir });
    expect(grFiles.structured).toEqual({
      mode: "files_with_matches",
      numFiles: 1,
      filenames: [join(searchDir, "one.ts")],
    });
    const grContent = await invoke("Grep", sGrep, { pattern: "alpha", path: searchDir, output_mode: "content" });
    expect(grContent.structured).toEqual({
      mode: "content",
      numFiles: 0,
      filenames: [],
      content: `${join(searchDir, "one.ts")}:1:const alpha = 1;`,
      numLines: 1,
    });

    const nbPath = join(dir, "stash/edit.ipynb");
    await Bun.write(nbPath, JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [
        { id: "intro", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
        { id: "calc", cell_type: "code", metadata: {}, execution_count: 1, source: ["1 + 1"],
          outputs: [{ output_type: "execute_result", data: { "text/plain": ["2"] }, metadata: {}, execution_count: 1 }] },
      ],
    }));
    const rep = await invoke("NotebookEdit", sNb, { notebook_path: nbPath, cell_id: "calc", new_source: "3 + 3" });
    expect(rep.structured).toMatchObject({
      new_source: "3 + 3",
      old_source: "1 + 1",
      old_cell_type: "code",
      cell_id: "calc",
      cell_type: "code",
      language: "python",
      edit_mode: "replace",
      notebook_path: nbPath,
    });
    const ins = await invoke("NotebookEdit", sNb, { notebook_path: nbPath, cell_id: "intro", new_source: "z = 9", cell_type: "code", edit_mode: "insert" });
    expect(ins.structured!.old_source).toBeUndefined();
    expect(ins.structured!.old_cell_type).toBeUndefined();
    expect(ins.structured!.edit_mode).toBe("insert");
    expect(typeof ins.structured!.cell_id).toBe("string");

    const del = await invoke("NotebookEdit", sNb, { notebook_path: nbPath, cell_id: "intro", new_source: "", edit_mode: "delete" });
    expect(del.structured).toMatchObject({
      old_source: "# Title\n",
      old_cell_type: "markdown",
      cell_id: "intro",
      cell_type: "markdown",
      edit_mode: "delete",
    });
  });
});

describe("TaskOutputBuffer and ShellTaskBridge", () => {
  test("tracks incremental output, multi-byte UTF-8 splits, and 8 KiB rolling tail truncation", () => {
    const buf = new TaskOutputBuffer();
    expect(buf.snapshot()).toEqual({ output: "", total_bytes: 0, truncated: false });

    const euro = Buffer.from("€", "utf8"); // 3 bytes: E2 82 AC
    buf.append(Buffer.from("hi-"));
    buf.append(euro.subarray(0, 2));
    const mid = buf.snapshot();
    expect(mid.total_bytes).toBe(5);
    expect(mid.truncated).toBe(false);
    expect(mid.output.endsWith("\uFFFD")).toBe(true);

    buf.append(euro.subarray(2));
    expect(buf.snapshot()).toEqual({ output: "hi-€", total_bytes: 6, truncated: false });

    const over = TASK_OUTPUT_TAIL_BYTES + 128;
    const filler = Buffer.alloc(over, 0x61); // 'a'
    filler.write("END!", over - 4);
    buf.append(filler);
    const snap = buf.snapshot();
    expect(snap.truncated).toBe(true);
    expect(snap.total_bytes).toBe(6 + over);
    expect(Buffer.byteLength(snap.output, "utf8")).toBe(TASK_OUTPUT_TAIL_BYTES);
    expect(snap.output.endsWith("END!")).toBe(true);

    buf.append(Buffer.from("tail-line\n"));
    const smallWrap = buf.snapshot();
    expect(smallWrap.truncated).toBe(true);
    expect(smallWrap.total_bytes).toBe(6 + over + 10);
    expect(Buffer.byteLength(smallWrap.output, "utf8")).toBe(TASK_OUTPUT_TAIL_BYTES);
    expect(smallWrap.output.endsWith("END!tail-line\n")).toBe(true);
  });

  test("streams live stdout/stderr snapshots before command exit and settles cleanly across outcomes", async () => {
    const stash: ToolStash = new Map();
    const bridge = createShellTaskBridge();
    const events: {
      kind: "start" | "finish";
      reqId: string;
      description?: string;
      status?: ShellTaskStatus;
      durationMs?: number;
      readOutput?: () => TaskOutputSnapshot;
      at: number;
    }[] = [];
    bridge.bind({
      onStart: (reqId, description, readOutput) => events.push({ kind: "start", reqId, description, readOutput, at: Date.now() }),
      onFinish: (reqId, status, durationMs) => events.push({ kind: "finish", reqId, status, durationMs, at: Date.now() }),
    });

    const liveBash = makeBash(workspace(dir), stash, bridge);
    const runBash = (input: object, extra: object) =>
      (liveBash as unknown as { handler: (a: any, e: any) => Promise<Result> }).handler(input, extra);

    // 1. Segmented foreground command: poll mid-flight before second chunk arrives
    const runPromise = runBash(
      { command: "printf 'first\\n'; sleep 0.35; printf 'second\\n'", description: "Segmented" },
      { requestId: "req-seg" },
    );

    let midSnap: TaskOutputSnapshot | undefined;
    for (let i = 0; i < 20; i++) {
      const startEvt = events.find((e) => e.kind === "start" && e.reqId === "req-seg");
      if (startEvt?.readOutput) {
        const snap = startEvt.readOutput();
        if (snap.output.includes("first")) {
          midSnap = snap;
          break;
        }
      }
      await Bun.sleep(25);
    }
    expect(midSnap).toBeDefined();
    expect(midSnap!.output).toBe("first\n");
    expect(events.some((e) => e.kind === "finish" && e.reqId === "req-seg")).toBe(false);

    const res = await runPromise;
    expect(res.isError).toBeUndefined();
    expect(res.content[0]?.text).toBe("first\nsecond");
    expect(stash.get("req-seg")).toEqual({
      tool: "Bash",
      output: { stdout: "first\nsecond", stderr: "", interrupted: false },
    });
    const fin = events.find((e) => e.kind === "finish" && e.reqId === "req-seg");
    expect(fin?.status).toBe("completed");
    expect(typeof fin?.durationMs).toBe("number");

    // 2. Failing foreground command reports status "failed" and preserves stderr separation
    const failRes = await runBash(
      { command: "echo out-msg; echo err-msg >&2; exit 2" },
      { requestId: "req-fail" },
    );
    expect(failRes.isError).toBe(true);
    expect(failRes.content[0]?.text).toBe("Exit code 2\nout-msg\nerr-msg");
    expect(events.find((e) => e.kind === "finish" && e.reqId === "req-fail")?.status).toBe("failed");

    // 3. Aborted foreground command reports status "stopped"
    const ac = new AbortController();
    const abortPromise = runBash(
      { command: "echo start-abort; sleep 10" },
      { requestId: "req-abort", signal: ac.signal },
    );
    await Bun.sleep(100);
    ac.abort();
    await abortPromise;
    expect(events.find((e) => e.kind === "finish" && e.reqId === "req-abort")?.status).toBe("stopped");

    // 4. Timed out command reports status "failed"
    const toRes = await runBash(
      { command: "sleep 10", timeout: 1000 },
      { requestId: "req-timeout" },
    );
    expect(toRes.isError).toBe(true);
    expect(events.find((e) => e.kind === "finish" && e.reqId === "req-timeout")?.status).toBe("failed");

    // 5. run_in_background does not register a foreground shell task
    const bgCountBefore = events.length;
    const bgRes = await runBash(
      { command: "echo bg; sleep 5", run_in_background: true },
      { requestId: "req-bg" },
    );
    const bgPid = Number(bgRes.content[0]?.text?.match(/ID: (\d+)/)?.[1]);
    if (bgPid > 0) try { process.kill(-bgPid, "SIGKILL"); } catch {}
    expect(events.length).toBe(bgCountBefore);

    // 6. Output exceeding MAX_OUTPUT still preserves MAX_OUTPUT cap while TaskOutputBuffer keeps tailing
    const overRes = await runBash(
      { command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("x".repeat(35000))'` },
      { requestId: "req-max" },
    );
    expect(overRes.content[0]?.text).toContain("... [output truncated]");
    const maxEntry = stash.get("req-max");
    expect(maxEntry?.tool).toBe("Bash");
    if (maxEntry?.tool === "Bash") {
      expect(maxEntry.output.stdout.endsWith("... [output truncated]")).toBe(true);
    }
    const maxStart = events.find((e) => e.kind === "start" && e.reqId === "req-max");
    expect(maxStart?.readOutput?.().total_bytes).toBe(35_000);
  });
});
