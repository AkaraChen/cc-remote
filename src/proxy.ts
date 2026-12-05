import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { isAbsolute, join, relative, resolve } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { EDITS, LOCAL, PREFIX, strip } from "./names";
import { SHELL } from "./platform";
import { projectKey, projectsDir } from "./sessions";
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

/** Rewrites the stream between the SDK and the remote claude, both ways. */
export function rewriter(s: Session) {
  const hostPath = new RegExp(`(?:/[^"\\\\/\\s]+)*/${escape(jsonText(s.hostDir))}(?=["/\\\\\\s]|$)`, "g");
  const local = jsonText(s.cwd), transcripts = join(projectsDir(), projectKey(s.cwd));

  function outbound(line: string, reply: (line: string) => void): string | null {
    let text = strip(line);
    if (text.includes("/.cc-remote/ws/")) text = text.replace(hostPath, local);
    if (text.includes('"transcript_mirror"')) {
      const m = JSON.parse(text), rest = typeof m.filePath === "string" ? m.filePath.match(/\/projects\/[^/]+\/(.+)$/)?.[1] : undefined;
      if (m.type === "transcript_mirror" && rest) { m.filePath = join(transcripts, rest); return JSON.stringify(m); }
    }
    if (!text.includes('"can_use_tool"')) return text;
    const m = JSON.parse(text), req = m.request;
    if (m.type !== "control_request" || req?.subtype !== "can_use_tool") return text;
    const allow = () => {
      reply(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { behavior: "allow", updatedInput: req.input } } }));
      return null;
    };
    const suggest = (sugg?: unknown[]) => { req.permission_suggestions = sugg; return JSON.stringify(m); };
    if (EDITS.includes(req.tool_name)) {
      const target = String(req.input?.file_path ?? req.input?.notebook_path ?? "");
      const isLocal = target !== "" && inside(resolve(s.cwd, target), s.cwd);
      if (isLocal && s.mode === "acceptEdits") return allow();
      return suggest(isLocal ? [{ type: "setMode", mode: "acceptEdits", destination: "session" }] : undefined);
    }
    if (req.tool_name === SHELL) {
      const command = String(req.input?.command ?? "");
      if (approved(s.cwd, command)) return allow();
      const prefix = commandPrefix(command);
      return suggest(prefix ? [{ type: "addRules", rules: [{ toolName: SHELL, ruleContent: `${prefix}:*` }], behavior: "allow", destination: "localSettings" }] : undefined);
    }
    return text;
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
      if (!Array.isArray(u.rules)) continue;
      u.rules = u.rules.filter((r: { toolName: string; ruleContent?: string }) => {
        if (r.toolName === SHELL && r.ruleContent && u.behavior === "allow") {
          (bashRules.get(s.cwd) ?? bashRules.set(s.cwd, new Set()).get(s.cwd)!).add(r.ruleContent.replace(/:\*$/, ""));
          return false;
        }
        if (LOCAL.includes(r.toolName)) r.toolName = PREFIX + r.toolName;
        return true;
      });
    }
    m.response.response.updatedPermissions = updates.filter((u) => !Array.isArray(u.rules) || u.rules.length);
    return JSON.stringify(m);
  }
  return { outbound, inbound };
}

/** Wraps the ssh process so the SDK reads and writes through the rewriter. */
export function proxy(child: SpawnLike, s: Session): SpawnedProcess {
  const { outbound, inbound } = rewriter(s), stdin = new PassThrough(), stdout = new PassThrough();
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
