import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type {
  BashOutput,
  FileEditOutput,
  FileReadOutput,
  FileWriteOutput,
  GlobOutput,
  GrepOutput,
  NotebookEditOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import type { CallToolResult, RequestId, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { structuredPatch } from "diff";
import { imageSize } from "image-size";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { home, WINDOWS } from "./platform";

export type Workspace = { root: string; cwd: string };
export type ImageMimeType = Extract<FileReadOutput, { type: "image" }>["file"]["type"];

/** Normalized output item stored inside notebook cell metadata for ACP replay. */
export type NotebookCellResultOutput = {
  output_type: "stream" | "execute_result" | "display_data" | "error";
  text?: string;
  image?: { image_data: string; media_type: string };
};

/** Normalized cell shape matching Claude CLI's notebook `FileReadOutput` entries. */
export type NotebookCellResult = {
  cell_id: string;
  cellType: "code" | "markdown" | "raw";
  source: string;
  language?: string;
  execution_count?: number;
  outputs?: NotebookCellResultOutput[];
};

/** Typed `FileReadOutput` variants emitted by local `Read`. */
export type LocalReadOutput =
  | Extract<FileReadOutput, { type: "text" | "image" }>
  | { type: "notebook"; file: { filePath: string; cells: NotebookCellResult[] } };

/**
 * Discriminated union of native CLI structured outputs produced by local MCP tools.
 * Stored by MCP JSON-RPC `requestId` in {@link ToolStash} so `proxy.ts` attaches exact
 * native `PostToolUse.tool_response` and `tool_use_result` payloads per tool.
 */
export type StashedResult =
  | { tool: "Read"; output: LocalReadOutput }
  | { tool: "Write"; output: FileWriteOutput }
  | { tool: "Edit"; output: FileEditOutput }
  | { tool: "Bash"; output: BashOutput }
  | { tool: "Glob"; output: GlobOutput }
  | { tool: "Grep"; output: GrepOutput }
  | { tool: "NotebookEdit"; output: NotebookEditOutput };

/** Per-session map from MCP `tools/call` JSON-RPC `requestId` to its native structured output. */
export type ToolStash = Map<string, StashedResult>;

/** Maximum trailing output bytes returned per `get_task_output` snapshot (matching Claude CLI's 8 KiB tail). */
export const TASK_OUTPUT_TAIL_BYTES = 8 * 1024;
/** Live output snapshot matching `SDKControlGetTaskOutputResponse`. */
export type TaskOutputSnapshot = { output: string; total_bytes: number; truncated: boolean };
/** Terminal status reported when a foreground shell command finishes. */
export type ShellTaskStatus = "completed" | "failed" | "stopped";
/** Proxy-side observer notified when a foreground local shell tool call starts and finishes. */
export type ShellTaskObserver = {
  onStart: (reqId: string, description: string, readOutput: () => TaskOutputSnapshot) => void;
  onFinish: (reqId: string, status: ShellTaskStatus, durationMs: number) => void;
};
/** Per-session bridge connecting local `shellTool` runs with `proxy.ts` SDK task frames. */
export type ShellTaskBridge = {
  bind: (observer?: ShellTaskObserver) => void;
  start: (reqId: string, description: string, readOutput: () => TaskOutputSnapshot) => void;
  finish: (reqId: string, status: ShellTaskStatus, durationMs: number) => void;
};

/** Creates a {@link ShellTaskBridge} for a remote session. */
export function createShellTaskBridge(): ShellTaskBridge {
  let observer: ShellTaskObserver | undefined;
  return {
    bind: (next) => { observer = next; },
    start: (reqId, description, readOutput) => { observer?.onStart(reqId, description, readOutput); },
    finish: (reqId, status, durationMs) => { observer?.onFinish(reqId, status, durationMs); },
  };
}

/** Rolling tail buffer matching Claude CLI's 8 KiB `get_task_output` response semantics. */
export class TaskOutputBuffer {
  private tail = Buffer.alloc(0);
  private totalBytes = 0;

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.totalBytes += chunk.byteLength;
    if (chunk.byteLength >= TASK_OUTPUT_TAIL_BYTES) {
      this.tail = Buffer.from(chunk.subarray(chunk.byteLength - TASK_OUTPUT_TAIL_BYTES));
      return;
    }
    const combinedLen = this.tail.byteLength + chunk.byteLength;
    if (combinedLen <= TASK_OUTPUT_TAIL_BYTES) {
      this.tail = Buffer.concat([this.tail, chunk], combinedLen);
      return;
    }
    const drop = combinedLen - TASK_OUTPUT_TAIL_BYTES;
    this.tail = Buffer.concat([this.tail.subarray(drop), chunk], TASK_OUTPUT_TAIL_BYTES);
  }

  snapshot(): TaskOutputSnapshot {
    return {
      output: this.tail.toString("utf8"),
      total_bytes: this.totalBytes,
      truncated: this.totalBytes > this.tail.byteLength,
    };
  }
}

export const workspace = (root: string): Workspace => ({ root, cwd: root });
export const abs = (ws: Workspace, p: string) =>
  p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? resolve(home, p.slice(2)) : isAbsolute(p) ? p : resolve(ws.root, p);
const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const err = (text: string) => ({ ...ok(text), isError: true });
const saved = (path: string, existed: boolean) => ok(existed ? `The file ${path} has been updated successfully.` : `File created successfully at: ${path}`);
export { ok, err };

/** Runtime subset of MCP `RequestHandlerExtra`; `@anthropic-ai/claude-agent-sdk` types `extra` as `unknown`. */
type McpExtra = { requestId?: RequestId; signal?: AbortSignal };
type ToolContext = {
  signal?: AbortSignal;
  requestId?: string;
  stashResult: (result: StashedResult) => void;
  shellTasks?: ShellTaskBridge;
};
type McpTextOrImage = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const RO: ToolAnnotations = { readOnlyHint: true };

/** Default maximum lines returned by `Read` when `limit` is omitted (matching Claude CLI). */
const DEFAULT_READ_LIMIT = 2_000;
/** Per-line character cap before `Read` truncates with an ellipsis (matching Claude CLI). */
const MAX_LINE_CHARS = 2_000;
/** Upper bound (1 MiB) on overwritten file size when reading `originalFile` for `Write` diffs. */
const MAX_DIFF_BYTES = 1024 * 1024;
/** Unified diff context lines per hunk matching Claude CLI's `structuredPatch`. */
const DIFF_CONTEXT_LINES = 3;
/** Maximum matching paths returned by `Glob` (matching Claude CLI). */
const GLOB_LIMIT = 100;
/** Maximum characters retained per stream in `Bash` / `PowerShell`. */
const MAX_OUTPUT = 30_000;

const TMP = tmpdir();
const SKIP = /(^|[\\/])(\.git|node_modules)[\\/]/;
const ANSI = /\x1b\[[0-9;]*m/g;
const IMAGES: Record<string, ImageMimeType> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const rg = Bun.which("rg"), grepBin = Bun.which("grep"), pwsh = Bun.which("pwsh");
let calls = 0, scripts = 0;
const groups = new Set<number>();

type NotebookOutput = {
  output_type: "stream" | "execute_result" | "display_data" | "error";
  text?: string | string[];
  data?: Record<string, string | string[]>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
};
type NotebookCell = {
  id?: string;
  cell_type: "code" | "markdown" | "raw";
  source: string | string[];
  metadata?: object;
  outputs?: NotebookOutput[];
  execution_count?: number | null;
};
type NotebookDocument = {
  cells: NotebookCell[];
  nbformat?: number;
  nbformat_minor?: number;
  metadata?: { language_info?: { name?: string } };
};

const textOf = (s?: string | string[]) => (Array.isArray(s) ? s.join("") : (s ?? ""));
const cellId = (cell: NotebookCell, index: number) => cell.id ?? `cell-${index}`;
const patchHunks = (oldText: string, newText: string) =>
  structuredPatch("", "", oldText, newText, "", "", { context: DIFF_CONTEXT_LINES }).hunks;

function defineTool<Schema extends Record<string, z.ZodType>>(
  name: string,
  description: string,
  schema: Schema,
  handler: (args: z.infer<z.ZodObject<Schema>>, ws: Workspace, ctx: ToolContext) => Promise<CallToolResult>,
  annotations?: ToolAnnotations,
) {
  return (ws: Workspace, stash?: ToolStash, shellTasks?: ShellTaskBridge) =>
    tool(
      name,
      description,
      schema,
      (args, rawExtra) => {
        const extra = rawExtra as McpExtra | undefined;
        const requestId = extra?.requestId !== undefined ? String(extra.requestId) : undefined;
        const stashResult = (result: StashedResult) => {
          if (stash && requestId !== undefined) stash.set(requestId, result);
        };
        return handler(args as z.infer<z.ZodObject<Schema>>, ws, { signal: extra?.signal, requestId, stashResult, shellTasks });
      },
      annotations ? { annotations } : undefined,
    );
}

function normalizeCellOutput(out: NotebookOutput): NotebookCellResultOutput | undefined {
  if (out.output_type === "stream") return { output_type: "stream", text: textOf(out.text) };
  if (out.output_type === "error") {
    const trace = (out.traceback ?? []).map((line) => line.replace(ANSI, "")).join("\n");
    return { output_type: "error", text: `${out.ename}: ${out.evalue}\n${trace}` };
  }
  const imageKey = out.data && Object.keys(out.data).find((k) => k.startsWith("image/") && k !== "image/svg+xml");
  if (imageKey) {
    return {
      output_type: out.output_type,
      image: { image_data: textOf(out.data![imageKey]).replace(/\s/g, ""), media_type: imageKey },
    };
  }
  if (out.data?.["text/plain"]) return { output_type: out.output_type, text: textOf(out.data["text/plain"]) };
  return undefined;
}

function toNotebookCells(nb: NotebookDocument): NotebookCellResult[] {
  const language = nb.metadata?.language_info?.name ?? "python";
  return nb.cells.map((cell, index) => {
    const outputs = (cell.outputs ?? [])
      .map(normalizeCellOutput)
      .filter((o): o is NotebookCellResultOutput => o !== undefined);
    return {
      cell_id: cellId(cell, index),
      cellType: cell.cell_type,
      source: textOf(cell.source),
      ...(cell.cell_type === "code" ? { language } : {}),
      ...(cell.cell_type === "code" && cell.execution_count != null ? { execution_count: cell.execution_count } : {}),
      ...(outputs.length > 0 ? { outputs } : {}),
    };
  });
}

function renderNotebookBlocks(cells: NotebookCellResult[]): McpTextOrImage[] {
  const blocks: McpTextOrImage[] = [];
  let buffer = "";
  for (const cell of cells) {
    buffer += `<cell id="${cell.cell_id}" type="${cell.cellType}">\n${cell.source}\n</cell>\n`;
    for (const out of cell.outputs ?? []) {
      if (out.image) {
        blocks.push({ type: "text", text: buffer }, { type: "image", data: out.image.image_data, mimeType: out.image.media_type });
        buffer = "";
      } else if (out.text !== undefined) {
        buffer += out.output_type === "stream" ? `<output>\n${out.text}</output>\n` : `<output>\n${out.text}\n</output>\n`;
      }
    }
  }
  if (buffer) blocks.push({ type: "text", text: buffer });
  return blocks;
}

function readImageDimensions(bytes: Uint8Array) {
  try {
    const { width, height } = imageSize(bytes);
    if (!width || !height) return undefined;
    return { originalWidth: width, originalHeight: height, displayWidth: width, displayHeight: height };
  } catch {
    return undefined;
  }
}

function formatTextRead(filePath: string, rawText: string, offset?: number, limit?: number): {
  mcpText: string;
  structured: Extract<FileReadOutput, { type: "text" }>;
} {
  if (!rawText) {
    return {
      mcpText: "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      structured: { type: "text", file: { filePath, content: "", numLines: 1, startLine: 1, totalLines: 1 } },
    };
  }
  const lines = rawText.split(/\r?\n/);
  const visibleCount = rawText.endsWith("\n") ? lines.length - 1 : lines.length;
  const totalLines = lines.length;
  const startLine = Math.max(1, offset ?? 1);
  const max = limit ?? DEFAULT_READ_LIMIT;

  if (startLine > visibleCount) {
    return {
      mcpText: `<system-reminder>Warning: the file exists but is shorter than the provided offset (${startLine}). The file has ${visibleCount} lines.</system-reminder>`,
      structured: { type: "text", file: { filePath, content: "", numLines: 0, startLine, totalLines } },
    };
  }

  const clipLine = (line: string) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);
  const displayed = max <= 0 ? [] : lines.slice(startLine - 1, Math.min(visibleCount, startLine - 1 + max)).map(clipLine);
  const rawSlice = max <= 0 ? [] : lines.slice(startLine - 1, startLine - 1 + max).map(clipLine);
  return {
    mcpText: displayed.map((line, i) => `${String(startLine + i).padStart(6)}\t${line}`).join("\n"),
    structured: {
      type: "text",
      file: { filePath, content: rawSlice.join("\n"), numLines: rawSlice.length, startLine, totalLines },
    },
  };
}

export const read = defineTool(
  "Read",
  "Reads a local file (up to 2000 lines, cat -n output, lines >2000 chars truncated), image (PNG/JPG/GIF/WEBP), or .ipynb notebook.",
  {
    file_path: z.string().describe("Absolute path to the file to read"),
    offset: z.number().int().optional().describe("1-based starting line number"),
    limit: z.number().int().optional().describe("Number of lines to read"),
  },
  async ({ file_path, offset, limit }, ws, { stashResult }) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    const info = await file.stat().catch(() => null);
    if (!info) return err(`File does not exist: ${path}`);
    if (info.isDirectory()) return err(`EISDIR: illegal operation on a directory, read '${path}'`);

    const ext = path.match(/\.([^./]+)$/)?.[1]?.toLowerCase() ?? "";
    const mimeType = IMAGES[ext];
    if (mimeType) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const base64 = Buffer.from(bytes).toString("base64");
      const dimensions = readImageDimensions(bytes);
      stashResult({
        tool: "Read",
        output: {
          type: "image",
          file: { base64, type: mimeType, originalSize: bytes.byteLength, ...(dimensions ? { dimensions } : {}) },
        },
      });
      return { content: [{ type: "image", data: base64, mimeType }] };
    }

    const rawText = await file.text();
    if (ext === "ipynb") {
      try {
        const cells = toNotebookCells(JSON.parse(rawText) as NotebookDocument);
        stashResult({ tool: "Read", output: { type: "notebook", file: { filePath: path, cells } } });
        return { content: renderNotebookBlocks(cells) };
      } catch {}
    }

    const { mcpText, structured } = formatTextRead(path, rawText, offset, limit);
    stashResult({ tool: "Read", output: structured });
    return ok(mcpText);
  },
  RO,
);

export const write = defineTool(
  "Write",
  "Writes a local file (creating parent directories and overwriting existing files). Prefer Edit for existing files.",
  { file_path: z.string().describe("Absolute path to write"), content: z.string().describe("File content") },
  async ({ file_path, content }, ws, { stashResult }) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    const stat = await file.stat().catch(() => null);
    const existed = stat !== null;
    const originalFile = stat && stat.size <= MAX_DIFF_BYTES ? await file.text() : null;
    await Bun.write(path, content);
    stashResult({
      tool: "Write",
      output: {
        type: existed ? "update" : "create",
        filePath: path,
        content,
        structuredPatch: existed && originalFile !== null ? patchHunks(originalFile, content) : [],
        originalFile,
      },
    });
    return saved(path, existed);
  },
);

export const edit = defineTool(
  "Edit",
  "Exact string replacement in a local file (no Read line prefixes). Requires unique old_string unless replace_all is true; empty old_string creates a file.",
  {
    file_path: z.string().describe("Absolute path to modify"),
    old_string: z.string().describe("Text to replace"),
    new_string: z.string().describe("Replacement text"),
    replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
  },
  async ({ file_path, old_string, new_string, replace_all }, ws, { stashResult }) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    if (old_string === new_string) return err("No changes to make: old_string and new_string are exactly the same.");
    const replaceAll = Boolean(replace_all);

    if (!(await file.exists())) {
      if (old_string !== "") return err(`File does not exist: ${path}`);
      await Bun.write(path, new_string);
      stashResult({
        tool: "Edit",
        output: {
          filePath: path,
          oldString: old_string,
          newString: new_string,
          originalFile: "",
          structuredPatch: patchHunks("", new_string),
          userModified: false,
          replaceAll,
        },
      });
      return saved(path, false);
    }

    if (old_string === "") return err("Cannot create new file - file already exists.");
    const originalFile = await file.text(), parts = originalFile.split(old_string), matches = parts.length - 1;
    if (matches === 0) return err(`String to replace not found in file.\nString: ${old_string}`);
    if (matches > 1 && !replaceAll) {
      return err(`Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${old_string}`);
    }

    const updated = replaceAll ? parts.join(new_string) : `${parts[0]}${new_string}${parts[1]}`;
    await Bun.write(path, updated);
    stashResult({
      tool: "Edit",
      output: {
        filePath: path,
        oldString: old_string,
        newString: new_string,
        originalFile,
        structuredPatch: patchHunks(originalFile, updated),
        userModified: false,
        replaceAll,
      },
    });
    return saved(path, true);
  },
);

export const glob = defineTool(
  "Glob",
  `Matches local files by glob pattern (newest first, max ${GLOB_LIMIT}, skipping .git and node_modules unless named).`,
  { pattern: z.string().describe("Glob pattern"), path: z.string().optional().describe("Search directory (default cwd)") },
  async ({ pattern, path }, ws, { stashResult }) => {
    const startedAt = Date.now(), cwd = abs(ws, path ?? "."), skip = !/\.git|node_modules/.test(pattern), files: string[] = [];
    for await (const file of new Bun.Glob(pattern).scan({ cwd, dot: true, onlyFiles: true })) {
      if (!skip || !SKIP.test(file)) files.push(join(cwd, file));
    }
    if (!files.length) {
      stashResult({ tool: "Glob", output: { durationMs: Date.now() - startedAt, numFiles: 0, filenames: [], truncated: false } });
      return ok("No files found");
    }
    const filenames = files.map((f) => [f, Bun.file(f).lastModified] as const).sort((a, b) => b[1] - a[1])
      .slice(0, GLOB_LIMIT).map(([f]) => f);
    const truncated = files.length > GLOB_LIMIT;
    stashResult({
      tool: "Glob",
      output: { durationMs: Date.now() - startedAt, numFiles: filenames.length, filenames, truncated },
    });
    const shown = filenames.join("\n");
    return ok(truncated ? `${shown}\n(Results are truncated. Consider using a more specific path or pattern.)` : shown);
  },
  RO,
);

export const grep = defineTool(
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
  async (i, ws, { stashResult }) => {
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
        ? lines.map((l) => l.slice(0, l.lastIndexOf(":")))
        : [];
    const content = lines.join("\n");
    stashResult({
      tool: "Grep",
      output: {
        mode,
        numFiles: mode === "content" ? 0 : filenames.length,
        filenames,
        ...(mode === "content" ? { content, numLines: lines.length } : {}),
      },
    });
    if (!lines.length) return ok(mode === "files_with_matches" ? "No files found" : "No matches found");
    return ok(mode === "files_with_matches" ? `Found ${lines.length} file${lines.length === 1 ? "" : "s"}\n${content}` : content);
  },
  RO,
);

export const notebookEdit = defineTool(
  "NotebookEdit",
  "Replaces, inserts (after cell_id or at start), or deletes a cell in a local .ipynb Jupyter notebook.",
  {
    notebook_path: z.string().describe("The absolute path to the Jupyter notebook file to edit"),
    cell_id: z.string().optional().describe("ID of the cell to edit or insert after"),
    new_source: z.string().describe("The new source for the cell"),
    cell_type: z.enum(["code", "markdown"]).optional().describe("Cell type (required for edit_mode=insert)"),
    edit_mode: z.enum(["replace", "insert", "delete"]).optional().describe("replace (default), insert, or delete"),
  },
  async ({ notebook_path, cell_id, new_source, cell_type, edit_mode = "replace" }, ws, { stashResult }) => {
    const path = abs(ws, notebook_path);
    if (!path.endsWith(".ipynb")) return err("File must be a Jupyter notebook (.ipynb file). For editing other file types, use the Edit tool.");
    const file = Bun.file(path);
    if (!(await file.exists())) return err(`Notebook file does not exist: ${path}`);
    const original_file = await file.text();
    let nb: NotebookDocument | null = null;
    try { nb = JSON.parse(original_file) as NotebookDocument; } catch {}
    if (!nb) return err("Notebook is not valid JSON.");

    let index = cell_id !== undefined ? nb.cells.findIndex((c, i) => cellId(c, i) === cell_id) : -1;
    if (cell_id !== undefined && index === -1) return err(`Cell with ID "${cell_id}" not found in notebook.`);
    if (cell_id === undefined && edit_mode !== "insert") return err(`cell_id is required for edit_mode "${edit_mode}".`);

    const language = nb.metadata?.language_info?.name ?? "python";
    const src = new_source.split(/(?<=\n)/);
    let oldSource: string | undefined;
    let oldCellType: "code" | "markdown" | "raw" | undefined;
    let resolvedType: "code" | "markdown";
    let resolvedId: string | undefined;

    if (edit_mode === "delete") {
      const cell = nb.cells[index]!;
      oldSource = textOf(cell.source);
      oldCellType = cell.cell_type;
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
      oldCellType = cell.cell_type;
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
    stashResult({
      tool: "NotebookEdit",
      output: {
        new_source,
        ...(oldSource !== undefined ? { old_source: oldSource } : {}),
        ...(oldCellType !== undefined ? { old_cell_type: oldCellType } : {}),
        cell_id: resolvedId,
        cell_type: resolvedType,
        language,
        edit_mode,
        notebook_path: path,
        original_file,
        updated_file,
      },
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
  return defineTool(
    spec.name,
    spec.description,
    {
      command: z.string().describe("The command to execute"),
      timeout: z.number().optional().describe("Optional timeout in milliseconds (max 600000)"),
      description: z.string().optional().describe("Clear, concise description of what this command does in 5-10 words"),
      run_in_background: z.boolean().optional().describe("Set to true to run in background and read the returned output file"),
    },
    async ({ command, timeout, run_in_background, description }, ws, { signal, requestId, stashResult, shellTasks }) => {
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
      let timedOut = false, aborted = false;
      let code = 1;
      const startedAt = Date.now();
      const outputBuffer = new TaskOutputBuffer();
      const timer = setTimeout(() => { timedOut = true; killGroup(proc.pid); }, limit);
      const onAbort = () => { aborted = true; killGroup(proc.pid); };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      if (requestId) shellTasks?.start(requestId, description || command, () => outputBuffer.snapshot());

      // Keep stdout and stderr separate so structured BashOutput matches native CLI instead of merging streams via `2>&1`.
      const streams = ["", ""];
      const readers = [proc.stdout, proc.stderr].map((s) => (s as ReadableStream<Uint8Array>).getReader());
      const reading = Promise.all(readers.map(async (reader, idx) => {
        const decoder = new TextDecoder();
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          outputBuffer.append(r.value);
          if (streams[idx]!.length > MAX_OUTPUT) continue;
          const need = (MAX_OUTPUT + 1 - streams[idx]!.length) * 4;
          streams[idx] += decoder.decode(r.value.length > need ? r.value.subarray(0, need) : r.value, { stream: true });
        }
      }));
      try {
        code = await proc.exited;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        finish(proc.pid, argv);
        await Promise.race([reading, Bun.sleep(200)]);
        await Promise.all(readers.map((r) => r.cancel().catch(() => {})));
        if (requestId) {
          const status: ShellTaskStatus = aborted ? "stopped" : timedOut || code !== 0 ? "failed" : "completed";
          shellTasks?.finish(requestId, status, Date.now() - startedAt);
        }
      }
      const pwd = Bun.file(pwdFile), newCwd = (await pwd.text().catch(() => "")).trim();
      if (newCwd) ws.cwd = newCwd;
      await pwd.delete().catch(() => {});

      const clip = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n\n... [output truncated]` : s.trimEnd());
      const stdout = clip(streams[0]!), stderr = clip(streams[1]!);
      const combined = [stdout, stderr].filter(Boolean).join("\n");
      if (timedOut) return err([combined, `Command timed out after ${limit}ms`].filter(Boolean).join("\n"));
      // Prefix failures with `Exit code N` and skip BashOutput so claude-agent-acp parses `terminal_exit.exit_code`.
      if (code !== 0) return err([`Exit code ${code}`, combined].filter(Boolean).join("\n"));
      stashResult({ tool: "Bash", output: { stdout, stderr, interrupted: false } });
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
export function localTools(root: string, stash?: ToolStash, shellTasks?: ShellTaskBridge) {
  const ws = workspace(root);
  return createSdkMcpServer({
    name: "cc", version: "1.0.0", alwaysLoad: true, timeout: 660_000,
    tools: [read, write, edit, WINDOWS ? powershell : bash, glob, grep, notebookEdit].map((t) => t(ws, stash, shellTasks)),
  });
}
