import type { FileEditOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { strip, widenMatcher } from "../src/names";
import { commandPrefix, rewriter, type Session } from "../src/proxy";
import type { LocalReadOutput, ToolStash } from "../src/tools";
import { projectKey, projectsDir } from "../src/sessions";
import { quote, remoteCommand, rsh } from "../src/ssh";

describe("names", () => {
  test("strips the MCP prefix from whole values, sentences, and comma lists", () => {
    const msg = JSON.stringify({
      name: "mcp__cc__Bash",
      tools: ["WebSearch", "mcp__cc__Read"],
      error: "Auto mode is unavailable: its safety check does not run for this session, so mcp__cc__Edit was not run.",
      toolsUsedLine: "<tools-used-before-summary>mcp__cc__Grep, mcp__cc__Read</tools-used-before-summary>",
    });
    const stripped = strip(msg);
    expect(JSON.parse(stripped)).toEqual({
      name: "Bash",
      tools: ["WebSearch", "Read"],
      error: "Auto mode is unavailable: its safety check does not run for this session, so Edit was not run.",
      toolsUsedLine: "<tools-used-before-summary>Grep, Read</tools-used-before-summary>",
    });
    expect(strip(stripped)).toBe(stripped);
  });

  test("preserves user text with non-local or partial mcp__cc__ mentions and keeps JSON escaping valid", () => {
    const msg = JSON.stringify({
      bare: "prefix is mcp__cc__ only",
      unknown: "mcp__cc__CustomTool and mcp__cc__Agent",
      partial: "mcp__cc__ReadFile and my_mcp__cc__Bash",
      literalBackslashN: "keep\\nmcp__cc__Read intact",
      escaped: "line1\nmcp__cc__Read failed\t\"mcp__cc__Write\" \\ done",
    });
    const stripped = strip(msg);
    expect(JSON.parse(stripped)).toEqual({
      bare: "prefix is mcp__cc__ only",
      unknown: "mcp__cc__CustomTool and mcp__cc__Agent",
      partial: "mcp__cc__ReadFile and my_mcp__cc__Bash",
      literalBackslashN: "keep\\nmcp__cc__Read intact",
      escaped: "line1\nRead failed\t\"Write\" \\ done",
    });
    expect(strip(stripped)).toBe(stripped);
  });

  test("widens hook matchers that name local tools", () => {
    expect(widenMatcher("Edit|Write")).toBe("Edit|Write|mcp__cc__Write|mcp__cc__Edit");
    expect(widenMatcher("WebFetch")).toBe("WebFetch");
    expect(widenMatcher("BashOutput")).toBe("BashOutput");
    expect(widenMatcher(undefined)).toBeUndefined();
  });
});

describe("projectKey", () => {
  test("matches claude's folder names, hashing long paths", () => {
    expect(projectKey("/no/such/dir_x.y")).toBe("-no-such-dir-x-y");
    const long = projectKey(`/no/${"a".repeat(250)}`);
    expect(long.slice(0, 200)).toBe(`-no-${"a".repeat(196)}`);
    expect(long).toMatch(/^.{200}-[0-9a-z]+$/);
  });
});

describe("rewriter", () => {
  const session = (mode = "default"): Session => ({ cwd: "/work/app", hostDir: ".cc-remote/ws/box/work/app", mode });
  const out = (s: Session, msg: object) => {
    const replies: string[] = [];
    const line = rewriter(s).outbound(JSON.stringify(msg), (r) => replies.push(r));
    return { msg: line === null ? null : JSON.parse(line), replies: replies.map((r) => JSON.parse(r)) };
  };

  test("maps the host folder back to the local directory", () => {
    const { msg } = out(session(), { type: "system", cwd: "/home/eric/.cc-remote/ws/box/work/app", note: "see /home/eric/.cc-remote/ws/box/work/app/src/a.ts and /work/apple" });
    expect(msg).toEqual({ type: "system", cwd: "/work/app", note: "see /work/app/src/a.ts and /work/apple" });
  });

  test("points transcript mirror frames at the local projects folder", () => {
    const { msg } = out(session(), { type: "transcript_mirror", filePath: "/home/eric/.claude/projects/-home-eric--cc-remote-ws-box-work-app/s1/subagents/agent-1.jsonl", entries: [] });
    expect(msg.filePath).toBe(join(projectsDir(), projectKey("/work/app"), "s1/subagents/agent-1.jsonl"));
  });

  test("approves local edits inside the directory under acceptEdits", () => {
    const ask = (file_path: string) => ({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "mcp__cc__Edit", input: { file_path } } });
    const asked = out(session(), ask("/work/app/a.ts")).msg.request;
    expect(asked.tool_name).toBe("Edit");
    expect(asked.permission_suggestions).toEqual([{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
    const inside = out(session("acceptEdits"), ask("a.ts"));
    expect(inside.msg).toBeNull();
    expect(inside.replies[0]).toEqual({ type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { file_path: "a.ts" } } } });
    expect(out(session("acceptEdits"), ask("/etc/passwd")).msg).not.toBeNull();
  });

  test("follows the permission mode and prefixes approved rules", () => {
    const s = session();
    const r = rewriter(s);
    r.inbound(JSON.stringify({ type: "control_request", request_id: "1", request: { subtype: "set_permission_mode", mode: "acceptEdits" } }));
    expect(s.mode).toBe("acceptEdits");
    const reply = r.inbound(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "2", response: {
      behavior: "allow",
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash" }, { toolName: "WebFetch", ruleContent: "domain:x" }], behavior: "allow", destination: "session" }, { type: "setMode", mode: "default", destination: "session" }],
    } } }));
    expect(JSON.parse(reply).response.response.updatedPermissions[0].rules.map((x: { toolName: string }) => x.toolName)).toEqual(["mcp__cc__Bash", "WebFetch"]);
    expect(s.mode).toBe("default");
  });

  test("de-MCP-ifies can_use_tool requests and suggests addDirectories / session Read rules", () => {
    const s = session();
    const r = rewriter(s);
    const outOfWs = JSON.parse(r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "e1",
      request: {
        subtype: "can_use_tool",
        tool_name: "mcp__cc__Edit",
        mcp_server: { name: "cc", source: "sdk" },
        display_name: "cc: Edit",
        title: "mcp__cc__Edit (MCP)",
        decision_reason: "Tool mcp__cc__Edit wants to modify outside cwd",
        description: "Run mcp__cc__Edit",
        input: { file_path: "/outside/dir/file.ts", old_string: "a", new_string: "b" },
        permission_suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__cc__Edit" }], behavior: "allow", destination: "localSettings" }],
      },
    }), () => {})!);
    expect(outOfWs.request.tool_name).toBe("Edit");
    expect(outOfWs.request.mcp_server).toBeUndefined();
    expect(outOfWs.request.display_name).toBeUndefined();
    expect(outOfWs.request.title).toBeUndefined();
    expect(outOfWs.request.decision_reason).toBe("Tool Edit wants to modify outside cwd");
    expect(outOfWs.request.description).toBe("Run Edit");
    expect(outOfWs.request.permission_suggestions).toEqual([
      { type: "addDirectories", directories: ["/outside/dir"], destination: "session" },
    ]);

    const approvedIn = JSON.parse(r.inbound(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "e1",
        response: { behavior: "allow", updatedPermissions: outOfWs.request.permission_suggestions },
      },
    })));
    expect(approvedIn.response.response.updatedPermissions).toEqual([]);

    const replies: string[] = [];
    const secondEdit = r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "e2",
      request: {
        subtype: "can_use_tool",
        tool_name: "mcp__cc__Edit",
        input: { file_path: "/outside/dir/other.ts", old_string: "x", new_string: "y" },
      },
    }), (x) => replies.push(x));
    expect(secondEdit).toBeNull();
    expect(JSON.parse(replies[0]!)).toMatchObject({
      type: "control_response",
      response: { subtype: "success", request_id: "e2", response: { behavior: "allow" } },
    });

    const readInside = JSON.parse(r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "r_in",
      request: {
        subtype: "can_use_tool",
        tool_name: "mcp__cc__Read",
        mcp_server: { name: "cc", source: "sdk" },
        input: { file_path: "/work/app/src/a.ts" },
        permission_suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__cc__Read" }], behavior: "allow", destination: "localSettings" }],
      },
    }), () => {})!);
    expect(readInside.request.mcp_server).toBeUndefined();
    expect(readInside.request.permission_suggestions).toEqual([
      { type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" },
    ]);

    const readOutside = JSON.parse(r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "r_out",
      request: {
        subtype: "can_use_tool",
        tool_name: "mcp__cc__Read",
        input: { file_path: "/other/place/b.ts" },
        permission_suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__cc__Read" }], behavior: "allow", destination: "localSettings" }],
      },
    }), () => {})!);
    expect(readOutside.request.permission_suggestions).toEqual([
      { type: "addRules", rules: [{ toolName: "Read", ruleContent: "/other/place/**" }], behavior: "allow", destination: "session" },
    ]);
  });

  test("filters internal cc server from system init and mcp_status", () => {
    const { msg: init } = out(session(), {
      type: "system",
      subtype: "init",
      mcp_servers: [{ name: "cc", status: "connected", source: "sdk" }, { name: "github", status: "connected", source: "user" }],
    });
    expect(init.mcp_servers).toEqual([{ name: "github", status: "connected", source: "user" }]);

    const { msg: status } = out(session(), {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "st1",
        response: { mcpServers: [{ name: "cc", status: "connected" }, { name: "github", status: "connected" }] },
      },
    });
    expect(status.response.response.mcpServers).toEqual([{ name: "github", status: "connected" }]);
  });

  test("correlates concurrent tool calls by (name, canonicalInput) + FIFO and injects PostToolUse, tool_use_result, and transcript_mirror", () => {
    const stash: ToolStash = new Map();
    const r = rewriter(session(), stash);

    // Single assistant turn issues 3 Read calls: two distinct (with key-reordered args) and one duplicate.
    r.outbound(JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "mcp__cc__Read", input: { file_path: "/work/app/a.ts", offset: 1, limit: 2 } },
          { type: "tool_use", id: "tu_2", name: "mcp__cc__Read", input: { file_path: "/work/app/b.ts", offset: 5, limit: 1 } },
          { type: "tool_use", id: "tu_3", name: "mcp__cc__Read", input: { file_path: "/work/app/a.ts", offset: 1, limit: 2 } },
        ],
      },
    }), () => {});

    // mcp_message arrives out of order for tu_2 first, then tu_1, then tu_3 (without claudecode/toolUseId).
    r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "c2",
      request: { subtype: "mcp_message", server_name: "cc", message: { jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "Read", arguments: { limit: 1, offset: 5, file_path: "/work/app/b.ts" } } } },
    }), () => {});
    r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "c1",
      request: { subtype: "mcp_message", server_name: "cc", message: { jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "Read", arguments: { limit: 2, file_path: "/work/app/a.ts", offset: 1 } } } },
    }), () => {});
    r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "c3",
      request: { subtype: "mcp_message", server_name: "cc", message: { jsonrpc: "2.0", id: 103, method: "tools/call", params: { name: "Read", arguments: { file_path: "/work/app/a.ts", offset: 1, limit: 2 } } } },
    }), () => {});

    const s1: LocalReadOutput = { type: "text", file: { filePath: "/work/app/a.ts", content: "a1\na2", numLines: 2, startLine: 1, totalLines: 2 } };
    const s2: LocalReadOutput = { type: "text", file: { filePath: "/work/app/b.ts", content: "b5", numLines: 1, startLine: 5, totalLines: 10 } };
    const s3: LocalReadOutput = { type: "text", file: { filePath: "/work/app/a.ts", content: "a1-dup\na2-dup", numLines: 2, startLine: 1, totalLines: 2 } };
    stash.set("101", { tool: "Read", output: s1 });
    stash.set("102", { tool: "Read", output: s2 });
    stash.set("103", { tool: "Read", output: s3 });

    const hook2 = JSON.parse(r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "h2",
      request: { subtype: "hook_callback", callback_id: "cb", tool_use_id: "tu_2", input: { hook_event_name: "PostToolUse", tool_name: "mcp__cc__Read", tool_response: [{ type: "text", text: "raw" }], mcp_server: { name: "cc", source: "sdk" } } },
    }), () => {})!);
    expect(hook2.request.input.tool_response).toEqual(s2);
    expect(hook2.request.input.mcp_server).toBeUndefined();

    const user1 = JSON.parse(r.outbound(JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "     1\ta1\n     2\ta2" }] }] },
      tool_use_result: [{ type: "text", text: "raw" }],
    }), () => {})!);
    expect(user1.tool_use_result).toEqual(s1);
    expect(user1.message.content[0].content).toBe("1\ta1\n2\ta2");

    const user3 = JSON.parse(r.outbound(JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_3", content: [{ type: "text", text: "raw" }] }] },
    }), () => {})!);
    expect(user3.tool_use_result).toEqual(s3);

    const mirror = JSON.parse(r.outbound(JSON.stringify({
      type: "transcript_mirror",
      filePath: "/home/eric/.claude/projects/-home-eric--cc-remote-ws-box-work-app/s1.jsonl",
      entries: [
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_2", content: [{ type: "text", text: "raw" }] }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_err", is_error: true, content: "fail" }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "x" }, { type: "tool_result", tool_use_id: "tu_2", content: "y" }] } },
      ],
    }), () => {})!);
    expect(mirror.entries[0].toolUseResult).toEqual(s2);
    expect(mirror.entries[1].toolUseResult).toBeUndefined();
    expect(mirror.entries[2].toolUseResult).toBeUndefined();
  });

  test("adds default replace_all: false to assistant Edit tool_use while keeping input correlation", () => {
    const stash: ToolStash = new Map();
    const r = rewriter(session(), stash);
    const ast = JSON.parse(r.outbound(JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu_e", name: "mcp__cc__Edit", input: { file_path: "/work/app/a.ts", old_string: "a", new_string: "b" } }] },
    }), () => {})!);
    expect(ast.message.content[0]).toEqual({
      type: "tool_use",
      id: "tu_e",
      name: "Edit",
      input: { file_path: "/work/app/a.ts", old_string: "a", new_string: "b", replace_all: false },
    });
    r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "cm",
      request: { subtype: "mcp_message", server_name: "cc", message: { jsonrpc: "2.0", id: 201, method: "tools/call", params: { name: "Edit", arguments: { file_path: "/work/app/a.ts", old_string: "a", new_string: "b" } } } },
    }), () => {});
    const st: FileEditOutput = { filePath: "/work/app/a.ts", oldString: "a", newString: "b", originalFile: "a", structuredPatch: [], userModified: false, replaceAll: false };
    stash.set("201", { tool: "Edit", output: st });
    const hook = JSON.parse(r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "he",
      request: { subtype: "hook_callback", callback_id: "cb", tool_use_id: "tu_e", input: { hook_event_name: "PostToolUse", tool_name: "mcp__cc__Edit", tool_response: "raw" } },
    }), () => {})!);
    expect(hook.request.input.tool_response).toEqual(st);
  });

  test("reclassifies bridged subagent tool calls in Agent toolStats across PostToolUse, user, and transcript_mirror", () => {
    const r = rewriter(session());
    // Subagent invokes bridged Grep, Read (x2), Bash, Edit, Write plus a genuine non-local tool (WebFetch).
    const subAssistant = {
      type: "assistant",
      parent_tool_use_id: "tu_agent",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "sub_1", name: "mcp__cc__Grep", input: { pattern: "alpha" } },
          { type: "tool_use", id: "sub_2", name: "mcp__cc__Read", input: { file_path: "/work/app/a.ts" } },
          { type: "tool_use", id: "sub_3", name: "mcp__cc__Read", input: { file_path: "/work/app/b.ts" } },
          { type: "tool_use", id: "sub_4", name: "mcp__cc__Bash", input: { command: "echo hi" } },
          { type: "tool_use", id: "sub_5", name: "mcp__cc__Edit", input: { file_path: "/work/app/a.ts", old_string: "old", new_string: "new1\nnew2" } },
          { type: "tool_use", id: "sub_6", name: "mcp__cc__Write", input: { file_path: "/work/app/c.ts", content: "x\ny\n" } },
          { type: "tool_use", id: "sub_7", name: "WebFetch", input: { url: "https://example.com" } },
        ],
      },
    };
    r.outbound(JSON.stringify(subAssistant), () => {});
    // Duplicate emission for the same tool_use id must not double-count.
    r.outbound(JSON.stringify(subAssistant), () => {});

    const rawAgentResult = () => ({
      status: "completed",
      agentId: "a1",
      toolsUsed: ["mcp__cc__Grep", "mcp__cc__Read", "mcp__cc__Bash", "mcp__cc__Edit", "mcp__cc__Write", "WebFetch"],
      toolsUsedLine: "<tools-used-before-summary>mcp__cc__Grep, mcp__cc__Read, mcp__cc__Bash, mcp__cc__Edit, mcp__cc__Write, WebFetch</tools-used-before-summary>",
      toolStats: {
        readCount: 0,
        searchCount: 0,
        bashCount: 0,
        editFileCount: 0,
        linesAdded: 0,
        linesRemoved: 0,
        otherToolCount: 7,
      },
    });
    const expectedStats = {
      readCount: 2,
      searchCount: 1,
      bashCount: 1,
      editFileCount: 2,
      linesAdded: 5,
      linesRemoved: 1,
      otherToolCount: 1,
    };

    const hook = JSON.parse(r.outbound(JSON.stringify({
      type: "control_request",
      request_id: "h_agent",
      request: {
        subtype: "hook_callback",
        callback_id: "cb",
        tool_use_id: "tu_agent",
        input: { hook_event_name: "PostToolUse", tool_name: "Agent", tool_response: rawAgentResult() },
      },
    }), () => {})!);
    expect(hook.request.input.tool_response.toolStats).toEqual(expectedStats);
    expect(hook.request.input.tool_response.toolsUsedLine).toBe(
      "<tools-used-before-summary>Grep, Read, Bash, Edit, Write, WebFetch</tools-used-before-summary>",
    );

    const user = JSON.parse(r.outbound(JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_agent", content: [{ type: "text", text: "  <tools-used-before-summary>mcp__cc__Grep, mcp__cc__Read</tools-used-before-summary>\nDone." }] }],
      },
      tool_use_result: rawAgentResult(),
    }), () => {})!);
    expect(user.tool_use_result.toolStats).toEqual(expectedStats);
    expect(user.message.content[0].content[0].text).toBe("  <tools-used-before-summary>Grep, Read</tools-used-before-summary>\nDone.");

    const mirror = JSON.parse(r.outbound(JSON.stringify({
      type: "transcript_mirror",
      filePath: "/home/eric/.claude/projects/-home-eric--cc-remote-ws-box-work-app/s1.jsonl",
      entries: [
        {
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_agent", content: "ok" }] },
          toolUseResult: rawAgentResult(),
        },
      ],
    }), () => {})!);
    expect(mirror.entries[0].toolUseResult.toolStats).toEqual(expectedStats);
  });
});

describe("Bash rules", () => {
  test("suggests a command prefix, never for compound commands", () => {
    expect(commandPrefix("npm test -- --watch")).toBe("npm test");
    expect(commandPrefix("ls -la")).toBe("ls");
    expect(commandPrefix("git status && rm -rf /")).toBeUndefined();
    expect(commandPrefix("echo $(whoami)")).toBeUndefined();
  });
  test("keeps approved prefixes here and approves matching commands", () => {
    const s: Session = { cwd: "/work/rules", hostDir: ".cc-remote/ws/box/work/rules", mode: "default" };
    const r = rewriter(s);
    const ask = (command: string) => {
      const replies: string[] = [];
      const line = r.outbound(JSON.stringify({ type: "control_request", request_id: "q", request: { subtype: "can_use_tool", tool_name: "mcp__cc__Bash", input: { command }, permission_suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__cc__Bash" }], behavior: "allow", destination: "localSettings" }] } }), (x) => replies.push(x));
      return { line: line && JSON.parse(line), replies };
    };
    const first = ask("npm test");
    expect(first.line.request.permission_suggestions[0].rules).toEqual([{ toolName: "Bash", ruleContent: "npm test:*" }]);
    const reply = r.inbound(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "q", response: { behavior: "allow", updatedPermissions: first.line.request.permission_suggestions } } }));
    expect(JSON.parse(reply).response.response.updatedPermissions).toEqual([]);
    expect(ask("npm test -- a.ts").line).toBeNull();
    expect(ask("npm testing").line).not.toBeNull();
    expect(ask("npm test; rm -rf ~").line).not.toBeNull();
  });
});

describe("ssh", () => {
  test("adds keepalives and ControlMaster after a custom ssh command when not already specified", () => {
    const saved = Bun.env.CC_REMOTE_SSH;
    try {
      Bun.env.CC_REMOTE_SSH = "/usr/bin/ssh -o ServerAliveInterval=60 -p 2222";
      const custom = rsh();
      expect(custom.slice(0, 5)).toEqual(["/usr/bin/ssh", "-o", "ServerAliveInterval=60", "-p", "2222"]);
      if (process.platform !== "win32") expect(custom).toContain("ControlMaster=auto");
      expect(custom.slice(-4)).toEqual(["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]);
      Bun.env.CC_REMOTE_SSH = "tsh ssh";
      expect(rsh()).toEqual(["tsh", "ssh"]);
      delete Bun.env.CC_REMOTE_SSH;
      expect(rsh()).toContain("ServerAliveCountMax=3");
      if (process.platform !== "win32") expect(rsh()).toContain("ControlMaster=auto");
    } finally {
      if (saved === undefined) delete Bun.env.CC_REMOTE_SSH;
      else Bun.env.CC_REMOTE_SSH = saved;
    }
  });
  test("quotes for a POSIX shell", () => {
    expect(quote("it's")).toBe(`'it'\\''s'`);
  });
  test("enters the host folder and passes the environment", () => {
    const cmd = remoteCommand(["--model", "x y"], { A: "1" }, "/work/app");
    expect(cmd).toContain("'.cc-remote/ws/");
    expect(cmd).toEndWith(`exec env 'A=1' claude '--model' 'x y'`);
  });
});
