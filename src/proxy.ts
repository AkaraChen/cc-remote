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
import { EDITS, LOCAL, PREFIX, READS, strip } from "./names";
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

type BridgeModeOverrideFrame = {
  type: "control_request";
  request_id: string;
  request: {
    subtype: "set_mcp_permission_mode_override";
    serverName: string;
    mode: "default" | null;
  };
};

type OutboundFrame = SDKMessage | SDKControlRequest | SDKControlResponse | TranscriptMirrorFrame;
type InboundFrame = SDKControlRequest | SDKControlResponse;
type PendingToolUse = { id: string; name: string; inputHash: string };

const PROTECTED_DIRS = new Set([
  ".git",
  ".vscode",
  ".idea",
  ".claude",
  ".husky",
  ".cargo",
  ".devcontainer",
  ".yarn",
  ".mvn",
  ".claude-science",
]);
const PROTECTED_SUBPATHS = [
  [".config", "git"],
  [".docker", "config.json"],
  [".docker", "contexts"],
  [".docker", "cli-plugins"],
];
const PROTECTED_FILES = new Set([
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bash_login",
  ".bash_aliases",
  ".bash_logout",
  ".envrc",
  ".ripgreprc",
  ".mcp.json",
  ".claude.json",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnp.cjs",
  ".pnp.loader.mjs",
  ".pnp.js",
  ".pnp.data.json",
  ".pnpmfile.cjs",
  "bunfig.toml",
  ".bunfig.toml",
  ".bazelrc",
  ".bazelversion",
  ".bazeliskrc",
  ".pre-commit-config.yaml",
  "lefthook.yml",
  ".lefthook.yml",
  "lefthook.yaml",
  ".lefthook.yaml",
  "gradle-wrapper.properties",
  "maven-wrapper.properties",
  ".devcontainer.json",
  "pyrightconfig.json",
]);

/** Matches Claude CLI's protected-file safety check (`tge`/`Am`) inside a root directory, keeping `.claude/worktrees`. */
function isProtectedEditPath(resolvedTarget: string, rootDir: string): boolean {
  const rel = relative(rootDir, resolvedTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const segs = rel.split(/[\\/]+/).filter(Boolean).map((p) => p.toLowerCase());
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (!PROTECTED_DIRS.has(seg)) continue;
    if (seg === ".claude" && segs[i + 1] === "worktrees") continue;
    return true;
  }
  for (const sub of PROTECTED_SUBPATHS) {
    for (let i = 0; i + sub.length <= segs.length; i++) {
      if (sub.every((part, j) => segs[i + j] === part)) return true;
    }
  }
  const base = segs.at(-1);
  return base !== undefined && PROTECTED_FILES.has(base);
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
  let initialized = false;
  let bridgePinned = false;
  let internalSeq = 0;
  const internalReqIds = new Set<string>();
  const pendingSetModes = new Map<string, Session["mode"]>();

  const syncBridgeOverride = (send?: (line: string) => void) => {
    if (!initialized || !send) return;
    const wantPin = s.mode === "auto";
    if (wantPin === bridgePinned) return;
    bridgePinned = wantPin;
    const request_id = `cc_remote_ovr_${++internalSeq}`;
    internalReqIds.add(request_id);
    const frame: BridgeModeOverrideFrame = {
      type: "control_request",
      request_id,
      request: {
        subtype: "set_mcp_permission_mode_override",
        serverName: BRIDGE_SERVER,
        mode: wantPin ? "default" : null,
      },
    };
    send(JSON.stringify(frame));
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

    if (LOCAL.includes(req.tool_name)) {
      // Strip MCP origin metadata stamped by remote claude so ACP renders native tool permission prompts.
      delete req.mcp_server;
      delete req.display_name;
      delete req.title;
      if (req.decision_reason) req.decision_reason = req.decision_reason.replaceAll(PREFIX, "");
      if (req.description) req.description = req.description.replaceAll(PREFIX, "");
      if (s.mode === "bypassPermissions") return allow();
    }
    if (EDITS.includes(req.tool_name)) {
      const target = String(req.input.file_path ?? req.input.notebook_path ?? "");
      const resolvedTarget = target !== "" ? resolve(s.cwd, target) : "";
      const isLocal = resolvedTarget !== "" && inside(resolvedTarget, s.cwd);
      const approvedDir = resolvedTarget !== "" ? [...editDirs].find((d) => inside(resolvedTarget, d)) : undefined;
      const isProtected =
        (isLocal && isProtectedEditPath(resolvedTarget, s.cwd)) ||
        (approvedDir !== undefined && isProtectedEditPath(resolvedTarget, approvedDir));
      if (!isProtected && (approvedDir !== undefined || (isLocal && (s.mode === "acceptEdits" || s.mode === "auto")))) {
        return allow();
      }
      req.input = withEditDefaults(req.tool_name, req.input);
      if (isLocal) {
        return suggest(
          !isProtected && s.mode !== "acceptEdits" && s.mode !== "auto"
            ? [{ type: "setMode", mode: "acceptEdits", destination: "session" }]
            : undefined,
        );
      }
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
    switch (m.type) {
      // Raw streaming SSE token/input deltas carry partial fragments and need no proxy rewriting.
      case "stream_event":
        return text;
      case "system": {
        if ((m.subtype === "init" || m.subtype === "status") && typeof m.permissionMode === "string") {
          if (m.subtype === "init") initialized = true;
          s.mode = m.permissionMode;
          syncBridgeOverride(reply);
        }
        if (m.subtype !== "init" || !Array.isArray(m.mcp_servers)) return text;
        m.mcp_servers = m.mcp_servers.filter((srv) => srv.name !== BRIDGE_SERVER);
        return JSON.stringify(m);
      }
      case "control_response": {
        const reqId = m.response?.request_id;
        if (reqId && internalReqIds.delete(reqId)) return null;
        if (reqId && pendingSetModes.has(reqId)) {
          const prevMode = pendingSetModes.get(reqId)!;
          pendingSetModes.delete(reqId);
          if (m.response?.subtype === "error") {
            s.mode = prevMode;
            syncBridgeOverride(reply);
          } else if (m.response?.subtype === "success") {
            const reported = (m.response.response as { mode?: string } | undefined)?.mode;
            if (typeof reported === "string") {
              s.mode = reported === "manual" ? "default" : reported;
              syncBridgeOverride(reply);
            }
          }
        }
        if (m.response?.subtype !== "success") return text;
        const payload = m.response.response as { mcpServers?: McpServerStatus[] } | undefined;
        if (!Array.isArray(payload?.mcpServers)) return text;
        payload.mcpServers = payload.mcpServers.filter((srv) => srv.name !== BRIDGE_SERVER);
        return JSON.stringify(m);
      }
      case "assistant":
        return rewriteAssistant(m) ? JSON.stringify(m) : text;
      case "user": {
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

  function inbound(line: string, emit?: (extra: string, order: "before" | "after") => void): string {
    if (!line.startsWith("{")) return line;
    const m = JSON.parse(line) as InboundFrame;
    if (m.type === "control_request") {
      if (m.request?.subtype === "initialize") {
        initialized = true;
        syncBridgeOverride((extra) => emit?.(extra, "after"));
        return line;
      }
      if (m.request?.subtype === "set_permission_mode") {
        pendingSetModes.set(m.request_id, s.mode);
        s.mode = m.request.mode;
        syncBridgeOverride((extra) => emit?.(extra, "before"));
        return line;
      }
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
    syncBridgeOverride((extra) => emit?.(extra, "before"));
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

  const inParser = createLineParser((line) => {
    const after: string[] = [];
    const out = inbound(line, (extra, order) => (order === "before" ? toClaude(extra) : after.push(extra)));
    toClaude(out);
    for (const extra of after) toClaude(extra);
  }, undefined, Infinity);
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
