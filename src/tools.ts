import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { structuredPatch } from "diff";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { home, WINDOWS } from "./platform";

export type Workspace = { root: string; cwd: string };
export type ToolStash = Map<string, unknown>;
export const workspace = (root: string): Workspace => ({ root, cwd: root });
export const abs = (ws: Workspace, p: string) =>
  p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? resolve(home, p.slice(2)) : isAbsolute(p) ? p : resolve(ws.root, p);
const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const err = (text: string) => ({ ...ok(text), isError: true });
const saved = (path: string, existed: boolean) => ok(existed ? `The file ${path} has been updated successfully.` : `File created successfully at: ${path}`);
const RO = { annotations: { readOnlyHint: true } };
const MAX_DIFF_BYTES = 1024 * 1024;
const record = (stash: ToolStash | undefined, extra: unknown, value: unknown) => {
  const id = (extra as { requestId?: string | number } | undefined)?.requestId;
  if (stash && id !== undefined && id !== null) stash.set(String(id), value);
};
const patchHunks = (oldText: string, newText: string) =>
  structuredPatch("", "", oldText, newText, "", "", { context: 3 }).hunks;
export { ok, err };

const IMAGES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const GLOB_LIMIT = 100, MAX_OUTPUT = 30_000, TMP = tmpdir();
const SKIP = /(^|[\\/])(\.git|node_modules)[\\/]/, ANSI = /\x1b\[[0-9;]*m/g;
const rg = Bun.which("rg"), grepBin = Bun.which("grep"), pwsh = Bun.which("pwsh");
let calls = 0, scripts = 0;
const groups = new Set<number>();

type Cell = { id?: string; cell_type: "code" | "markdown" | "raw"; source: string | string[]; metadata?: object; outputs?: Output[]; execution_count?: number | null };
type Output = { output_type: "stream" | "execute_result" | "display_data" | "error"; text?: string | string[]; data?: Record<string, string | string[]>; ename?: string; evalue?: string; traceback?: string[] };
type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const textOf = (s?: string | string[]) => (Array.isArray(s) ? s.join("") : s ?? "");
const cellId = (cell: Cell, index: number) => cell.id ?? `cell-${index}`;

function renderNotebook(text: string): Block[] {
  const blocks: Block[] = [];
  let buffer = "";
  JSON.parse(text).cells.forEach((cell: Cell, i: number) => {
    buffer += `<cell id="${cellId(cell, i)}" type="${cell.cell_type}">\n${textOf(cell.source)}\n</cell>\n`;
    for (const out of cell.outputs ?? []) {
      if (out.output_type === "stream") buffer += `<output>\n${textOf(out.text)}</output>\n`;
      if (out.output_type === "error") buffer += `<output>\n${out.ename}: ${out.evalue}\n${(out.traceback ?? []).join("\n").replace(ANSI, "")}\n</output>\n`;
      const image = out.data && Object.keys(out.data).find((k) => k.startsWith("image/") && k !== "image/svg+xml");
      if (image) {
        blocks.push({ type: "text", text: buffer }, { type: "image", data: textOf(out.data![image]).replace(/\s/g, ""), mimeType: image });
        buffer = "";
      } else if (out.data?.["text/plain"]) buffer += `<output>\n${textOf(out.data["text/plain"])}\n</output>\n`;
    }
  });
  if (buffer) blocks.push({ type: "text", text: buffer });
  return blocks;
}

type NbOut = { output_type: string; text?: string; image?: { image_data: string; media_type: string } };
function notebookStructuredCells(nb: { cells: Cell[]; metadata?: { language_info?: { name?: string } } }) {
  const language = nb.metadata?.language_info?.name ?? "python";
  return nb.cells.map((cell, i) => {
    const outs = (cell.outputs ?? []).flatMap<NbOut>((out) => {
      if (out.output_type === "stream") return [{ output_type: "stream", text: textOf(out.text) }];
      if (out.output_type === "error") {
        return [{ output_type: "error", text: `${out.ename}: ${out.evalue}\n${(out.traceback ?? []).join("\n").replace(ANSI, "")}` }];
      }
      const image = out.data && Object.keys(out.data).find((k) => k.startsWith("image/") && k !== "image/svg+xml");
      if (image) return [{ output_type: out.output_type, image: { image_data: textOf(out.data![image]).replace(/\s/g, ""), media_type: image } }];
      if (out.data?.["text/plain"]) return [{ output_type: out.output_type, text: textOf(out.data["text/plain"]) }];
      return [];
    });
    return {
      cellType: cell.cell_type,
      source: textOf(cell.source),
      ...(cell.cell_type === "code" && cell.execution_count != null ? { execution_count: cell.execution_count } : {}),
      cell_id: cellId(cell, i),
      ...(cell.cell_type === "code" ? { language } : {}),
      ...(outs.length ? { outputs: outs } : {}),
    };
  });
}

async function readUtf8Within(file: ReturnType<typeof Bun.file>, maxBytes: number): Promise<string | null> {
  const info = await file.stat().catch(() => null);
  if (!info || !info.isFile() || info.size > maxBytes) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.subarray(0, 8000).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function imageDimensions(ext: string, bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let w = 0, h = 0;
  if (ext === "png" && bytes.length >= 24 && dv.getUint32(0) === 0x89504e47) {
    w = dv.getUint32(16);
    h = dv.getUint32(20);
  } else if (ext === "gif" && bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    w = dv.getUint16(6, true);
    h = dv.getUint16(8, true);
  }
  return w > 0 && h > 0 ? { originalWidth: w, originalHeight: h, displayWidth: w, displayHeight: h } : undefined;
}

function readSlice(text: string, offset?: number, limit?: number) {
  if (!text) return "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>";
  const start = Math.max(1, offset ?? 1), max = limit ?? 2000, out: string[] = [];
  let pos = 0, lineNo = 1;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos), end = nl < 0 ? text.length : nl;
    if (lineNo >= start && out.length < max) {
      const line = text.slice(pos, end);
      out.push(`${String(lineNo).padStart(6)}\t${line.length > 2000 ? `${line.slice(0, 2000)}…` : line}`);
    }
    lineNo++;
    pos = nl < 0 ? text.length : nl + 1;
    if (out.length >= max && lineNo > start) break;
  }
  return start >= lineNo
    ? `<system-reminder>Warning: the file exists but is shorter than the provided offset (${start}). The file has ${lineNo - 1} lines.</system-reminder>`
    : out.join("\n");
}

export const read = (ws: Workspace, stash?: ToolStash) => tool(
  "Read",
  "Reads a local file (up to 2000 lines, cat -n output, lines >2000 chars truncated), image (PNG/JPG/GIF/WEBP), or .ipynb notebook.",
  {
    file_path: z.string().describe("Absolute path to the file to read"),
    offset: z.number().int().optional().describe("1-based starting line number"),
    limit: z.number().int().optional().describe("Number of lines to read"),
  },
  async ({ file_path, offset, limit }, extra) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    const info = await file.stat().catch(() => null);
    if (!info) return err(`File does not exist: ${path}`);
    if (info.isDirectory()) return err(`EISDIR: illegal operation on a directory, read '${path}'`);
    const ext = path.match(/\.([^./]+)$/)?.[1]?.toLowerCase() ?? "";
    if (IMAGES[ext]) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const base64 = Buffer.from(bytes).toString("base64");
      const dimensions = imageDimensions(ext, bytes);
      record(stash, extra, {
        type: "image",
        file: { base64, type: IMAGES[ext], originalSize: bytes.byteLength, ...(dimensions ? { dimensions } : {}) },
      });
      return { content: [{ type: "image" as const, data: base64, mimeType: IMAGES[ext] }] };
    }
    if (ext === "ipynb") {
      const rawText = await file.text();
      try {
        const blocks = renderNotebook(rawText);
        record(stash, extra, { type: "notebook", file: { filePath: path, cells: notebookStructuredCells(JSON.parse(rawText)) } });
        return { content: blocks };
      } catch {}
    }
    const rawText = await file.text(), mcpText = readSlice(rawText, offset, limit);
    const allLines = rawText.split(/\r?\n/), totalLines = allLines.length, startLine = Math.max(1, offset ?? 1), max = limit ?? 2000;
    if (!rawText) {
      record(stash, extra, { type: "text", file: { filePath: path, content: "", numLines: 1, startLine: 1, totalLines: 1 } });
    } else if (mcpText.startsWith("<system-reminder>") || startLine > totalLines) {
      record(stash, extra, { type: "text", file: { filePath: path, content: "", numLines: 0, startLine, totalLines } });
    } else {
      const slice = max <= 0 ? [] : allLines.slice(startLine - 1, startLine - 1 + max).map((l) => (l.length > 2000 ? `${l.slice(0, 2000)}…` : l));
      record(stash, extra, { type: "text", file: { filePath: path, content: slice.join("\n"), numLines: slice.length, startLine, totalLines } });
    }
    return ok(mcpText);
  },
  RO,
);

export const write = (ws: Workspace, stash?: ToolStash) => tool(
  "Write",
  "Writes a local file (creating parent directories and overwriting existing files). Prefer Edit for existing files.",
  { file_path: z.string().describe("Absolute path to write"), content: z.string().describe("File content") },
  async ({ file_path, content }, extra) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    const existed = Boolean(await file.stat().catch(() => null));
    const originalFile = existed ? await readUtf8Within(file, MAX_DIFF_BYTES) : null;
    await Bun.write(path, content);
    record(stash, extra, {
      type: existed ? "update" : "create",
      filePath: path,
      content,
      structuredPatch: existed && originalFile !== null ? patchHunks(originalFile, content) : [],
      originalFile,
    });
    return saved(path, existed);
  },
);

export const edit = (ws: Workspace, stash?: ToolStash) => tool(
  "Edit",
  "Exact string replacement in a local file (no Read line prefixes). Requires unique old_string unless replace_all is true; empty old_string creates a file.",
  {
    file_path: z.string().describe("Absolute path to modify"),
    old_string: z.string().describe("Text to replace"),
    new_string: z.string().describe("Replacement text"),
    replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
  },
  async ({ file_path, old_string, new_string, replace_all }, extra) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    if (old_string === new_string) return err("No changes to make: old_string and new_string are exactly the same.");
    if (!(await file.exists())) {
      if (old_string !== "") return err(`File does not exist: ${path}`);
      await Bun.write(path, new_string);
      record(stash, extra, {
        filePath: path,
        oldString: old_string,
        newString: new_string,
        originalFile: "",
        structuredPatch: patchHunks("", new_string),
        userModified: false,
        replaceAll: Boolean(replace_all),
      });
      return saved(path, false);
    }
    if (old_string === "") return err("Cannot create new file - file already exists.");
    const originalFile = await file.text(), parts = originalFile.split(old_string), matches = parts.length - 1;
    if (matches === 0) return err(`String to replace not found in file.\nString: ${old_string}`);
    if (matches > 1 && !replace_all) {
      return err(`Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${old_string}`);
    }
    const updated = replace_all ? parts.join(new_string) : `${parts[0]}${new_string}${parts[1]}`;
    await Bun.write(path, updated);
    record(stash, extra, {
      filePath: path,
      oldString: old_string,
      newString: new_string,
      originalFile,
      structuredPatch: patchHunks(originalFile, updated),
      userModified: false,
      replaceAll: Boolean(replace_all),
    });
    return saved(path, true);
  },
);

export const glob = (ws: Workspace, stash?: ToolStash) => tool(
  "Glob",
  `Matches local files by glob pattern (newest first, max ${GLOB_LIMIT}, skipping .git and node_modules unless named).`,
  { pattern: z.string().describe("Glob pattern"), path: z.string().optional().describe("Search directory (default cwd)") },
  async ({ pattern, path }, extra) => {
    const t0 = Date.now(), cwd = abs(ws, path ?? "."), skip = !/\.git|node_modules/.test(pattern), files: string[] = [];
    for await (const file of new Bun.Glob(pattern).scan({ cwd, dot: true, onlyFiles: true })) {
      if (!skip || !SKIP.test(file)) files.push(join(cwd, file));
    }
    if (!files.length) {
      record(stash, extra, { durationMs: Date.now() - t0, numFiles: 0, filenames: [], truncated: false });
      return ok("No files found");
    }
    const filenames = files.map((f) => [f, Bun.file(f).lastModified] as const).sort((a, b) => b[1] - a[1])
      .slice(0, GLOB_LIMIT).map(([f]) => f);
    const truncated = files.length > GLOB_LIMIT;
    record(stash, extra, { durationMs: Date.now() - t0, numFiles: filenames.length, filenames, truncated });
    const shown = filenames.join("\n");
    return ok(truncated ? `${shown}\n(Results are truncated. Consider using a more specific path or pattern.)` : shown);
  },
  RO,
);

export const grep = (ws: Workspace, stash?: ToolStash) => tool(
  "Grep",
  "Searches local file contents using ripgrep (or grep fallback). Prefer over running rg/grep via Bash.",
  {
    pattern: z.string().describe("Regex pattern"),
    path: z.string().optional().describe("Target file or directory (default cwd)"),
    glob: z.string().optional().describe("Filter glob"),
    type: z.string().optional().describe("rg --type filter"),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional().describe('Output mode (default "files_with_matches")'),
    "-i": z.boolean().optional().describe("Case insensitive"),
    "-n": z.boolean().optional().describe('Show line numbers in "content" mode'),
    "-A": z.number().optional().describe("Context lines after"),
    "-B": z.number().optional().describe("Context lines before"),
    "-C": z.number().optional().describe("Context lines around"),
    multiline: z.boolean().optional().describe("Multiline mode"),
    head_limit: z.number().optional().describe("Max lines/entries"),
  },
  async (i, extra) => {
    if (!rg && !grepBin) return err("Grep needs ripgrep (rg) or grep on PATH, and this machine has neither. Ask the user to install ripgrep.");
    const mode = i.output_mode ?? "files_with_matches", target = abs(ws, i.path ?? ".");
    const ctx = (["-A", "-B", "-C"] as const).flatMap((f) => (i[f] !== undefined && mode === "content" ? [f, String(i[f])] : []));
    const flags = [...(i["-i"] ? ["-i"] : []), ...(mode === "files_with_matches" ? ["-l"] : mode === "count" ? ["-c"] : i["-n"] === false ? [] : ["-n"]), ...ctx];
    const base = rg
      ? [rg, "--hidden", "--glob", "!.git", "--glob", "!node_modules", "--max-columns", "500", ...flags, ...(i.multiline ? ["-U", "--multiline-dotall"] : []), ...(i.glob ? ["--glob", i.glob] : []), ...(i.type ? ["--type", i.type] : [])]
      : [grepBin!, "-r", "-E", "-I", "--exclude-dir=.git", "--exclude-dir=node_modules", ...flags, ...(i.glob ? [`--include=${i.glob}`] : [])];
    const proc = Bun.spawn([...base, "-e", i.pattern, "--", target], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code > 1) return err(error.trim() || `search failed with exit code ${code}`);
    let lines = out.split("\n").filter(Boolean);
    if (mode === "count") lines = lines.filter((l) => !l.endsWith(":0"));
    if (i.head_limit) lines = lines.slice(0, i.head_limit);
    const filenames = mode === "files_with_matches"
      ? lines
      : mode === "count"
        ? lines.map((l) => { const idx = l.lastIndexOf(":"); return idx > 0 ? l.slice(0, idx) : l; })
        : [];
    const content = lines.join("\n");
    record(stash, extra, {
      mode,
      numFiles: mode === "content" ? 0 : filenames.length,
      filenames,
      ...(mode === "content" ? { content, numLines: lines.length } : {}),
    });
    if (!lines.length) return ok(mode === "files_with_matches" ? "No files found" : "No matches found");
    return ok(mode === "files_with_matches" ? `Found ${lines.length} file${lines.length === 1 ? "" : "s"}\n${content}` : content);
  },
  RO,
);

export const notebookEdit = (ws: Workspace, stash?: ToolStash) => tool(
  "NotebookEdit",
  "Replaces, inserts (after cell_id or at start), or deletes a cell in a local .ipynb Jupyter notebook.",
  {
    notebook_path: z.string().describe("The absolute path to the Jupyter notebook file to edit"),
    cell_id: z.string().optional().describe("ID of the cell to edit or insert after"),
    new_source: z.string().describe("The new source for the cell"),
    cell_type: z.enum(["code", "markdown"]).optional().describe("Cell type (required for edit_mode=insert)"),
    edit_mode: z.enum(["replace", "insert", "delete"]).optional().describe("replace (default), insert, or delete"),
  },
  async ({ notebook_path, cell_id, new_source, cell_type, edit_mode = "replace" }, extra) => {
    const path = abs(ws, notebook_path);
    if (!path.endsWith(".ipynb")) return err("File must be a Jupyter notebook (.ipynb file). For editing other file types, use the Edit tool.");
    const file = Bun.file(path);
    if (!(await file.exists())) return err(`Notebook file does not exist: ${path}`);
    const original_file = await file.text();
    let nb: { cells: Cell[]; nbformat?: number; nbformat_minor?: number; metadata?: { language_info?: { name?: string } } } | null = null;
    try { nb = JSON.parse(original_file); } catch {}
    if (!nb) return err("Notebook is not valid JSON.");

    let index = cell_id !== undefined ? nb.cells.findIndex((c, i) => cellId(c, i) === cell_id) : -1;
    if (cell_id !== undefined && index === -1) return err(`Cell with ID "${cell_id}" not found in notebook.`);
    if (cell_id === undefined && edit_mode !== "insert") return err(`cell_id is required for edit_mode "${edit_mode}".`);

    const language = nb.metadata?.language_info?.name ?? "python";
    const src = new_source.split(/(?<=\n)/);
    let oldSource: string | undefined;
    let resolvedType: "code" | "markdown";
    let resolvedId: string | undefined;
    if (edit_mode === "delete") {
      const cell = nb.cells[index]!;
      oldSource = textOf(cell.source);
      resolvedType = cell.cell_type === "markdown" ? "markdown" : "code";
      resolvedId = cell_id;
      nb.cells.splice(index, 1);
    } else if (edit_mode === "insert") {
      if (!cell_type) return err('cell_type is required when using edit_mode "insert".');
      const withIds = (nb.nbformat ?? 4) > 4 || ((nb.nbformat ?? 4) === 4 && (nb.nbformat_minor ?? 0) >= 5);
      nb.cells.splice(++index, 0, {
        ...(withIds ? { id: crypto.randomUUID().slice(0, 8) } : {}),
        cell_type, metadata: {}, source: src, ...(cell_type === "code" ? { execution_count: null, outputs: [] } : {}),
      });
      resolvedType = cell_type;
      resolvedId = cellId(nb.cells[index]!, index);
    } else {
      const cell = nb.cells[index]!;
      oldSource = textOf(cell.source);
      if (cell_type) cell.cell_type = cell_type;
      const isCode = cell.cell_type === "code";
      cell.source = src;
      cell.execution_count = isCode ? null : undefined;
      cell.outputs = isCode ? [] : undefined;
      resolvedType = isCode ? "code" : "markdown";
      resolvedId = cellId(cell, index);
    }
    const updated_file = `${JSON.stringify(nb, null, 1)}\n`;
    await Bun.write(path, updated_file);
    record(stash, extra, {
      new_source,
      ...(oldSource !== undefined ? { old_source: oldSource } : {}),
      cell_id: resolvedId,
      cell_type: resolvedType,
      language,
      edit_mode,
      notebook_path: path,
      original_file,
      updated_file,
    });
    return ok(`${{ replace: "Updated", insert: "Inserted", delete: "Deleted" }[edit_mode]} cell ${resolvedId} in ${path}`);
  },
);

const killGroup = (pid: number) => {
  if (WINDOWS) Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  else try { process.kill(-pid, "SIGKILL"); } catch {}
};
export const killAll = () => groups.forEach((pid) => killGroup(pid));
const spawnShell = (argv: string[], ws: Workspace, pwdFile: string, dest: "pipe" | number) =>
  Bun.spawn(argv, { cwd: ws.cwd, detached: !WINDOWS, windowsHide: true, stdin: "ignore", stdout: dest, stderr: dest, env: { ...Bun.env, __CC_REMOTE_PWD: pwdFile } });

const psScript = (command: string) => `\uFEFFRemove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding } catch {}
$global:LASTEXITCODE = 0
try {
${command}
} finally {
  if ($env:__CC_REMOTE_PWD -and (Get-Location).Provider.Name -eq 'FileSystem') { [IO.File]::WriteAllText($env:__CC_REMOTE_PWD, (Get-Location).ProviderPath) }
}
exit $LASTEXITCODE
`;

function shellTool(spec: { name: string; description: string; argv: (c: string) => string[]; cleanup?: (a: string[]) => void; stopHint: (p: number) => string }) {
  const finish = (pid: number, argv: string[]) => { groups.delete(pid); spec.cleanup?.(argv); };
  return (ws: Workspace, stash?: ToolStash) => tool(
    spec.name,
    spec.description,
    {
      command: z.string().describe("The command to execute"),
      timeout: z.number().optional().describe("Optional timeout in milliseconds (max 600000)"),
      description: z.string().optional().describe("Clear, concise description of what this command does in 5-10 words"),
      run_in_background: z.boolean().optional().describe("Set to true to run in background and read the returned output file"),
    },
    async ({ command, timeout, run_in_background }, extra) => {
      const argv = spec.argv(command);
      if (run_in_background) {
        const output = join(TMP, `cc-remote-bg-${process.pid}-${Date.now()}.log`), fd = openSync(output, "a");
        const proc = spawnShell(argv, ws, "", fd);
        closeSync(fd);
        proc.unref();
        groups.add(proc.pid);
        proc.exited.then(() => finish(proc.pid, argv));
        return ok(`Command running in background with ID: ${proc.pid}. Output is being written to: ${output}. Read that file to check its output. Stop it with ${spec.name}: ${spec.stopHint(proc.pid)}. It stops when this session ends.`);
      }
      const limit = Math.min(Math.max(timeout ?? 120_000, 1_000), 600_000);
      const pwdFile = join(TMP, `cc-remote-pwd-${process.pid}-${++calls}`), proc = spawnShell(argv, ws, pwdFile, "pipe");
      groups.add(proc.pid);
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; killGroup(proc.pid); }, limit);
      (extra as { signal?: AbortSignal })?.signal?.addEventListener("abort", () => killGroup(proc.pid));

      const streams = ["", ""];
      const readers = [proc.stdout, proc.stderr].map((s) => (s as ReadableStream<Uint8Array>).getReader());
      const reading = Promise.all(readers.map(async (reader, idx) => {
        const decoder = new TextDecoder();
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          if (streams[idx]!.length > MAX_OUTPUT) continue;
          const need = (MAX_OUTPUT + 1 - streams[idx]!.length) * 4;
          streams[idx] += decoder.decode(r.value.length > need ? r.value.subarray(0, need) : r.value, { stream: true });
        }
      }));
      const code = await proc.exited;
      clearTimeout(timer);
      finish(proc.pid, argv);
      await Promise.race([reading, Bun.sleep(200)]);
      await Promise.all(readers.map((r) => r.cancel()));
      const pwd = Bun.file(pwdFile), newCwd = (await pwd.text().catch(() => "")).trim();
      if (newCwd) ws.cwd = newCwd;
      await pwd.delete().catch(() => {});

      const clip = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n\n... [output truncated]` : s.trimEnd());
      const stdout = clip(streams[0]!), stderr = clip(streams[1]!);
      const combined = [stdout, stderr].filter(Boolean).join("\n");
      if (timedOut) return err([combined, `Command timed out after ${limit}ms`].filter(Boolean).join("\n"));
      if (code !== 0) return err([`Exit code ${code}`, combined].filter(Boolean).join("\n"));
      record(stash, extra, { stdout, stderr, interrupted: false });
      return ok(combined || "(No output)");
    },
  );
}

const common = `Persists cwd across calls (env does not); max output ${MAX_OUTPUT} chars; default timeout 120000ms (max 600000ms); no stdin; supports run_in_background. Prefer Read/Edit/Write/Glob/Grep for file work.`;
export const bash = shellTool({
  name: "Bash",
  description: `Executes a bash command locally and returns combined stdout/stderr. ${common}`,
  argv: (command) => ["bash", "-c", `trap '[ -n "$__CC_REMOTE_PWD" ] && pwd -P >| "$__CC_REMOTE_PWD"' EXIT\n${command}`],
  stopHint: (pid) => `kill -- -${pid}`,
});
export const powershell = shellTool({
  name: "PowerShell",
  description: `Executes a local PowerShell command (${pwsh ? "PowerShell 7, supports &&" : "Windows PowerShell 5.1, use `; if ($?) { ... }`"}) and returns combined output. ${common}`,
  argv: (command) => {
    const file = join(TMP, `cc-remote-ps-${process.pid}-${++scripts}.ps1`);
    writeFileSync(file, psScript(command));
    return [pwsh ?? "powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file];
  },
  cleanup: (argv) => { try { rmSync(argv.at(-1)!, { force: true }); } catch {} },
  stopHint: (pid) => `taskkill /PID ${pid} /T /F`,
});

/** Local file and shell tools exposed to the remote claude over the SDK's MCP control channel. */
export function localTools(root: string, stash?: ToolStash) {
  const ws = workspace(root);
  return createSdkMcpServer({
    name: "cc", version: "1.0.0", alwaysLoad: true, timeout: 660_000,
    tools: [read, write, edit, WINDOWS ? powershell : bash, glob, grep, notebookEdit].map((t) => t(ws, stash)),
  });
}
