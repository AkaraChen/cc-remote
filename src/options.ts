import type { HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { bridgeAll } from "./bridge";
import { localMcpServers } from "./mcp";
import { LOCAL, PREFIX, READS, REMOVED, widenMatcher } from "./names";
import { environment } from "./prompt";
import { localTranscript, mirror } from "./sessions";
import { daemonEnabled, probeHost, rsh, spawner, uploadTranscript } from "./ssh";
import { createShellTaskBridge, localTools, type ToolStash } from "./tools";

type SystemPrompt = Options["systemPrompt"];
const joinParts = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n");

function withEnvironment(prompt: SystemPrompt, env: string): SystemPrompt {
  if (prompt === undefined) return { type: "preset", preset: "claude_code", excludeDynamicSections: true, append: env };
  if (typeof prompt === "string") return joinParts(prompt, env);
  if (Array.isArray(prompt)) return [...prompt, env];
  if (prompt.type === "preset") return { ...prompt, excludeDynamicSections: true, append: joinParts(prompt.append, env) };
  return { ...prompt, prompt: Array.isArray(prompt.prompt) ? [...prompt.prompt, env] : joinParts(prompt.prompt, env) };
}

const widenHooks = (hooks: Options["hooks"]): Options["hooks"] => hooks && Object.fromEntries(
  Object.entries(hooks).map(([event, matchers]) => [
    event, (matchers as HookCallbackMatcher[]).map((m) => ({ ...m, matcher: widenMatcher(m.matcher) })),
  ]),
);

/** Moves every query() session onto the host over ssh while running local tools and MCP servers here. */
export function remote(host: string) {
  return async (options: Options): Promise<Options> => {
    const cwd = options.cwd ?? process.cwd();
    const needProbe = daemonEnabled() || options.allowDangerouslySkipPermissions !== false;
    const resume = options.resume, transcript = resume ? localTranscript(resume, cwd) : undefined;
    const [env, local, probe] = await Promise.all([
      environment(cwd, options.additionalDirectories ?? []),
      localMcpServers(cwd),
      needProbe ? probeHost(host) : undefined,
      ...(transcript && resume ? [uploadTranscript([...rsh(), "-T", host], resume, cwd, transcript, options.abortController?.signal)] : []),
    ]);
    const forbidBypass = Boolean(probe?.root && !probe.sandbox);
    const stash: ToolStash = new Map();
    const shellTasks = createShellTaskBridge();
    return {
      ...options,
      ...(forbidBypass ? {
        allowDangerouslySkipPermissions: false,
        ...(options.permissionMode === "bypassPermissions" ? { permissionMode: "default" as const } : {}),
      } : {}),
      pathToClaudeCodeExecutable: "claude",
      spawnClaudeCodeProcess: spawner(host, cwd, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, daemonEnabled() && Boolean(probe?.version), transcript ? resume : undefined, stash, shellTasks),
      additionalDirectories: [],
      systemPrompt: withEnvironment(options.systemPrompt, env),
      mcpServers: { ...bridgeAll({ ...local, ...options.mcpServers }, cwd, options.abortController?.signal), cc: localTools(cwd, stash, shellTasks) },
      toolAliases: { ...options.toolAliases, ...Object.fromEntries(LOCAL.map((t) => [t, PREFIX + t])) },
      disallowedTools: [...(options.disallowedTools ?? []), ...REMOVED],
      allowedTools: [...(options.allowedTools ?? []), ...READS.map((t) => PREFIX + t)],
      hooks: widenHooks(options.hooks),
      ...(options.persistSession === false ? {} : { sessionStore: mirror }),
    };
  };
}
