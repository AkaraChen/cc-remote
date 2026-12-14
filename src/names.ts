import { SHELL } from "./platform";

const FILES = ["Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"];
const SHELLS = ["Bash", "PowerShell"];
const BRIDGED = new Set([...FILES, ...SHELLS]);
const AGENT_RESULT_TOOLS = new Set(["Agent", "Task", "SendMessage", "Skill"]);

export const LOCAL = [...FILES, SHELL];
export const READS = ["Read", "Glob", "Grep"];
export const EDITS = ["Write", "Edit", "NotebookEdit"];
export const REMOVED = [...FILES, ...SHELLS, "LSP", "Monitor", "EnterWorktree", "ExitWorktree"];
export const PREFIX = "mcp__cc__";

const TOOLS_USED_OPEN = "<tools-used-before-summary>";
const TOOLS_USED_CLOSE = "</tools-used-before-summary>";

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isWordChar = (ch: string) => (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";

/** Strips the internal `mcp__cc__` bridge prefix when `name` identifies one of the bridged local tools. */
export function unprefix(name: string): string {
  if (!name.startsWith(PREFIX)) return name;
  const bare = name.slice(PREFIX.length);
  return BRIDGED.has(bare) ? bare : name;
}

/** Replaces whole-token occurrences of a bridged tool name inside a single parsed protocol string field. */
export function replaceExactToolToken(text: string, token: string, replacement: string): string {
  if (!token || token === replacement || !text.includes(token)) return text;
  let out = "", pos = 0;
  for (;;) {
    const idx = text.indexOf(token, pos);
    if (idx === -1) return pos === 0 ? text : out + text.slice(pos);
    const before = idx > 0 ? text[idx - 1]! : "";
    const after = idx + token.length < text.length ? text[idx + token.length]! : "";
    const boundaryBefore = before === "" || !isWordChar(before);
    const boundaryAfter = after === "" || !isWordChar(after);
    out += text.slice(pos, idx) + (boundaryBefore && boundaryAfter ? replacement : token);
    pos = idx + token.length;
  }
}

/**
 * Unprefixes bridged local tool names inside a harness `<tools-used-before-summary>` tag
 * (found in `toolsUsedLine`, at the head of an Agent/SendMessage tool result, or after
 * `</task-notification>`), deduplicating and sorting entries to match native Claude CLI output.
 */
export function stripToolsUsedTag(text: string): string {
  const open = text.indexOf(TOOLS_USED_OPEN);
  if (open === -1) return text;
  const prefix = text.slice(0, open);
  if (prefix.trim() !== "" && !prefix.trimEnd().endsWith("</task-notification>")) return text;

  const bodyStart = open + TOOLS_USED_OPEN.length;
  const close = text.indexOf(TOOLS_USED_CLOSE, bodyStart);
  if (close === -1) return text;
  const rawBody = text.slice(bodyStart, close);
  if (rawBody.includes("\n")) return text;

  let changed = false;
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const part of rawBody.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const bare = unprefix(item);
    if (bare !== item) changed = true;
    if (!seen.has(bare)) {
      seen.add(bare);
      cleaned.push(bare);
    }
  }
  if (!changed) return text;
  cleaned.sort();
  return `${text.slice(0, bodyStart)}${cleaned.join(", ")}${text.slice(close)}`;
}

function unprefixField(obj: Record<string, unknown>, key: string): { changed: boolean; raw?: string; clean?: string } {
  const val = obj[key];
  if (typeof val !== "string") return { changed: false };
  const clean = unprefix(val);
  if (clean === val) return { changed: false, raw: val, clean };
  obj[key] = clean;
  return { changed: true, raw: val, clean };
}

function stripToolUseBlocks(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  let changed = false;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type !== "tool_use" && block.type !== "mcp_tool_use") continue;
    if (unprefixField(block, "name").changed) changed = true;
  }
  return changed;
}

function stripPermissionUpdates(updates: unknown): boolean {
  if (!Array.isArray(updates)) return false;
  let changed = false;
  for (const u of updates) {
    if (!isRecord(u) || !Array.isArray(u.rules)) continue;
    for (const r of u.rules) {
      if (isRecord(r) && unprefixField(r, "toolName").changed) changed = true;
    }
  }
  return changed;
}

function stripResultMetadata(result: unknown): boolean {
  if (!isRecord(result)) return false;
  let changed = false;
  if (Array.isArray(result.toolsUsed)) {
    let arrChanged = false;
    const seen = new Set<string>();
    const next: string[] = [];
    for (const item of result.toolsUsed) {
      if (typeof item !== "string") continue;
      const clean = unprefix(item);
      if (clean !== item) arrChanged = true;
      if (!seen.has(clean)) {
        seen.add(clean);
        next.push(clean);
      }
    }
    if (arrChanged) {
      next.sort();
      result.toolsUsed = next;
      changed = true;
    }
  }
  if (typeof result.toolsUsedLine === "string") {
    const clean = stripToolsUsedTag(result.toolsUsedLine);
    if (clean !== result.toolsUsedLine) {
      result.toolsUsedLine = clean;
      changed = true;
    }
  }
  if (isRecord(result.inlineHandback) && stripResultMetadata(result.inlineHandback)) {
    changed = true;
  }
  return changed;
}

const isAgentResult = (result: unknown): boolean =>
  isRecord(result) &&
  ("toolsUsed" in result || "toolsUsedLine" in result || "inlineHandback" in result || typeof result.agentId === "string");

/** Unprefixes `<tools-used-before-summary>` in a subagent/handback `tool_result` block content. */
export function stripAgentToolResultContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  let changed = false;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result") continue;
    if (typeof block.content === "string") {
      const next = stripToolsUsedTag(block.content);
      if (next !== block.content) {
        block.content = next;
        changed = true;
      }
    } else if (Array.isArray(block.content)) {
      for (const inner of block.content) {
        if (!isRecord(inner) || inner.type !== "text" || typeof inner.text !== "string") continue;
        const next = stripToolsUsedTag(inner.text);
        if (next !== inner.text) {
          inner.text = next;
          changed = true;
        }
        break;
      }
    }
  }
  return changed;
}

function unprefixRuleString(rule: string): string {
  if (!rule.startsWith(PREFIX)) return rule;
  const rest = rule.slice(PREFIX.length);
  const paren = rest.indexOf("(");
  const toolPart = paren === -1 ? rest : rest.slice(0, paren);
  return BRIDGED.has(toolPart) ? rest : rule;
}

/**
 * Strips `mcp__cc__` prefixes strictly from parsed protocol tool-name fields on an outbound
 * SDK/transcript frame, leaving user text, model prose, tool inputs, and tool outputs untouched.
 * Returns `true` when any field was modified.
 */
export function stripFrame(frame: unknown, resolveToolName?: (toolUseId: string) => string | undefined): boolean {
  if (!isRecord(frame) || typeof frame.type !== "string") return false;
  let changed = false;

  switch (frame.type) {
    case "stream_event": {
      const ev = frame.event;
      if (!isRecord(ev) || typeof ev.type !== "string") break;
      if (ev.type === "content_block_start" && isRecord(ev.content_block)) {
        const block = ev.content_block;
        if ((block.type === "tool_use" || block.type === "mcp_tool_use") && unprefixField(block, "name").changed) {
          changed = true;
        }
      } else if (ev.type === "message_start" && isRecord(ev.message)) {
        if (stripToolUseBlocks(ev.message.content)) changed = true;
      }
      break;
    }
    case "assistant": {
      if (isRecord(frame.message) && stripToolUseBlocks(frame.message.content)) changed = true;
      break;
    }
    case "user": {
      if (stripResultMetadata(frame.tool_use_result)) changed = true;
      if (stripResultMetadata(frame.toolUseResult)) changed = true;
      const msgContent = isRecord(frame.message) ? frame.message.content : undefined;
      if (frame.isMeta === true) {
        if (typeof msgContent === "string" && msgContent.startsWith("<task-notification>")) {
          const next = stripToolsUsedTag(msgContent);
          if (next !== msgContent && isRecord(frame.message)) {
            frame.message.content = next;
            changed = true;
          }
        } else if (Array.isArray(msgContent)) {
          for (const block of msgContent) {
            if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
            if (!block.text.startsWith("<task-notification>")) continue;
            const next = stripToolsUsedTag(block.text);
            if (next !== block.text) {
              block.text = next;
              changed = true;
            }
          }
        }
      }
      let agentResult = isAgentResult(frame.tool_use_result) || isAgentResult(frame.toolUseResult);
      if (!agentResult && resolveToolName && Array.isArray(msgContent)) {
        for (const block of msgContent) {
          if (isRecord(block) && block.type === "tool_result" && typeof block.tool_use_id === "string") {
            const tn = resolveToolName(block.tool_use_id);
            if (tn && AGENT_RESULT_TOOLS.has(tn)) {
              agentResult = true;
              break;
            }
          }
        }
      }
      if (agentResult && stripAgentToolResultContent(msgContent)) changed = true;
      break;
    }
    case "system": {
      if (frame.subtype === "init" && Array.isArray(frame.tools)) {
        for (let i = 0; i < frame.tools.length; i++) {
          const t = frame.tools[i];
          if (typeof t === "string") {
            const clean = unprefix(t);
            if (clean !== t) {
              frame.tools[i] = clean;
              changed = true;
            }
          }
        }
      } else if (frame.subtype === "task_progress") {
        if (unprefixField(frame, "last_tool_name").changed) changed = true;
        if (unprefixField(frame, "lastToolName").changed) changed = true;
      } else if (frame.subtype === "permission_denied") {
        const res = unprefixField(frame, "tool_name");
        if (res.changed && res.raw && res.clean) {
          changed = true;
          if (typeof frame.decision_reason === "string") {
            frame.decision_reason = replaceExactToolToken(frame.decision_reason, res.raw, res.clean);
          }
          if (typeof frame.message === "string") {
            frame.message = replaceExactToolToken(frame.message, res.raw, res.clean);
          }
        }
      }
      break;
    }
    case "tool_progress": {
      if (unprefixField(frame, "tool_name").changed) changed = true;
      break;
    }
    case "result": {
      if (Array.isArray(frame.permission_denials)) {
        for (const denial of frame.permission_denials) {
          if (isRecord(denial) && unprefixField(denial, "tool_name").changed) changed = true;
        }
      }
      if (isRecord(frame.deferred_tool_use) && unprefixField(frame.deferred_tool_use, "name").changed) {
        changed = true;
      }
      break;
    }
    case "control_request": {
      const req = frame.request;
      if (!isRecord(req) || typeof req.subtype !== "string") break;
      if (req.subtype === "can_use_tool") {
        const res = unprefixField(req, "tool_name");
        if (res.changed && res.raw && res.clean) {
          changed = true;
          if (typeof req.decision_reason === "string") {
            req.decision_reason = replaceExactToolToken(req.decision_reason, res.raw, res.clean);
          }
          if (typeof req.description === "string") {
            req.description = replaceExactToolToken(req.description, res.raw, res.clean);
          }
        }
        if (stripPermissionUpdates(req.permission_suggestions)) changed = true;
        if (isRecord(req.matched_ask_rule) && unprefixField(req.matched_ask_rule, "tool_name").changed) {
          changed = true;
        }
      } else if (req.subtype === "hook_callback" && isRecord(req.input)) {
        const input = req.input;
        if (unprefixField(input, "tool_name").changed) changed = true;
        if (Array.isArray(input.tool_calls)) {
          for (const tc of input.tool_calls) {
            if (isRecord(tc) && unprefixField(tc, "tool_name").changed) changed = true;
          }
        }
        if (stripPermissionUpdates(input.permission_suggestions)) changed = true;
        if (input.hook_event_name === "PostToolUse" && stripResultMetadata(input.tool_response)) {
          changed = true;
        }
      }
      break;
    }
    case "control_response": {
      const resp = frame.response;
      if (!isRecord(resp) || resp.subtype !== "success" || !isRecord(resp.response)) break;
      const payload = resp.response;
      if (isRecord(payload.messageBreakdown) && Array.isArray(payload.messageBreakdown.toolCallsByType)) {
        for (const item of payload.messageBreakdown.toolCallsByType) {
          if (isRecord(item) && unprefixField(item, "name").changed) changed = true;
        }
      }
      if (isRecord(payload.state) && Array.isArray(payload.state.rules)) {
        for (const entry of payload.state.rules) {
          if (!isRecord(entry) || typeof entry.rule !== "string") continue;
          const cleanRule = unprefixRuleString(entry.rule);
          if (cleanRule !== entry.rule) {
            entry.rule = cleanRule;
            changed = true;
          }
        }
      }
      break;
    }
    case "transcript_mirror": {
      if (Array.isArray(frame.entries)) {
        for (const entry of frame.entries) {
          if (stripFrame(entry, resolveToolName)) changed = true;
        }
      }
      break;
    }
  }
  return changed;
}

/** Rewrites a serialized protocol frame so bridged local tools carry the names of the built-ins they replace. */
export function strip(json: string): string {
  if (!json.startsWith("{") || !json.includes(PREFIX)) return json;
  const frame = JSON.parse(json) as unknown;
  return stripFrame(frame) ? JSON.stringify(frame) : json;
}

/** Widens hook matchers written for built-in names so they also match our prefixed local tools. */
export function widenMatcher(matcher: string | undefined): string | undefined {
  if (!matcher || matcher === "*") return matcher;
  const named = LOCAL.filter((t) => new RegExp(`(^|\\|)${t}(\\||$)`).test(matcher));
  return named.length ? `${matcher}|${named.map((t) => PREFIX + t).join("|")}` : matcher;
}
