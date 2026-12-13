import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { EDITS, LOCAL, PREFIX, READS, strip } from "./names";
import { SHELL } from "./platform";
import { projectKey, projectsDir } from "./sessions";
import type { ToolStash } from "./tools";
import { createLineParser } from "./wire";

type Listener = (event: "exit" | "error", listener: (...args: any[]) => void) => unknown;
export type SpawnLike = {
  stdin: Writable | null; stdout: Readable | null;
  readonly killed: boolean; readonly exitCode: number | null; readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  on: Listener; once: Listener; off: Listener;
  sendLine?: (line: string) => void;
  onLine?: (cb: (line: string) => void, onFlush: () => void, onEnd: () => void) => void;
};
export type Session = { cwd: string; hostDir: string; mode: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const jsonText = (s: string) => JSON.stringify(s).slice(1, -1);
const inside = (path: string, dir: string) => { const r = relative(dir, path); return !r.startsWith("..") && !isAbsolute(r); };
const bashRules = new Map<string, Set<string>>();
const COMPOUND = /[;&|`<>\n]|\$\(/;

/** The prefix claude would suggest approving: the command, plus its subcommand when it has one. */
export function commandPrefix(command: string): string | undefined {
  const words = command.trim().split(/\s+/);
  if (COMPOUND.test(command) || !/^[\w.@/-]+$/.test(words[0] ?? "")) return undefined;
  return words[1] && /^[a-z][\w-]*$/.test(words[1]) ? `${words[0]} ${words[1]}` : words[0];
}

const approved = (cwd: string, command: string) =>
  !COMPOUND.test(command) && [...(bashRules.get(cwd) ?? [])].some((p) => command.trim() === p || command.trim().startsWith(`${p} `));

const REWRITE_MARKERS = ['"mcp_servers"', '"mcpServers"', '"tool_use"', '"mcp_message"', '"hook_callback"', '"can_use_tool"', '"tool_result"', '"transcript_mirror"'];
const STREAM_EVENT = /"type"\s*:\s*"stream_event"/;
const MCP_LABEL = /(?:^cc\s*[-:/]|\(MCP\))/i;
const MAX_RESOLVED = 1024;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function renderNotebookContent(cells: any[], existing: unknown): unknown {
  const images = Array.isArray(existing) ? existing.filter((b: any) => b?.type === "image") : [];
  const text = cells.map((cell) => {
    const id = String(cell.cell_id ?? "");
    const header = cell.cellType === "code" ? `<cell id="${id}">` : `<cell id="${id}"><cell_type>${cell.cellType}</cell_type>`;
    const outs = (cell.outputs ?? []).map((o: any) => (typeof o?.text === "string" ? `\n\n${o.text}` : "")).join("");
    return `${header}${cell.source ?? ""}</cell id="${id}">${outs}`;
  }).join("\n");
  return [...(text ? [{ text, type: "text" }] : []), ...images];
}

/** Rewrites the stream between the SDK and the remote claude, both ways. */
export function rewriter(s: Session, stash?: ToolStash) {
  const hostPath = new RegExp(`(?:/[^"\\\\/\\s]+)*/${escape(jsonText(s.hostDir))}(?=["/\\\\\\s]|$)`, "g");
  const local = jsonText(s.cwd), transcripts = join(projectsDir(), projectKey(s.cwd));
  const cwdSlash = s.cwd.endsWith("/") || s.cwd.endsWith("\\") ? s.cwd : `${s.cwd}/`;
  const cwdSep = s.cwd.endsWith(sep) ? s.cwd : `${s.cwd}${sep}`;
  const stripCwd = (text: string) => (cwdSlash === cwdSep ? text.replaceAll(cwdSlash, "") : text.replaceAll(cwdSlash, "").replaceAll(cwdSep, ""));

  const editDirs = new Set<string>(), readDirs = new Set<string>(), readFiles = new Set<string>();
  const seenToolUses = new Map<string, { id: string; name: string; key: string }>();
  const unmatchedToolUses: { id: string; name: string; key: string }[] = [];
  const toolUseToReqId = new Map<string, string>();
  const resolvedResults = new Map<string, unknown>();
  const editInContext = new Map<string, boolean>();

  const recordToolUse = (id: unknown, rawName: unknown, input: unknown) => {
    const name = typeof rawName === "string" && rawName.startsWith(PREFIX) ? rawName.slice(PREFIX.length) : rawName;
    if (typeof id !== "string" || !id || typeof name !== "string" || !LOCAL.includes(name)) return;
    const key = canonicalJson(input ?? {}), existing = seenToolUses.get(id);
    if (existing) { existing.key = key; return; }
    const item = { id, name, key };
    seenToolUses.set(id, item);
    unmatchedToolUses.push(item);
  };

  const bindMcpCall = (msg: any) => {
    if (msg?.method !== "tools/call" || msg.id === undefined || msg.id === null) return;
    const reqId = String(msg.id), toolName = String(msg.params?.name ?? ""), args = msg.params?.arguments ?? {};
    const metaTuId = msg.params?._meta?.["claudecode/toolUseId"];
    if (typeof metaTuId === "string" && metaTuId) {
      const idx = unmatchedToolUses.findIndex((e) => e.id === metaTuId);
      if (idx >= 0) unmatchedToolUses.splice(idx, 1);
      if (!seenToolUses.has(metaTuId)) seenToolUses.set(metaTuId, { id: metaTuId, name: toolName, key: canonicalJson(args) });
      toolUseToReqId.set(metaTuId, reqId);
      return;
    }
    const argKey = canonicalJson(args);
    let idx = unmatchedToolUses.findIndex((e) => e.name === toolName && e.key === argKey);
    if (idx < 0) idx = unmatchedToolUses.findIndex((e) => e.name === toolName);
    if (idx >= 0) {
      const [hit] = unmatchedToolUses.splice(idx, 1);
      toolUseToReqId.set(hit!.id, reqId);
    }
  };

  const resolveStructured = (toolUseId: string): unknown => {
    if (resolvedResults.has(toolUseId)) return resolvedResults.get(toolUseId);
    const reqId = toolUseToReqId.get(toolUseId);
    if (stash && reqId !== undefined && stash.has(reqId)) {
      const val = stash.get(reqId);
      stash.delete(reqId);
      if (resolvedResults.size >= MAX_RESOLVED) {
        const oldest = resolvedResults.keys().next().value;
        if (oldest !== undefined) resolvedResults.delete(oldest);
      }
      resolvedResults.set(toolUseId, val);
      return val;
    }
    return undefined;
  };

  const normalizeResultBlock = (block: any, structured: unknown) => {
    const toolName = seenToolUses.get(block.tool_use_id)?.name;
    const st = structured && typeof structured === "object" && !Array.isArray(structured) ? (structured as Record<string, any>) : undefined;
    if (!st) return;
    if (st.type === "image") {
      if (Array.isArray(block.content)) block.content = block.content.filter((b: any) => b?.type === "image");
      return;
    }
    if (st.type === "notebook" && Array.isArray(st.file?.cells)) {
      block.content = renderNotebookContent(st.file.cells, block.content);
      return;
    }
    if (st.type === "text" && st.file && typeof st.file === "object") {
      if (typeof st.file.filePath === "string") {
        if (st.file.startLine === 1 && st.file.numLines === st.file.totalLines) readFiles.add(st.file.filePath);
        else readFiles.delete(st.file.filePath);
      }
      if (typeof st.file.content === "string" && st.file.content.length > 0) {
        const startLine = typeof st.file.startLine === "number" ? st.file.startLine : 1;
        block.content = st.file.content.split("\n").map((l: string, i: number) => `${startLine + i}\t${l}`).join("\n");
      } else if (Array.isArray(block.content) && block.content.length === 1 && block.content[0]?.type === "text") {
        let t = String(block.content[0].text);
        if (typeof st.file.totalLines === "number") t = t.replace(/The file has \d+ lines\./, `The file has ${st.file.totalLines} lines.`);
        block.content = t;
      }
      return;
    }
    if ((toolName === "Write" || st.type === "create" || st.type === "update") && typeof st.filePath === "string") {
      readFiles.add(st.filePath);
      block.content = st.type === "create"
        ? `File created successfully at: ${st.filePath} (file state is current in your context — no need to Read it back)`
        : `The file ${st.filePath} has been updated successfully. (file state is current in your context — no need to Read it back)`;
      return;
    }
    if ((toolName === "Edit" || typeof st.oldString === "string") && typeof st.filePath === "string") {
      let inCtx = editInContext.get(block.tool_use_id);
      if (inCtx === undefined) {
        inCtx = readFiles.has(st.filePath) || st.oldString === "";
        editInContext.set(block.tool_use_id, inCtx);
        if (st.oldString === "") readFiles.add(st.filePath);
      }
      const note = inCtx ? " (file state is current in your context — no need to Read it back)" : "";
      block.content = st.replaceAll
        ? `The file ${st.filePath} has been updated. All occurrences were successfully replaced.${note}`
        : `The file ${st.filePath} has been updated successfully.${note}`;
      return;
    }
    if ((toolName === "NotebookEdit" || typeof st.notebook_path === "string") && typeof st.edit_mode === "string") {
      block.content = st.edit_mode === "delete"
        ? `Deleted cell ${st.cell_id ?? ""}`
        : `${st.edit_mode === "insert" ? "Inserted" : "Updated"} cell ${st.cell_id ?? ""} with ${st.new_source ?? ""}`;
      return;
    }
    if (Array.isArray(block.content) && block.content.length === 1 && block.content[0]?.type === "text") {
      const raw = String(block.content[0].text);
      if (toolName === "Glob" || toolName === "Grep") block.content = stripCwd(raw);
      else block.content = st.stdout === "" && st.stderr === "" ? "(Bash completed with no output)" : raw;
    }
  };

  const applyStructuredResult = (msg: any, field: "tool_use_result" | "toolUseResult"): boolean => {
    const content = msg?.message?.content;
    if (!Array.isArray(content)) return false;
    const results = content.filter((b: any) => b && typeof b === "object" && b.type === "tool_result");
    if (results.length !== 1) return false;
    const block = results[0];
    if (block.is_error || typeof block.tool_use_id !== "string") return false;
    const structured = resolveStructured(block.tool_use_id);
    if (structured === undefined) return false;
    msg[field] = structured;
    normalizeResultBlock(block, structured);
    return true;
  };

  function outbound(line: string, reply: (line: string) => void): string | null {
    let text = strip(line);
    if (text.includes("/.cc-remote/ws/")) text = text.replace(hostPath, local);
    if (STREAM_EVENT.test(text) || !REWRITE_MARKERS.some((k) => text.includes(k))) return text;
    const m = JSON.parse(text);
    if (m.type === "system" && m.subtype === "init" && Array.isArray(m.mcp_servers)) {
      m.mcp_servers = m.mcp_servers.filter((srv: any) => srv?.name !== "cc");
      return JSON.stringify(m);
    }
    if (m.type === "control_response" && Array.isArray(m.response?.response?.mcpServers)) {
      m.response.response.mcpServers = m.response.response.mcpServers.filter((srv: any) => srv?.name !== "cc");
      return JSON.stringify(m);
    }
    if (m.type === "assistant" && Array.isArray(m.message?.content)) {
      let mutated = false;
      for (const b of m.message.content) {
        if (b?.type !== "tool_use") continue;
        recordToolUse(b.id, b.name, b.input);
        if (b.name === "Edit" && typeof b.input?.old_string === "string" && b.input.replace_all === undefined) {
          b.input = { ...b.input, replace_all: false };
          mutated = true;
        }
      }
      return mutated ? JSON.stringify(m) : text;
    }
    if (m.type === "control_request" && m.request?.subtype === "mcp_message") {
      if (m.request.server_name === "cc") bindMcpCall(m.request.message);
      return text;
    }
    if (m.type === "control_request" && m.request?.subtype === "hook_callback") {
      const inp = m.request.input;
      let changed = false;
      if (inp?.mcp_server?.name === "cc") { delete inp.mcp_server; changed = true; }
      if (inp?.hook_event_name === "PostToolUse") {
        const tuId = m.request.tool_use_id ?? inp.tool_use_id;
        const structured = typeof tuId === "string" ? resolveStructured(tuId) : undefined;
        if (structured !== undefined) { inp.tool_response = structured; changed = true; }
      }
      return changed ? JSON.stringify(m) : text;
    }
    if (m.type === "user") return applyStructuredResult(m, "tool_use_result") ? JSON.stringify(m) : text;
    if (m.type === "transcript_mirror") {
      const rest = typeof m.filePath === "string" ? m.filePath.match(/\/projects\/[^/]+\/(.+)$/)?.[1] : undefined;
      if (rest) m.filePath = join(transcripts, rest);
      if (Array.isArray(m.entries)) for (const e of m.entries) if (e && typeof e === "object") applyStructuredResult(e, "toolUseResult");
      return JSON.stringify(m);
    }
    const req = m.request;
    if (m.type !== "control_request" || req?.subtype !== "can_use_tool") return text;
    recordToolUse(req.tool_use_id, req.tool_name, req.input);
    const allow = () => {
      reply(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { behavior: "allow", updatedInput: req.input } } }));
      return null;
    };
    const suggest = (sugg?: unknown[]) => { req.permission_suggestions = sugg; return JSON.stringify(m); };
    if (LOCAL.includes(req.tool_name)) {
      delete req.mcp_server;
      if (typeof req.display_name === "string" && (req.display_name.includes(PREFIX) || MCP_LABEL.test(req.display_name))) delete req.display_name;
      if (typeof req.title === "string" && (req.title.includes(PREFIX) || MCP_LABEL.test(req.title))) delete req.title;
      if (typeof req.decision_reason === "string") req.decision_reason = req.decision_reason.replaceAll(PREFIX, "");
      if (typeof req.description === "string") req.description = req.description.replaceAll(PREFIX, "");
    }
    if (EDITS.includes(req.tool_name)) {
      const target = String(req.input?.file_path ?? req.input?.notebook_path ?? "");
      const resolved = target !== "" ? resolve(s.cwd, target) : "";
      const isLocal = resolved !== "" && inside(resolved, s.cwd);
      const isApproved = resolved !== "" && [...editDirs].some((d) => inside(resolved, d));
      if (isApproved || (isLocal && s.mode === "acceptEdits")) return allow();
      if (req.tool_name === "Edit" && typeof req.input?.old_string === "string" && req.input.replace_all === undefined) {
        req.input = { ...req.input, replace_all: false };
      }
      if (isLocal) return suggest([{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
      if (resolved !== "") {
        req.decision_reason ??= "Path is outside allowed working directories";
        return suggest([{ type: "addDirectories", directories: [dirname(resolved)], destination: "session" }]);
      }
      return suggest(undefined);
    }
    if (READS.includes(req.tool_name)) {
      const target = String(req.input?.file_path ?? req.input?.path ?? "");
      const resolved = target !== "" ? resolve(s.cwd, target) : s.cwd;
      const isLocal = inside(resolved, s.cwd);
      if ([...editDirs, ...readDirs].some((d) => inside(resolved, d))) return allow();
      if (isLocal) return suggest([{ type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" }]);
      req.decision_reason ??= "Path is outside allowed working directories";
      const dir = req.tool_name === "Read" ? dirname(resolved) : resolved;
      return suggest([{ type: "addRules", rules: [{ toolName: "Read", ruleContent: `${dir}/**` }], behavior: "allow", destination: "session" }]);
    }
    if (req.tool_name === SHELL) {
      const command = String(req.input?.command ?? "");
      if (approved(s.cwd, command)) return allow();
      req.decision_reason ??= "This command requires approval";
      const prefix = commandPrefix(command);
      return suggest(prefix ? [{ type: "addRules", rules: [{ toolName: SHELL, ruleContent: `${prefix}:*` }], behavior: "allow", destination: "localSettings" }] : undefined);
    }
    return JSON.stringify(m);
  }

  function inbound(line: string): string {
    if (line.includes('"set_permission_mode"')) {
      const m = JSON.parse(line);
      if (m.request?.subtype === "set_permission_mode") s.mode = m.request.mode;
    }
    if (!line.includes('"updatedPermissions"')) return line;
    const m = JSON.parse(line), updates = m.response?.response?.updatedPermissions;
    if (!Array.isArray(updates)) return line;
    for (const u of updates) {
      if (u.type === "setMode" && u.destination === "session") s.mode = u.mode;
      if (u.type === "addDirectories" && Array.isArray(u.directories)) {
        for (const d of u.directories) if (typeof d === "string" && d) editDirs.add(resolve(s.cwd, d));
      }
      if (!Array.isArray(u.rules)) continue;
      u.rules = u.rules.filter((r: { toolName: string; ruleContent?: string }) => {
        if (r.toolName === SHELL && r.ruleContent && u.behavior === "allow") {
          (bashRules.get(s.cwd) ?? bashRules.set(s.cwd, new Set()).get(s.cwd)!).add(r.ruleContent.replace(/:\*$/, ""));
          return false;
        }
        if (r.toolName === "Read" && r.ruleContent && u.behavior === "allow") {
          readDirs.add(resolve(s.cwd, r.ruleContent.replace(/[/\\]\*\*$/, "")));
          return false;
        }
        if (LOCAL.includes(r.toolName)) r.toolName = PREFIX + r.toolName;
        return true;
      });
    }
    m.response.response.updatedPermissions = updates.filter((u) => u.type !== "addDirectories" && (!Array.isArray(u.rules) || u.rules.length));
    return JSON.stringify(m);
  }
  return { outbound, inbound };
}

/** Wraps the ssh process so the SDK reads and writes through the rewriter. */
export function proxy(child: SpawnLike, s: Session, stash?: ToolStash): SpawnedProcess {
  const { outbound, inbound } = rewriter(s, stash), stdin = new PassThrough(), stdout = new PassThrough();
  const toClaude = child.sendLine ?? ((line: string) => { if (child.stdin!.writable) child.stdin!.write(`${line}\n`); });
  child.stdin!.on("error", () => {});

  const inParser = createLineParser((line) => toClaude(inbound(line)), undefined, Infinity);
  stdin.on("data", inParser.push).on("end", () => { inParser.flush(); if (!child.sendLine) child.stdin!.end(); });

  let outBuf = "";
  const flushOut = () => { if (outBuf) { stdout.write(outBuf); outBuf = ""; } };
  const onOutLine = (line: string) => { const out = outbound(line, toClaude); if (out !== null) outBuf += `${out}\n`; };
  if (child.onLine) child.onLine(onOutLine, flushOut, () => { flushOut(); stdout.end(); });
  else {
    const outParser = createLineParser(onOutLine, undefined, Infinity);
    child.stdout!.on("data", (c: Buffer) => { outParser.push(c); flushOut(); })
      .on("end", () => { outParser.flush(); flushOut(); stdout.end(); });
  }
  return {
    stdin, stdout,
    get killed() { return child.killed; }, get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; },
    kill: (signal) => child.kill(signal),
    on: (e: "exit" | "error", l: (...args: any[]) => void) => { child.on(e, l); },
    once: (e: "exit" | "error", l: (...args: any[]) => void) => { child.once(e, l); },
    off: (e: "exit" | "error", l: (...args: any[]) => void) => { child.off(e, l); },
  } as SpawnedProcess;
}
