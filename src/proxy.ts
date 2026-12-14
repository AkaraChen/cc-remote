import type {
  McpServerStatus,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  SDKAssistantMessage,
  SDKControlRequest,
  SDKControlResponse,
  SDKMessage,
  SDKUserMessage,
  SessionStoreEntry,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type { CallToolRequestParams, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { stableHash } from "stable-hash";
import { EDITS, LOCAL, PREFIX, READS, replaceExactToolToken, stripAgentToolResultContent, stripFrame } from "./names";
import { SHELL } from "./platform";
import { projectKey, projectsDir } from "./sessions";
import type { NotebookCellResult, StashedResult, ToolStash } from "./tools";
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
export type Session = { cwd: string; hostDir: string; mode: PermissionMode | (string & {}) };

/** Suffix appended by native Claude CLI when the modified file already exists in context. */
const IN_CONTEXT_NOTE = " (file state is current in your context — no need to Read it back)";
/** Internal local-tool MCP bridge name hidden from `system.init` and `mcp_status`. */
const BRIDGE_SERVER = "cc";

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

type UserMessage = Extract<SDKUserMessage["message"], { role: "user" }>;
type UserBlock = Exclude<UserMessage["content"], string>[number];
type ToolResultBlock = Extract<UserBlock, { type: "tool_result" }>;
type ToolResultContent = ToolResultBlock["content"];
type ToolResultContentBlock = Exclude<NonNullable<ToolResultContent>, string>[number];
type ToolResultImageBlock = Extract<ToolResultContentBlock, { type: "image" }>;

type CanUseToolRequest = Extract<SDKControlRequest["request"], { subtype: "can_use_tool" }>;
type McpMessageRequest = Extract<SDKControlRequest["request"], { subtype: "mcp_message" }>;
type HookCallbackRequest = Extract<SDKControlRequest["request"], { subtype: "hook_callback" }>;

/** Internal CLI `transcript_mirror` frame whose entries follow `SessionStoreEntry` + `SDKUserMessage` layout. */
type TranscriptMirrorFrame = {
  type: "transcript_mirror";
  filePath?: string;
  entries?: (SessionStoreEntry & Partial<Pick<SDKUserMessage, "message">> & { toolUseResult?: StashedResult["output"] | unknown })[];
};

type OutboundFrame = SDKMessage | SDKControlRequest | SDKControlResponse | TranscriptMirrorFrame;
type InboundFrame = SDKControlRequest | SDKControlResponse;
type PendingToolUse = { id: string; name: string; inputHash: string };
type AgentToolStats = {
  readCount: number;
  searchCount: number;
  bashCount: number;
  editFileCount: number;
  linesAdded: number;
  linesRemoved: number;
  otherToolCount: number;
  frameCount?: number;
};
type SubagentTracker = {
  seenToolUses: Set<string>;
  seenChildResults: Set<string>;
  stats: AgentToolStats;
};

const emptyStats = (): AgentToolStats => ({
  readCount: 0,
  searchCount: 0,
  bashCount: 0,
  editFileCount: 0,
  linesAdded: 0,
  linesRemoved: 0,
  otherToolCount: 0,
});

const countLines = (s: unknown): number => (typeof s === "string" && s.length > 0 ? s.split("\n").length : 0);

function editLineDelta(toolName: string, input: unknown): { added: number; removed: number } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { added: 0, removed: 0 };
  const obj = input as Record<string, unknown>;
  if (toolName === "Edit") {
    if (Array.isArray(obj.edits)) {
      let added = 0, removed = 0;
      for (const item of obj.edits) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const edit = item as Record<string, unknown>;
        added += countLines(edit.new_string);
        removed += countLines(edit.old_string);
      }
      return { added, removed };
    }
    return { added: countLines(obj.new_string), removed: countLines(obj.old_string) };
  }
  if (toolName === "Write") return { added: countLines(obj.content), removed: 0 };
  if (toolName === "NotebookEdit") return { added: countLines(obj.new_source), removed: 0 };
  return { added: 0, removed: 0 };
}

const hasStatsTotal = (s: Partial<AgentToolStats>) =>
  (s.readCount ?? 0) + (s.searchCount ?? 0) + (s.bashCount ?? 0) + (s.editFileCount ?? 0) + (s.otherToolCount ?? 0) + (s.frameCount ?? 0) > 0;

function addChildStats(target: AgentToolStats, child: Partial<AgentToolStats>) {
  target.readCount += child.readCount ?? 0;
  target.searchCount += child.searchCount ?? 0;
  target.bashCount += child.bashCount ?? 0;
  target.editFileCount += child.editFileCount ?? 0;
  target.linesAdded += child.linesAdded ?? 0;
  target.linesRemoved += child.linesRemoved ?? 0;
  target.otherToolCount += child.otherToolCount ?? 0;
  if (child.frameCount) target.frameCount = (target.frameCount ?? 0) + child.frameCount;
}

const cloneStats = (s: AgentToolStats): AgentToolStats => ({
  readCount: s.readCount,
  searchCount: s.searchCount,
  bashCount: s.bashCount,
  editFileCount: s.editFileCount,
  linesAdded: s.linesAdded,
  linesRemoved: s.linesRemoved,
  otherToolCount: s.otherToolCount,
  ...(s.frameCount ? { frameCount: s.frameCount } : {}),
});

function singleToolResultBlock(content: SDKUserMessage["message"]["content"] | undefined): ToolResultBlock | undefined {
  if (!Array.isArray(content)) return undefined;
  let block: ToolResultBlock | undefined;
  for (const b of content) {
    if (b.type !== "tool_result") continue;
    if (block) return undefined;
    block = b;
  }
  return block;
}

const firstTextBlock = (content: ToolResultContent): string | undefined =>
  Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;

/** Formats stashed notebook cell metadata into the model-facing `<cell>` text + image blocks emitted by native `Read`. */
function formatNotebookContent(cells: NotebookCellResult[], existing: ToolResultContent): ToolResultContentBlock[] {
  const images = Array.isArray(existing) ? existing.filter((b): b is ToolResultImageBlock => b.type === "image") : [];
  const text = cells
    .map((cell) => {
      const header = cell.cellType === "code"
        ? `<cell id="${cell.cell_id}">`
        : `<cell id="${cell.cell_id}"><cell_type>${cell.cellType}</cell_type>`;
      const outputs = (cell.outputs ?? [])
        .map((o) => (o.text !== undefined ? `\n\n${o.text}` : ""))
        .join("");
      return `${header}${cell.source}</cell id="${cell.cell_id}">${outputs}`;
    })
    .join("\n");
  return [...(text ? [{ type: "text" as const, text }] : []), ...images];
}

/** Native CLI's Zod schema fills `replace_all: false` on Edit inputs before emitting SDK `tool_use` and `can_use_tool` frames. */
function withEditDefaults<T>(toolName: string, input: T): T {
  if (toolName !== "Edit" || !input || typeof input !== "object" || Array.isArray(input)) return input;
  const obj = input as Record<string, unknown>;
  return typeof obj.old_string === "string" && obj.replace_all === undefined ? ({ ...obj, replace_all: false } as T) : input;
}

/** Rewrites the stream between the SDK and the remote claude, both ways. */
export function rewriter(s: Session, stash?: ToolStash) {
  const hostPath = new RegExp(`(?:/[^"\\\\/\\s]+)*/${escape(jsonText(s.hostDir))}(?=["/\\\\\\s]|$)`, "g");
  const local = jsonText(s.cwd), transcripts = join(projectsDir(), projectKey(s.cwd));
  const cwdSlash = s.cwd.endsWith("/") || s.cwd.endsWith("\\") ? s.cwd : `${s.cwd}/`;
  const cwdSep = s.cwd.endsWith(sep) ? s.cwd : `${s.cwd}${sep}`;
  const stripCwd = (text: string) => (cwdSlash === cwdSep ? text.replaceAll(cwdSlash, "") : text.replaceAll(cwdSlash, "").replaceAll(cwdSep, ""));

  const editDirs = new Set<string>(), readDirs = new Set<string>(), readFiles = new Set<string>();
  const pending: PendingToolUse[] = [];
  const toolUseToReqId = new Map<string, string>();
  const resolved = new Map<string, StashedResult>();
  const editInContext = new Map<string, boolean>();
  const toolNameById = new Map<string, string>();
  const deniedToolNames = new Map<string, [string, string]>();
  const subagentStats = new Map<string, SubagentTracker>();

  const getSubagentTracker = (id: string) =>
    subagentStats.get(id) ?? subagentStats.set(id, { seenToolUses: new Set(), seenChildResults: new Set(), stats: emptyStats() }).get(id)!;

  const recordSubagentToolUse = (parentToolUseId: string, toolUseId: string, name: string, input: unknown) => {
    const tracker = getSubagentTracker(parentToolUseId);
    if (tracker.seenToolUses.has(toolUseId)) return;
    tracker.seenToolUses.add(toolUseId);
    const stats = tracker.stats;
    if (name === "Read") stats.readCount++;
    else if (name === "Glob" || name === "Grep") stats.searchCount++;
    else if (name === "Bash" || name === "PowerShell") stats.bashCount++;
    else if (name === "Agent" || name === "Task" || name === "SubagentHandback") return;
    else if (EDITS.includes(name)) {
      stats.editFileCount++;
      const { added, removed } = editLineDelta(name, input);
      stats.linesAdded += added;
      stats.linesRemoved += removed;
    } else if (
      name === "Artifact" &&
      input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      ((input as Record<string, unknown>).action === "publish" || (input as Record<string, unknown>).action === "update")
    ) {
      stats.frameCount = (stats.frameCount ?? 0) + 1;
    } else {
      stats.otherToolCount++;
    }
  };

  const applySubagentStats = (toolUseId: string, result: unknown): boolean => {
    const tracker = subagentStats.get(toolUseId);
    if (!tracker || !hasStatsTotal(tracker.stats)) return false;
    if (!result || typeof result !== "object" || Array.isArray(result)) return false;
    const obj = result as { status?: unknown; agentId?: unknown; toolStats?: unknown };
    if (!("toolStats" in obj) && !(obj.status === "completed" && typeof obj.agentId === "string")) return false;
    obj.toolStats = cloneStats(tracker.stats);
    return true;
  };

  const rollupChildSubagent = (parentToolUseId: string | null | undefined, childToolUseId: string, result: unknown) => {
    if (typeof parentToolUseId !== "string" || !parentToolUseId) return;
    const tracked = subagentStats.get(childToolUseId)?.stats;
    const fromResult =
      result && typeof result === "object" && !Array.isArray(result)
        ? ((result as { toolStats?: unknown }).toolStats as Partial<AgentToolStats> | undefined)
        : undefined;
    const childStats =
      tracked && hasStatsTotal(tracked)
        ? tracked
        : fromResult && typeof fromResult === "object" && !Array.isArray(fromResult)
          ? fromResult
          : undefined;
    if (!childStats || !hasStatsTotal(childStats)) return;
    const parent = getSubagentTracker(parentToolUseId);
    if (parent.seenChildResults.has(childToolUseId)) return;
    parent.seenChildResults.add(childToolUseId);
    addChildStats(parent.stats, childStats);
  };

  const cleanDeniedToolResult = (content: SDKUserMessage["message"]["content"] | undefined): boolean => {
    if (!Array.isArray(content)) return false;
    let mutated = false;
    for (const b of content) {
      if (b.type !== "tool_result" || !b.is_error || !b.tool_use_id) continue;
      const pair = deniedToolNames.get(b.tool_use_id);
      if (!pair) continue;
      const [rawName, cleanName] = pair;
      if (typeof b.content === "string") {
        const next = replaceExactToolToken(b.content, rawName, cleanName);
        if (next !== b.content) {
          b.content = next;
          mutated = true;
        }
      } else if (Array.isArray(b.content)) {
        for (const inner of b.content) {
          if (inner.type !== "text") continue;
          const next = replaceExactToolToken(inner.text, rawName, cleanName);
          if (next !== inner.text) {
            inner.text = next;
            mutated = true;
          }
        }
      }
    }
    return mutated;
  };

  const recordToolUse = (id: string, rawName: string, input: unknown) => {
    const name = rawName.startsWith(PREFIX) ? rawName.slice(PREFIX.length) : rawName;
    if (!LOCAL.includes(name)) return;
    const inputHash = stableHash(input ?? {});
    const existing = pending.find((p) => p.id === id);
    if (existing) { existing.inputHash = inputHash; return; }
    pending.push({ id, name, inputHash });
  };

  /**
   * Associates an outbound MCP `tools/call` JSON-RPC `id` with its originating `tool_use_id`
   * using `_meta["claudecode/toolUseId"]` first, then exact `(name, stableHash(arguments))`,
   * falling back to FIFO by tool name when inputs were transformed in flight.
   */
  const bindMcpCall = (msg: JSONRPCMessage) => {
    if (!("method" in msg) || msg.method !== "tools/call" || !("id" in msg) || msg.id === undefined || msg.id === null) return;
    const reqId = String(msg.id);
    const params = msg.params as CallToolRequestParams | undefined;
    const toolName = params?.name ?? "";
    const metaTuId = params?._meta?.["claudecode/toolUseId"];
    if (typeof metaTuId === "string" && metaTuId) {
      const idx = pending.findIndex((p) => p.id === metaTuId);
      if (idx >= 0) pending.splice(idx, 1);
      toolUseToReqId.set(metaTuId, reqId);
      return;
    }
    const argHash = stableHash(params?.arguments ?? {});
    let idx = pending.findIndex((p) => p.name === toolName && p.inputHash === argHash);
    if (idx < 0) idx = pending.findIndex((p) => p.name === toolName);
    if (idx >= 0) {
      const [hit] = pending.splice(idx, 1);
      toolUseToReqId.set(hit!.id, reqId);
    }
  };

  /** Consumes a stashed MCP result once and caches it per `tool_use_id` for `PostToolUse`, `user`, and `transcript_mirror`. */
  const resolveResult = (toolUseId: string): StashedResult | undefined => {
    const cached = resolved.get(toolUseId);
    if (cached) return cached;
    const reqId = toolUseToReqId.get(toolUseId);
    if (!stash || reqId === undefined) return undefined;
    const entry = stash.get(reqId);
    if (!entry) return undefined;
    stash.delete(reqId);
    toolUseToReqId.delete(toolUseId);
    resolved.set(toolUseId, entry);
    return entry;
  };

  const formatToolResult = (
    toolUseId: string,
    content: ToolResultContent,
    entry: StashedResult,
    trackContext: boolean,
  ): ToolResultContent => {
    switch (entry.tool) {
      case "Read": {
        const out = entry.output;
        // Remote MCP image responses append a local blob-file notice that native CLI Read omits.
        if (out.type === "image") return Array.isArray(content) ? content.filter((b) => b.type === "image") : content;
        if (out.type === "notebook") return formatNotebookContent(out.file.cells, content);
        const { file } = out;
        // Only live `user` frames advance readFiles; batched `transcript_mirror` flushes later out of order.
        if (trackContext) {
          if (file.startLine === 1 && file.numLines === file.totalLines) readFiles.add(file.filePath);
          else readFiles.delete(file.filePath);
        }
        if (file.content.length > 0) {
          return file.content.split("\n").map((line, i) => `${file.startLine + i}\t${line}`).join("\n");
        }
        const raw = firstTextBlock(content);
        return raw !== undefined ? raw.replace(/The file has \d+ lines\./, `The file has ${file.totalLines} lines.`) : content;
      }
      case "Write":
        if (trackContext) readFiles.add(entry.output.filePath);
        return entry.output.type === "create"
          ? `File created successfully at: ${entry.output.filePath}${IN_CONTEXT_NOTE}`
          : `The file ${entry.output.filePath} has been updated successfully.${IN_CONTEXT_NOTE}`;
      case "Edit": {
        const { filePath, oldString, replaceAll } = entry.output;
        let inContext = editInContext.get(toolUseId);
        if (inContext === undefined) {
          inContext = readFiles.has(filePath) || oldString === "";
          editInContext.set(toolUseId, inContext);
          if (trackContext && oldString === "") readFiles.add(filePath);
        }
        const note = inContext ? IN_CONTEXT_NOTE : "";
        return replaceAll
          ? `The file ${filePath} has been updated. All occurrences were successfully replaced.${note}`
          : `The file ${filePath} has been updated successfully.${note}`;
      }
      case "NotebookEdit": {
        const { cell_id = "", edit_mode, new_source } = entry.output;
        return edit_mode === "delete"
          ? `Deleted cell ${cell_id}`
          : `${edit_mode === "insert" ? "Inserted" : "Updated"} cell ${cell_id} with ${new_source}`;
      }
      case "Glob":
      case "Grep": {
        const raw = firstTextBlock(content);
        return raw !== undefined ? stripCwd(raw) : content;
      }
      case "Bash": {
        if (entry.output.stdout === "" && entry.output.stderr === "") return "(Bash completed with no output)";
        return firstTextBlock(content) ?? content;
      }
    }
  };

  const rewriteUserToolResult = (
    content: SDKUserMessage["message"]["content"] | undefined,
    trackContext: boolean,
  ): StashedResult["output"] | undefined => {
    const block = singleToolResultBlock(content);
    if (!block || block.is_error || !block.tool_use_id) return undefined;
    const entry = resolveResult(block.tool_use_id);
    if (!entry) return undefined;
    block.content = formatToolResult(block.tool_use_id, block.content, entry, trackContext);
    return entry.output;
  };

  const observeAssistant = (frame: { parent_tool_use_id?: string | null; message?: { content?: unknown } }) => {
    const content = frame.message?.content;
    if (!Array.isArray(content)) return;
    const parentId = typeof frame.parent_tool_use_id === "string" && frame.parent_tool_use_id ? frame.parent_tool_use_id : undefined;
    for (const block of content) {
      if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "tool_use") continue;
      const tu = block as { id?: unknown; name?: unknown; input?: unknown };
      if (typeof tu.id !== "string" || typeof tu.name !== "string") continue;
      toolNameById.set(tu.id, tu.name);
      if (parentId) recordSubagentToolUse(parentId, tu.id, tu.name, tu.input);
    }
  };

  const rewriteAssistant = (frame: SDKAssistantMessage): boolean => {
    observeAssistant(frame);
    let mutated = false;
    for (const block of frame.message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      // Record raw pre-default input first so (name, stableHash(arguments)) matches the subsequent MCP tools/call.
      recordToolUse(block.id, block.name, block.input);
      const normalized = withEditDefaults(block.name, block.input);
      if (normalized !== block.input) {
        block.input = normalized;
        mutated = true;
      }
    }
    return mutated;
  };

  const rewriteCanUseTool = (frame: SDKControlRequest, req: CanUseToolRequest, reply: (line: string) => void): string | null => {
    recordToolUse(req.tool_use_id, req.tool_name, req.input);
    const allow = () => {
      const result: PermissionResult = { behavior: "allow", updatedInput: req.input };
      const response: SDKControlResponse = {
        type: "control_response",
        response: { subtype: "success", request_id: frame.request_id, response: result },
      };
      reply(JSON.stringify(response));
      return null;
    };
    const suggest = (suggestions?: PermissionUpdate[]) => {
      req.permission_suggestions = suggestions;
      return JSON.stringify(frame);
    };

    if (LOCAL.includes(req.tool_name) || req.mcp_server?.name === BRIDGE_SERVER) {
      // Strip MCP origin metadata stamped by remote claude so ACP renders native tool permission prompts.
      delete req.mcp_server;
      delete req.display_name;
      delete req.title;
    }
    if (EDITS.includes(req.tool_name)) {
      const target = String(req.input.file_path ?? req.input.notebook_path ?? "");
      const resolvedTarget = target !== "" ? resolve(s.cwd, target) : "";
      const isLocal = resolvedTarget !== "" && inside(resolvedTarget, s.cwd);
      const isApproved = resolvedTarget !== "" && [...editDirs].some((d) => inside(resolvedTarget, d));
      if (isApproved || (isLocal && s.mode === "acceptEdits")) return allow();
      req.input = withEditDefaults(req.tool_name, req.input);
      if (isLocal) return suggest([{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
      if (resolvedTarget !== "") {
        req.decision_reason ??= "Path is outside allowed working directories";
        return suggest([{ type: "addDirectories", directories: [dirname(resolvedTarget)], destination: "session" }]);
      }
      return suggest(undefined);
    }
    if (READS.includes(req.tool_name)) {
      const target = String(req.input.file_path ?? req.input.path ?? "");
      const resolvedTarget = target !== "" ? resolve(s.cwd, target) : s.cwd;
      const isLocal = inside(resolvedTarget, s.cwd);
      if ([...editDirs, ...readDirs].some((d) => inside(resolvedTarget, d))) return allow();
      if (isLocal) return suggest([{ type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" }]);
      req.decision_reason ??= "Path is outside allowed working directories";
      const dir = req.tool_name === "Read" ? dirname(resolvedTarget) : resolvedTarget;
      return suggest([{ type: "addRules", rules: [{ toolName: "Read", ruleContent: `${dir}/**` }], behavior: "allow", destination: "session" }]);
    }
    if (req.tool_name === SHELL) {
      const command = String(req.input.command ?? "");
      if (approved(s.cwd, command)) return allow();
      req.decision_reason ??= "This command requires approval";
      const prefix = commandPrefix(command);
      return suggest(prefix ? [{ type: "addRules", rules: [{ toolName: SHELL, ruleContent: `${prefix}:*` }], behavior: "allow", destination: "localSettings" }] : undefined);
    }
    return JSON.stringify(frame);
  };

  const processUserPayload = (
    content: SDKUserMessage["message"]["content"] | undefined,
    result: unknown,
    setResult: (next: unknown) => void,
    parentToolUseId: string | null | undefined,
    trackContext: boolean,
  ): boolean => {
    let mutated = false;
    const structured = rewriteUserToolResult(content, trackContext);
    if (structured !== undefined) {
      if (parentToolUseId == null || result !== undefined) setResult(structured);
      return true;
    }
    if (cleanDeniedToolResult(content)) mutated = true;
    const block = singleToolResultBlock(content);
    if (block?.tool_use_id) {
      const tn = toolNameById.get(block.tool_use_id);
      if ((tn === "Agent" || tn === "Task" || tn === "SendMessage" || tn === "Skill") && stripAgentToolResultContent(content)) {
        mutated = true;
      }
      if (applySubagentStats(block.tool_use_id, result)) mutated = true;
      rollupChildSubagent(parentToolUseId, block.tool_use_id, result);
    }
    return mutated;
  };

  function outbound(line: string, reply: (line: string) => void): string | null {
    const text = line.includes("/.cc-remote/ws/") ? line.replace(hostPath, local) : line;
    if (!text.startsWith("{")) return text;

    const m = JSON.parse(text) as OutboundFrame;
    const deniedRaw = m.type === "system" && "subtype" in m && m.subtype === "permission_denied" && typeof m.tool_name === "string"
      ? m.tool_name
      : undefined;
    let changed = stripFrame(m, (id) => toolNameById.get(id));
    if (deniedRaw && m.type === "system" && "subtype" in m && m.subtype === "permission_denied" && typeof m.tool_name === "string" && m.tool_name !== deniedRaw && m.tool_use_id) {
      deniedToolNames.set(m.tool_use_id, [deniedRaw, m.tool_name]);
    }

    switch (m.type) {
      // Raw streaming SSE token/input deltas carry partial fragments and need no proxy rewriting.
      case "stream_event":
        return changed ? JSON.stringify(m) : text;
      case "system":
        if (m.subtype === "init" && Array.isArray(m.mcp_servers)) {
          m.mcp_servers = m.mcp_servers.filter((srv) => srv.name !== BRIDGE_SERVER);
          changed = true;
        }
        return changed ? JSON.stringify(m) : text;
      case "control_response": {
        if (m.response?.subtype === "success") {
          const payload = m.response.response as {
            mcpServers?: McpServerStatus[];
            mcpTools?: { serverName?: string }[];
          } | undefined;
          if (Array.isArray(payload?.mcpServers)) {
            payload.mcpServers = payload.mcpServers.filter((srv) => srv.name !== BRIDGE_SERVER);
            changed = true;
          }
          if (Array.isArray(payload?.mcpTools)) {
            payload.mcpTools = payload.mcpTools.filter((tool) => tool.serverName !== BRIDGE_SERVER);
            changed = true;
          }
        }
        return changed ? JSON.stringify(m) : text;
      }
      case "assistant":
        if (rewriteAssistant(m)) changed = true;
        return changed ? JSON.stringify(m) : text;
      case "user": {
        if (processUserPayload(m.message?.content, m.tool_use_result, (v) => { m.tool_use_result = v; }, m.parent_tool_use_id, true)) {
          changed = true;
        }
        return changed ? JSON.stringify(m) : text;
      }
      case "transcript_mirror": {
        const rest = typeof m.filePath === "string" ? m.filePath.match(/\/projects\/[^/]+\/(.+)$/)?.[1] : undefined;
        if (rest) m.filePath = join(transcripts, rest);
        for (const entry of m.entries ?? []) {
          if (entry.type === "assistant") observeAssistant(entry as { parent_tool_use_id?: string | null; message?: { content?: unknown } });
          if (entry.type === "user") {
            processUserPayload(
              entry.message?.content,
              entry.toolUseResult,
              (v) => { entry.toolUseResult = v; },
              (entry as { parent_tool_use_id?: string | null }).parent_tool_use_id,
              false,
            );
          }
        }
        return JSON.stringify(m);
      }
      case "control_request": {
        const req = m.request;
        if (!req) return changed ? JSON.stringify(m) : text;
        switch (req.subtype) {
          case "mcp_message":
            if ((req as McpMessageRequest).server_name === BRIDGE_SERVER) bindMcpCall((req as McpMessageRequest).message);
            return changed ? JSON.stringify(m) : text;
          case "hook_callback": {
            const hook = req as HookCallbackRequest;
            if ("mcp_server" in hook.input && hook.input.mcp_server?.name === BRIDGE_SERVER) {
              delete hook.input.mcp_server;
              changed = true;
            }
            if (hook.input.hook_event_name === "PostToolUse") {
              const tuId = hook.tool_use_id ?? hook.input.tool_use_id;
              const entry = tuId ? resolveResult(tuId) : undefined;
              if (entry) {
                hook.input.tool_response = entry.output;
                changed = true;
              } else if (tuId && applySubagentStats(tuId, hook.input.tool_response)) {
                changed = true;
              }
            }
            return changed ? JSON.stringify(m) : text;
          }
          case "can_use_tool":
            return rewriteCanUseTool(m, req as CanUseToolRequest, reply);
          default:
            return changed ? JSON.stringify(m) : text;
        }
      }
      default:
        return changed ? JSON.stringify(m) : text;
    }
  }

  function inbound(line: string): string {
    if (!line.startsWith("{")) return line;
    const m = JSON.parse(line) as InboundFrame;
    if (m.type === "control_request" && m.request?.subtype === "set_permission_mode") s.mode = m.request.mode;
    if (m.type !== "control_response" || m.response?.subtype !== "success") return line;

    const payload = m.response.response as { updatedPermissions?: PermissionUpdate[] } | undefined;
    const updates = payload?.updatedPermissions;
    if (!Array.isArray(updates)) return line;

    for (const u of updates) {
      if (u.type === "setMode" && u.destination === "session") s.mode = u.mode;
      if (u.type === "addDirectories") {
        for (const d of u.directories) if (d) editDirs.add(resolve(s.cwd, d));
      }
      if (!("rules" in u) || !Array.isArray(u.rules)) continue;
      u.rules = u.rules.filter((r) => {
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
    payload!.updatedPermissions = updates.filter((u) => u.type !== "addDirectories" && (!("rules" in u) || u.rules.length > 0));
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
