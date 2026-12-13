import type {
  McpServerStatus,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  SDKAssistantMessage,
  SDKControlRequest,
  SDKControlResponse,
  SDKMessage,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKUserMessage,
  SessionStoreEntry,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type { CallToolRequestParams, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { stableHash } from "stable-hash";
import { EDITS, LOCAL, PREFIX, READS, strip } from "./names";
import { SHELL } from "./platform";
import { projectKey, projectsDir } from "./sessions";
import type { NotebookCellResult, ShellTaskBridge, ShellTaskStatus, StashedResult, TaskOutputSnapshot, ToolStash } from "./tools";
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
/** Synthetic task ID prefix for foreground local shell executions tracked by {@link rewriter}. */
const LOCAL_TASK_PREFIX = "cc-local-bash-";
const EMPTY_TASK_OUTPUT: TaskOutputSnapshot = { output: "", total_bytes: 0, truncated: false };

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
export function rewriter(s: Session, stash?: ToolStash, shellTasks?: ShellTaskBridge, emitToSdk?: (line: string) => void) {
  const hostPath = new RegExp(`(?:/[^"\\\\/\\s]+)*/${escape(jsonText(s.hostDir))}(?=["/\\\\\\s]|$)`, "g");
  const local = jsonText(s.cwd), transcripts = join(projectsDir(), projectKey(s.cwd));
  const cwdSlash = s.cwd.endsWith("/") || s.cwd.endsWith("\\") ? s.cwd : `${s.cwd}/`;
  const cwdSep = s.cwd.endsWith(sep) ? s.cwd : `${s.cwd}${sep}`;
  const stripCwd = (text: string) => (cwdSlash === cwdSep ? text.replaceAll(cwdSlash, "") : text.replaceAll(cwdSlash, "").replaceAll(cwdSep, ""));

  const editDirs = new Set<string>(), readDirs = new Set<string>(), readFiles = new Set<string>();
  const pending: PendingToolUse[] = [];
  const toolUseToReqId = new Map<string, string>();
  const reqIdToToolUse = new Map<string, string>();
  const toolUseParent = new Map<string, string>();
  const agentToolUseToTaskId = new Map<string, string>();
  const activeTasks = new Map<string, { toolUseId: string; description: string; readOutput: () => TaskOutputSnapshot }>();
  const reqIdToTaskId = new Map<string, string>();
  const resolved = new Map<string, StashedResult>();
  const editInContext = new Map<string, boolean>();
  let sessionId = "";
  let localTaskSeq = 0;

  const recordToolUse = (id: string, rawName: string, input: unknown, parentToolUseId?: string | null) => {
    const name = rawName.startsWith(PREFIX) ? rawName.slice(PREFIX.length) : rawName;
    if (!LOCAL.includes(name)) return;
    if (parentToolUseId) toolUseParent.set(id, parentToolUseId);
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
    let toolUseId: string | undefined;
    if (typeof metaTuId === "string" && metaTuId) {
      const idx = pending.findIndex((p) => p.id === metaTuId);
      if (idx >= 0) pending.splice(idx, 1);
      toolUseId = metaTuId;
    } else {
      const argHash = stableHash(params?.arguments ?? {});
      let idx = pending.findIndex((p) => p.name === toolName && p.inputHash === argHash);
      if (idx < 0) idx = pending.findIndex((p) => p.name === toolName);
      if (idx >= 0) {
        const [hit] = pending.splice(idx, 1);
        toolUseId = hit!.id;
      }
    }
    if (!toolUseId) return;
    toolUseToReqId.set(toolUseId, reqId);
    if (toolName === SHELL) reqIdToToolUse.set(reqId, toolUseId);
  };

  shellTasks?.bind({
    onStart: (reqId, description, readOutput) => {
      const toolUseId = reqIdToToolUse.get(reqId);
      if (!toolUseId || !emitToSdk) return;
      const parentToolUseId = toolUseParent.get(toolUseId);
      const parentTaskId = parentToolUseId ? agentToolUseToTaskId.get(parentToolUseId) : undefined;
      if (parentToolUseId && !parentTaskId) return;
      const taskId = `${LOCAL_TASK_PREFIX}${++localTaskSeq}-${randomUUID().slice(0, 8)}`;
      activeTasks.set(taskId, { toolUseId, description, readOutput });
      reqIdToTaskId.set(reqId, taskId);
      const started: SDKTaskStartedMessage = {
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        tool_use_id: toolUseId,
        description,
        is_backgrounded: false,
        task_type: "local_bash",
        ...(parentTaskId ? { parent_task_id: parentTaskId } : {}),
        uuid: randomUUID(),
        session_id: sessionId,
      };
      emitToSdk(JSON.stringify(started));
    },
    onFinish: (reqId, status: ShellTaskStatus, durationMs) => {
      reqIdToToolUse.delete(reqId);
      const taskId = reqIdToTaskId.get(reqId);
      if (!taskId) return;
      reqIdToTaskId.delete(reqId);
      const task = activeTasks.get(taskId);
      activeTasks.delete(taskId);
      if (task) toolUseParent.delete(task.toolUseId);
      if (!task || !emitToSdk) return;
      const done: SDKTaskNotificationMessage = {
        type: "system",
        subtype: "task_notification",
        task_id: taskId,
        tool_use_id: task.toolUseId,
        status,
        output_file: "",
        summary: task.description,
        duration_ms: durationMs,
        uuid: randomUUID(),
        session_id: sessionId,
      };
      emitToSdk(JSON.stringify(done));
    },
  });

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
    reqIdToToolUse.delete(reqId);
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
    if (!Array.isArray(content)) return undefined;
    let block: ToolResultBlock | undefined;
    for (const b of content) {
      if (b.type !== "tool_result") continue;
      if (block) return undefined;
      block = b;
    }
    if (!block || block.is_error || !block.tool_use_id) return undefined;
    const entry = resolveResult(block.tool_use_id);
    if (!entry) return undefined;
    block.content = formatToolResult(block.tool_use_id, block.content, entry, trackContext);
    return entry.output;
  };

  const rewriteAssistant = (frame: SDKAssistantMessage): boolean => {
    let mutated = false;
    for (const block of frame.message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      // Record raw pre-default input first so (name, stableHash(arguments)) matches the subsequent MCP tools/call.
      recordToolUse(block.id, block.name, block.input, frame.parent_tool_use_id);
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

    if (LOCAL.includes(req.tool_name)) {
      // Strip MCP origin metadata stamped by remote claude so ACP renders native tool permission prompts.
      delete req.mcp_server;
      delete req.display_name;
      delete req.title;
      if (req.decision_reason) req.decision_reason = req.decision_reason.replaceAll(PREFIX, "");
      if (req.description) req.description = req.description.replaceAll(PREFIX, "");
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

  function outbound(line: string, reply: (line: string) => void): string | null {
    let text = strip(line);
    if (text.includes("/.cc-remote/ws/")) text = text.replace(hostPath, local);
    if (!text.startsWith("{")) return text;

    const m = JSON.parse(text) as OutboundFrame;
    if ("session_id" in m && typeof m.session_id === "string" && m.session_id) sessionId = m.session_id;
    switch (m.type) {
      // Raw streaming SSE token/input deltas carry partial fragments and need no proxy rewriting.
      case "stream_event":
        return text;
      case "system":
        if (m.subtype === "task_started" && m.tool_use_id && m.task_id) {
          agentToolUseToTaskId.set(m.tool_use_id, m.task_id);
          return text;
        }
        if (m.subtype !== "init" || !Array.isArray(m.mcp_servers)) return text;
        m.mcp_servers = m.mcp_servers.filter((srv) => srv.name !== BRIDGE_SERVER);
        return JSON.stringify(m);
      case "control_response": {
        if (m.response?.subtype !== "success") return text;
        const payload = m.response.response as { mcpServers?: McpServerStatus[] } | undefined;
        if (!Array.isArray(payload?.mcpServers)) return text;
        payload.mcpServers = payload.mcpServers.filter((srv) => srv.name !== BRIDGE_SERVER);
        return JSON.stringify(m);
      }
      case "assistant":
        return rewriteAssistant(m) ? JSON.stringify(m) : text;
      case "user": {
        if (Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b.type === "tool_result" && b.tool_use_id) {
              toolUseParent.delete(b.tool_use_id);
              const reqId = toolUseToReqId.get(b.tool_use_id);
              if (reqId !== undefined && !reqIdToTaskId.has(reqId)) reqIdToToolUse.delete(reqId);
            }
          }
        }
        const structured = rewriteUserToolResult(m.message?.content, true);
        if (structured === undefined) return text;
        m.tool_use_result = structured;
        return JSON.stringify(m);
      }
      case "transcript_mirror": {
        const rest = typeof m.filePath === "string" ? m.filePath.match(/\/projects\/[^/]+\/(.+)$/)?.[1] : undefined;
        if (rest) m.filePath = join(transcripts, rest);
        for (const entry of m.entries ?? []) {
          const structured = rewriteUserToolResult(entry.message?.content, false);
          if (structured !== undefined) entry.toolUseResult = structured;
        }
        return JSON.stringify(m);
      }
      case "control_request": {
        const req = m.request;
        if (!req) return text;
        switch (req.subtype) {
          case "mcp_message":
            if ((req as McpMessageRequest).server_name === BRIDGE_SERVER) bindMcpCall((req as McpMessageRequest).message);
            return text;
          case "hook_callback": {
            const hook = req as HookCallbackRequest;
            let changed = false;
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
              }
            }
            return changed ? JSON.stringify(m) : text;
          }
          case "can_use_tool":
            return rewriteCanUseTool(m, req as CanUseToolRequest, reply);
          default:
            return text;
        }
      }
      default:
        return text;
    }
  }

  function inbound(line: string): string;
  function inbound(line: string, reply: (line: string) => void): string | null;
  function inbound(line: string, reply?: (line: string) => void): string | null {
    if (!line.startsWith("{")) return line;
    const m = JSON.parse(line) as InboundFrame;
    if (m.type === "control_request" && m.request?.subtype === "set_permission_mode") s.mode = m.request.mode;
    if (m.type === "control_request" && m.request?.subtype === "get_task_output" && reply) {
      const taskId = m.request.task_id;
      if (activeTasks.has(taskId) || taskId.startsWith(LOCAL_TASK_PREFIX)) {
        const payload = activeTasks.get(taskId)?.readOutput() ?? EMPTY_TASK_OUTPUT;
        reply(JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: m.request_id, response: payload },
        }));
        return null;
      }
      return line;
    }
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
export function proxy(child: SpawnLike, s: Session, stash?: ToolStash, shellTasks?: ShellTaskBridge): SpawnedProcess {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const toClaude = child.sendLine ?? ((line: string) => { if (child.stdin!.writable) child.stdin!.write(`${line}\n`); });
  child.stdin!.on("error", () => {});

  let outBuf = "";
  let stdoutEnded = false;
  const flushOut = () => { if (outBuf && !stdoutEnded) { stdout.write(outBuf); outBuf = ""; } };
  const emitToSdk = (line: string) => {
    if (stdoutEnded) return;
    flushOut();
    stdout.write(`${line}\n`);
  };
  const endOut = () => {
    if (stdoutEnded) return;
    flushOut();
    stdoutEnded = true;
    shellTasks?.bind(undefined);
    stdout.end();
  };

  const { outbound, inbound } = rewriter(s, stash, shellTasks, emitToSdk);
  const inParser = createLineParser((line) => {
    const next = inbound(line, emitToSdk);
    if (next !== null) toClaude(next);
  }, undefined, Infinity);
  stdin.on("data", inParser.push).on("end", () => { inParser.flush(); if (!child.sendLine) child.stdin!.end(); });

  const onOutLine = (line: string) => { const out = outbound(line, toClaude); if (out !== null) outBuf += `${out}\n`; };
  if (child.onLine) child.onLine(onOutLine, flushOut, endOut);
  else {
    const outParser = createLineParser(onOutLine, undefined, Infinity);
    child.stdout!.on("data", (c: Buffer) => { outParser.push(c); flushOut(); })
      .on("end", () => { outParser.flush(); endOut(); });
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
