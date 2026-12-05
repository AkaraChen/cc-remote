import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, realpathSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { home } from "./platform";

export const projectsDir = () => join(Bun.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects");

/** Claude Code's folder name for a project: the real path with every non-alphanumeric turned to `-`. */
export function projectKey(cwd: string): string {
  let path = cwd;
  try { path = realpathSync(cwd); } catch {}
  if (process.platform === "darwin") path = path.normalize("NFC");
  const name = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

const lines = (entries: SessionStoreEntry[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");

/** Mirrors session transcripts written by the remote claude into the local projects folder. */
export const mirror: SessionStore = {
  async append(key: SessionKey, entries: SessionStoreEntry[]) {
    const dir = join(projectsDir(), key.projectKey);
    if (!key.subpath) {
      await mkdir(dir, { recursive: true });
      return appendFile(join(dir, `${key.sessionId}.jsonl`), lines(entries));
    }
    const base = join(dir, key.sessionId, key.subpath);
    await mkdir(dirname(base), { recursive: true });
    const rest = entries.filter((e) => e.type !== "agent_metadata");
    const lastMeta = entries.findLast((e) => e.type === "agent_metadata");
    if (rest.length) await appendFile(`${base}.jsonl`, lines(rest));
    if (lastMeta) { const { type: _, ...meta } = lastMeta; await Bun.write(`${base}.meta.json`, JSON.stringify(meta)); }
  },
  load: async () => null,
};

/** The local transcript of a session, preferring the one under this directory's project. */
export function localTranscript(sessionId: string, cwd: string): string | undefined {
  const own = join(projectsDir(), projectKey(cwd), `${sessionId}.jsonl`);
  if (existsSync(own)) return own;
  try { for (const file of new Bun.Glob(`*/${sessionId}.jsonl`).scanSync({ cwd: projectsDir(), absolute: true })) return file; } catch {}
  return undefined;
}
