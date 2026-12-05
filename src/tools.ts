import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { home, WINDOWS } from "./platform";

export type Workspace = { root: string; cwd: string };
export const workspace = (root: string): Workspace => ({ root, cwd: root });
export const abs = (ws: Workspace, p: string) =>
  p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? resolve(home, p.slice(2)) : isAbsolute(p) ? p : resolve(ws.root, p);
const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const err = (text: string) => ({ ...ok(text), isError: true });
const saved = (path: string, existed: boolean) => ok(existed ? `The file ${path} has been updated successfully.` : `File created successfully at: ${path}`);
const RO = { annotations: { readOnlyHint: true } };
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

export const read = (ws: Workspace) => tool(
  "Read",
  "Reads a local file (up to 2000 lines, cat -n output, lines >2000 chars truncated), image (PNG/JPG/GIF/WEBP), or .ipynb notebook.",
  {
    file_path: z.string().describe("Absolute path to the file to read"),
    offset: z.number().int().optional().describe("1-based starting line number"),
    limit: z.number().int().optional().describe("Number of lines to read"),
  },
  async ({ file_path, offset, limit }) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    const info = await file.stat().catch(() => null);
    if (!info) return err(`File does not exist: ${path}`);
    if (info.isDirectory()) return err(`EISDIR: illegal operation on a directory, read '${path}'`);
    const ext = path.match(/\.([^./]+)$/)?.[1]?.toLowerCase() ?? "";
    if (IMAGES[ext]) return { content: [{ type: "image" as const, data: Buffer.from(await file.arrayBuffer()).toString("base64"), mimeType: IMAGES[ext] }] };
    if (ext === "ipynb") try { return { content: renderNotebook(await file.text()) }; } catch {}
    return ok(readSlice(await file.text(), offset, limit));
  },
  RO,
);

export const write = (ws: Workspace) => tool(
  "Write",
  "Writes a local file (creating parent directories and overwriting existing files). Prefer Edit for existing files.",
  { file_path: z.string().describe("Absolute path to write"), content: z.string().describe("File content") },
  async ({ file_path, content }) => {
    const path = abs(ws, file_path), existed = await Bun.file(path).exists();
    await Bun.write(path, content);
    return saved(path, existed);
  },
);

export const edit = (ws: Workspace) => tool(
  "Edit",
  "Exact string replacement in a local file (no Read line prefixes). Requires unique old_string unless replace_all is true; empty old_string creates a file.",
  {
    file_path: z.string().describe("Absolute path to modify"),
    old_string: z.string().describe("Text to replace"),
    new_string: z.string().describe("Replacement text"),
    replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
  },
  async ({ file_path, old_string, new_string, replace_all }) => {
    const path = abs(ws, file_path), file = Bun.file(path);
    if (old_string === new_string) return err("No changes to make: old_string and new_string are exactly the same.");
    if (!(await file.exists())) {
      if (old_string !== "") return err(`File does not exist: ${path}`);
      await Bun.write(path, new_string);
      return saved(path, false);
    }
    if (old_string === "") return err("Cannot create new file - file already exists.");
    const parts = (await file.text()).split(old_string), matches = parts.length - 1;
    if (matches === 0) return err(`String to replace not found in file.\nString: ${old_string}`);
    if (matches > 1 && !replace_all) {
      return err(`Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${old_string}`);
    }
    await Bun.write(path, replace_all ? parts.join(new_string) : `${parts[0]}${new_string}${parts[1]}`);
    return saved(path, true);
  },
);

export const glob = (ws: Workspace) => tool(
  "Glob",
  `Matches local files by glob pattern (newest first, max ${GLOB_LIMIT}, skipping .git and node_modules unless named).`,
  { pattern: z.string().describe("Glob pattern"), path: z.string().optional().describe("Search directory (default cwd)") },
  async ({ pattern, path }) => {
    const cwd = abs(ws, path ?? "."), skip = !/\.git|node_modules/.test(pattern), files: string[] = [];
    for await (const file of new Bun.Glob(pattern).scan({ cwd, dot: true, onlyFiles: true })) {
      if (!skip || !SKIP.test(file)) files.push(join(cwd, file));
    }
    if (!files.length) return ok("No files found");
    const shown = files.map((f) => [f, Bun.file(f).lastModified] as const).sort((a, b) => b[1] - a[1])
      .slice(0, GLOB_LIMIT).map(([f]) => f).join("\n");
    return ok(files.length > GLOB_LIMIT ? `${shown}\n(Results are truncated. Consider using a more specific path or pattern.)` : shown);
  },
  RO,
);

export const grep = (ws: Workspace) => tool(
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
  async (i) => {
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
    if (!lines.length) return ok(mode === "files_with_matches" ? "No files found" : "No matches found");
    if (i.head_limit) lines = lines.slice(0, i.head_limit);
    return ok(mode === "files_with_matches" ? `Found ${lines.length} file${lines.length === 1 ? "" : "s"}\n${lines.join("\n")}` : lines.join("\n"));
  },
  RO,
);

export const notebookEdit = (ws: Workspace) => tool(
  "NotebookEdit",
  "Replaces, inserts (after cell_id or at start), or deletes a cell in a local .ipynb Jupyter notebook.",
  {
    notebook_path: z.string().describe("The absolute path to the Jupyter notebook file to edit"),
    cell_id: z.string().optional().describe("ID of the cell to edit or insert after"),
    new_source: z.string().describe("The new source for the cell"),
    cell_type: z.enum(["code", "markdown"]).optional().describe("Cell type (required for edit_mode=insert)"),
    edit_mode: z.enum(["replace", "insert", "delete"]).optional().describe("replace (default), insert, or delete"),
  },
  async ({ notebook_path, cell_id, new_source, cell_type, edit_mode = "replace" }) => {
    const path = abs(ws, notebook_path);
    if (!path.endsWith(".ipynb")) return err("File must be a Jupyter notebook (.ipynb file). For editing other file types, use the Edit tool.");
    const file = Bun.file(path);
    if (!(await file.exists())) return err(`Notebook file does not exist: ${path}`);
    const nb = (await file.json().catch(() => null)) as { cells: Cell[]; nbformat?: number; nbformat_minor?: number } | null;
    if (!nb) return err("Notebook is not valid JSON.");

    let index = cell_id !== undefined ? nb.cells.findIndex((c, i) => cellId(c, i) === cell_id) : -1;
    if (cell_id !== undefined && index === -1) return err(`Cell with ID "${cell_id}" not found in notebook.`);
    if (cell_id === undefined && edit_mode !== "insert") return err(`cell_id is required for edit_mode "${edit_mode}".`);

    const src = new_source.split(/(?<=\n)/);
    if (edit_mode === "delete") nb.cells.splice(index, 1);
    else if (edit_mode === "insert") {
      if (!cell_type) return err('cell_type is required when using edit_mode "insert".');
      const withIds = (nb.nbformat ?? 4) > 4 || ((nb.nbformat ?? 4) === 4 && (nb.nbformat_minor ?? 0) >= 5);
      nb.cells.splice(++index, 0, {
        ...(withIds ? { id: crypto.randomUUID().slice(0, 8) } : {}),
        cell_type, metadata: {}, source: src, ...(cell_type === "code" ? { execution_count: null, outputs: [] } : {}),
      });
    } else {
      const cell = nb.cells[index]!;
      if (cell_type) cell.cell_type = cell_type;
      const isCode = cell.cell_type === "code";
      cell.source = src;
      cell.execution_count = isCode ? null : undefined;
      cell.outputs = isCode ? [] : undefined;
    }
    await Bun.write(path, `${JSON.stringify(nb, null, 1)}\n`);
    return ok(`${{ replace: "Updated", insert: "Inserted", delete: "Deleted" }[edit_mode]} cell ${edit_mode === "delete" ? cell_id : cellId(nb.cells[index]!, index)} in ${path}`);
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
  return (ws: Workspace) => tool(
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

      let out = "";
      const readers = [proc.stdout, proc.stderr].map((s) => (s as ReadableStream<Uint8Array>).getReader());
      const reading = Promise.all(readers.map(async (reader) => {
        const decoder = new TextDecoder();
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          if (out.length > MAX_OUTPUT) continue;
          const need = (MAX_OUTPUT + 1 - out.length) * 4;
          out += decoder.decode(r.value.length > need ? r.value.subarray(0, need) : r.value, { stream: true });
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

      let text = out.length > MAX_OUTPUT ? `${out.slice(0, MAX_OUTPUT)}\n\n... [output truncated]` : out.trimEnd();
      if (timedOut) text += `${text ? "\n" : ""}Command timed out after ${limit}ms`;
      else if (code !== 0) text += `${text ? "\n" : ""}Exit code ${code}`;
      return timedOut || code !== 0 ? err(text) : ok(text || "(No output)");
    },
  );
}

const common = `Persists cwd across calls (env does not); max output ${MAX_OUTPUT} chars; default timeout 120000ms (max 600000ms); no stdin; supports run_in_background. Prefer Read/Edit/Write/Glob/Grep for file work.`;
export const bash = shellTool({
  name: "Bash",
  description: `Executes a bash command locally and returns combined stdout/stderr. ${common}`,
  argv: (command) => ["bash", "-c", `exec 2>&1\ntrap '[ -n "$__CC_REMOTE_PWD" ] && pwd -P >| "$__CC_REMOTE_PWD"' EXIT\n${command}`],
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
export function localTools(root: string) {
  const ws = workspace(root);
  return createSdkMcpServer({
    name: "cc", version: "1.0.0", alwaysLoad: true, timeout: 660_000,
    tools: [read, write, edit, WINDOWS ? powershell : bash, glob, grep, notebookEdit].map((t) => t(ws)),
  });
}
