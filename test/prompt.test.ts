import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environment } from "../src/prompt";

test("git status in the prompt keeps non-ASCII paths readable", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cc-remote-prompt-"));
  try {
    const git = (...args: string[]) => {
      expect(Bun.spawnSync(["git", ...args], { cwd }).exitCode).toBe(0);
    };
    git("init", "-q", "-b", "main");
    git("config", "core.quotePath", "true");
    writeFileSync(join(cwd, "检索策略.md"), "");
    writeFileSync(join(cwd, "notes.md"), "");
    const status = (await environment(cwd)).split("Recent commits:")[0]!;
    expect(status).toContain("Current branch: main");
    expect(status).toContain("?? notes.md");
    expect(status).toContain("?? 检索策略.md");
    expect(Bun.spawnSync(["git", "config", "core.quotePath"], { cwd }).stdout.toString().trim()).toBe("true");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
