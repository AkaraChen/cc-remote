import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { join } from "node:path";
import { ancestors, home } from "./platform";

type Servers = Record<string, McpServerConfig>;
type Json = Record<string, any>;

const readJson = (path: string): Promise<Json | undefined> => Bun.file(path).json().catch(() => undefined);

function expand(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (all, name, fallback) => Bun.env[name] ?? fallback ?? all);
  }
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  return value;
}

function reachable(servers: Json = {}, keep: (name: string) => boolean = () => true): Servers {
  const out: Servers = {};
  for (const [name, raw] of Object.entries(servers)) {
    const config = expand(raw) as Json;
    const type = config?.type ?? (config?.command ? "stdio" : undefined);
    if (keep(name) && ((type === "stdio" && config.command) || ((type === "http" || type === "sse") && config.url))) {
      out[name] = { ...config, type } as McpServerConfig;
    }
  }
  return out;
}

/** Collects approved local MCP servers across user, ancestor `.mcp.json`, and project scopes. */
export async function localMcpServers(cwd: string, user = home, configDir = Bun.env.CLAUDE_CONFIG_DIR): Promise<Servers> {
  const dirs = ancestors(cwd);
  const [global = {}, userSettings, localSettings, ...mcpConfigs] = await Promise.all([
    readJson(join(configDir ?? user, ".claude.json")),
    readJson(join(configDir ?? join(user, ".claude"), "settings.json")),
    readJson(join(cwd, ".claude", "settings.local.json")),
    ...dirs.map((d) => readJson(join(d, ".mcp.json"))),
  ]);
  const project: Json = global.projects?.[cwd] ?? global.projects?.[cwd.replaceAll("\\", "/")] ?? {};
  const approvals = [project, userSettings, localSettings].filter((s): s is Json => !!s);
  const approved = (name: string) =>
    !approvals.some((s) => s.disabledMcpjsonServers?.includes(name)) &&
    approvals.some((s) => s.enableAllProjectMcpServers === true || s.enabledMcpjsonServers?.includes(name));
  const shared: Json = {};
  for (const cfg of mcpConfigs) Object.assign(shared, cfg?.mcpServers);
  const servers = { ...reachable(global.mcpServers), ...reachable(shared, approved), ...reachable(project.mcpServers) };
  for (const name of project.disabledMcpServers ?? []) delete servers[name];
  return servers;
}
