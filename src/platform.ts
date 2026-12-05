import { homedir } from "node:os";
import { dirname } from "node:path";

/** True on Windows, the one platform where the shell, the ssh transport and the shim differ. */
export const WINDOWS = process.platform === "win32";

/** The local shell tool: PowerShell on Windows, as Claude Code itself does there, else Bash. */
export const SHELL = WINDOWS ? "PowerShell" : "Bash";

export const home = homedir();

export const selfCmd = () =>
  Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/") ? [process.execPath] : [process.execPath, Bun.main];

/** Returns ancestor directories from filesystem root down to `cwd`. */
export function ancestors(cwd: string): string[] {
  const dirs: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    dirs.unshift(d);
    if (d === dirname(d)) break;
  }
  return dirs;
}
