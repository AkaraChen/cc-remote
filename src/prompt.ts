import { release, type } from "node:os";
import { join } from "node:path";
import { LOCAL } from "./names";
import { ancestors, home, WINDOWS } from "./platform";

async function run(argv: string[], cwd: string): Promise<string> {
  try {
    const proc = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out.trimEnd() : "";
  } catch {
    return "";
  }
}

async function memory(cwd: string): Promise<string> {
  const paths = [...new Set([
    join(home, ".claude", "CLAUDE.md"),
    ...ancestors(cwd).flatMap((d) => [join(d, "CLAUDE.md"), join(d, ".claude", "CLAUDE.md"), join(d, "CLAUDE.local.md")]),
  ])];
  const found = (await Promise.all(paths.map(async (p) => {
    const f = Bun.file(p);
    return (await f.exists()) ? `Contents of ${p}:\n\n${(await f.text()).trim()}` : "";
  }))).filter(Boolean);
  return found.length
    ? `\n\n# claudeMd\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n${found.join("\n\n")}`
    : "";
}

async function git(cwd: string): Promise<string> {
  const [rawStatus, log] = await Promise.all([
    run(["git", "-c", "core.quotePath=false", "status", "--porcelain=v1", "-b"], cwd),
    run(["git", "log", "--oneline", "-5"], cwd),
  ]);
  if (!rawStatus) return "";
  const [head = "", ...changes] = rawStatus.split("\n");
  const h = head.replace(/^##\s*/, "").replace(/^(?:No commits yet|Initial commit) on\s+/, "");
  const branch = h.startsWith("HEAD ") || h === "HEAD" ? "HEAD" : h.split("...")[0]!;
  return `\n\n# gitStatus\nThis is the git status of the working directory at the start of the conversation.\nCurrent branch: ${branch}\n\nStatus:\n${changes.slice(0, 40).join("\n") || "(clean)"}\n\nRecent commits:\n${log.trim()}`;
}

/** Supplies local cwd, git status, and CLAUDE.md sections to replace Claude Code's host-side dynamic sections. */
export async function environment(cwd: string, addDirs: string[] = []): Promise<string> {
  const [gitStatus, claudeMd] = await Promise.all([git(cwd), memory(cwd)]);
  const extra = addDirs.length ? `\n - Additional working directories: ${addDirs.join(", ")}` : "";
  return `# Environment (cc-remote)
This session runs through cc-remote. Your ${LOCAL.slice(0, -1).join(", ")} and ${LOCAL.at(-1)} tools execute on the user's machine, not on the machine hosting this session. Any other working directory you are told about belongs to the host; ignore it and use this one.
 - Working directory: ${cwd}${extra}
 - Is a git repository: ${gitStatus ? "yes" : "no"}
 - Platform: ${process.platform}
 - OS version: ${type()} ${release()}
 - Shell: ${WINDOWS ? "PowerShell" : "bash"}${gitStatus}${claudeMd}`;
}
