import { createEmulator } from "emulate";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const ROOT = join(import.meta.dir, "../..");
const MAIN_TS = join(ROOT, "src/main.ts");
const ACP_JS = join(ROOT, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js");
const FAKESSH = join(import.meta.dir, "fakessh");
const CLAUDE_BIN: string = (() => {
  const p = Bun.which("claude");
  if (!p) throw new Error("claude CLI binary not found on PATH");
  return p;
})();

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const runRoot = mkdtempSync(join(tmpdir(), "cc-remote-acp-parity-"));
const binDir = join(runRoot, "bin");
mkdirSync(binDir, { recursive: true });
writeFileSync(join(binDir, "npm"), '#!/bin/sh\nif [ "$1" = "fail" ]; then echo "FAIL v2"; exit 1; fi\necho "npm-test-ok $*"\n');
chmodSync(join(binDir, "npm"), 0o755);

const daemonHomes: string[] = [];
const daemonPids = new Set<number>();
const agentPids = new Set<number>();
const sshPidFiles: string[] = [];

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function killGroup(pid: number) {
  try { process.kill(-pid, "SIGKILL"); } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
}

function cleanupSync() {
  for (const pid of agentPids) killGroup(pid);
  for (const f of sshPidFiles) {
    try {
      for (const line of readFileSync(f, "utf8").split("\n")) {
        const pid = Number(line.trim());
        if (pid > 0) killGroup(pid);
      }
    } catch {}
  }
  for (const h of daemonHomes) {
    try {
      const pid = Number(readFileSync(join(h, ".cc-remote/daemon.pid"), "utf8").trim());
      if (pid > 0) daemonPids.add(pid);
    } catch {}
  }
  for (const pid of daemonPids) try { process.kill(pid, "SIGKILL"); } catch {}
  try { rmSync(runRoot, { recursive: true, force: true }); } catch {}
}

process.on("exit", cleanupSync);
process.on("SIGINT", () => { cleanupSync(); process.exit(1); });
process.on("SIGTERM", () => { cleanupSync(); process.exit(1); });

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

type ToolCallSpec = { name: string; input: (ctx: { ws: string; ext: string }) => Record<string, unknown> };
type StepSpec = {
  id: string;
  hasToolResult?: boolean;
  calls?: ToolCallSpec[];
  text?: string;
};
type TrajectorySpec = {
  name: string;
  protocolVersion?: 1 | 2;
  chunkDelayMs?: number;
  streaming?: boolean;
  permissionMode: "bypassPermissions" | "default";
  clientCapabilities: Record<string, unknown>;
  setupFiles: (ws: string, ext: string) => void;
  prompt: string;
  steps: StepSpec[];
  onPermission?: (req: any) => string;
  onTrackUpdate?: (ctx: { track: "native" | "remote"; update: any; sshPidLog?: string; triggerKillOnce: (fn: () => void) => void }) => void;
  assertTrack?: (ctx: { track: "native" | "remote"; rawEvents: any[]; sshPidLog?: string }) => void;
};

const LOCAL_TOOLS = new Set(["Read", "Write", "Edit", "Bash", "PowerShell", "Glob", "Grep", "NotebookEdit"]);
const SERVER_TOOL_RE = /^(web_search|web_fetch|code_execution|tool_search_tool_[a-z0-9]+)_|^mcp_toolset$/;

function sanitizeSystemContent(val: unknown): any[] {
  const arr = typeof val === "string" ? [{ type: "text", text: val }] : Array.isArray(val) ? val : [];
  return arr.flatMap((b) => {
    if (!b || typeof b !== "object") return [];
    if (b.type === "text" && (!b.text || typeof b.text !== "string")) return [];
    return [b];
  });
}

function sanitizeMessages(messages: any[]) {
  const liftedSystem: any[] = [];
  const clean: any[] = [];
  for (const m of messages) {
    if (m?.role === "system") {
      liftedSystem.push(...sanitizeSystemContent(m.content));
      continue;
    }
    if (Array.isArray(m?.content)) {
      const nextContent = m.content.filter((b: any) => !(b?.type === "text" && b.text === ""));
      clean.push({ ...m, content: nextContent.length ? nextContent : [{ type: "text", text: " " }] });
    } else {
      clean.push(m);
    }
  }
  return { liftedSystem, clean };
}

function buildRules(steps: StepSpec[], ctx: { ws: string; ext: string }, useMcp: boolean, chunkDelayMs = 0) {
  return {
    strict: true,
    timing: { ttftMs: 0, chunkDelayMs },
    rules: steps.map((s) => ({
      id: s.id,
      times: 1,
      match: { format: "anthropic-messages", ...(s.hasToolResult !== undefined ? { hasToolResult: s.hasToolResult } : {}) },
      reply: s.calls
        ? s.calls.map((c) => ({
            type: "tool_call",
            name: useMcp && LOCAL_TOOLS.has(c.name) ? `mcp__cc__${c.name}` : c.name,
            arguments: c.input(ctx),
          }))
        : [{ type: "text", text: s.text ?? "Done." }],
    })),
  };
}

function sseFromText(model: string, text: string) {
  const frames = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_aux", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  return new Response(frames.join(""), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

const emu = await createEmulator({ service: "ai", port: 0 });
let activeRun: { steps: StepSpec[]; ctx: { ws: string; ext: string }; chunkDelayMs: number; loaded: boolean } | undefined;

const adapter = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method !== "POST" || !url.pathname.endsWith("/messages")) return Response.json({});
    const body: any = await req.json();
    const isAux = !Array.isArray(body.tools) || body.tools.length === 0 || body.output_config?.format?.type === "json_schema";
    if (isAux) {
      const text = '{"title":"Parity Session"}';
      if (body.stream) return sseFromText(body.model ?? "claude-sonnet-4-6", text);
      return Response.json({
        id: "msg_aux",
        type: "message",
        role: "assistant",
        model: body.model ?? "claude-sonnet-4-6",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    if (!activeRun) return new Response("No active trajectory", { status: 500 });
    if (!activeRun.loaded) {
      activeRun.loaded = true;
      const useMcp = body.tools.some((t: any) => typeof t?.name === "string" && t.name.startsWith("mcp__cc__"));
      const rules = buildRules(activeRun.steps, activeRun.ctx, useMcp, activeRun.chunkDelayMs);
      const put = await fetch(`${emu.url}/_ai/rules`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rules),
      });
      if (!put.ok) return new Response(`Failed to set emulate rules: ${await put.text()}`, { status: 500 });
    }
    const { liftedSystem, clean } = sanitizeMessages(body.messages ?? []);
    const topSys = sanitizeSystemContent(body.system);
    const mergedSys = [...topSys, ...liftedSystem];
    if (mergedSys.length) body.system = mergedSys;
    else delete body.system;
    body.messages = clean;
    if (Array.isArray(body.tools)) {
      body.tools = body.tools.filter((t: any) => !t?.type || !SERVER_TOOL_RE.test(String(t.type)));
    }
    const upstream = await fetch(`${emu.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  },
});
const ADAPTER_URL = `http://127.0.0.1:${adapter.port}`;

async function runCli(home: string, args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, MAIN_TS, ...args], {
    env: { ...process.env, HOME: home, CC_REMOTE_NO_SYSTEMD: "1", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`cc-remote ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
}

async function runTrack(spec: TrajectorySpec, track: "native" | "remote", variantTag: string) {
  const tag = `${spec.name.replace(/[^a-zA-Z0-9]+/g, "_")}-${variantTag}-${track}`;
  const dir = join(runRoot, tag);
  const ws = join(dir, "ws");
  const ext = join(dir, "ext");
  const localHome = join(dir, "local-home");
  const stderrLog = join(dir, "agent.stderr.log");
  mkdirSync(ws, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(localHome, { recursive: true });
  spec.setupFiles(ws, ext);

  await fetch(`${emu.url}/_ai/reset`, { method: "POST" });
  activeRun = { steps: spec.steps, ctx: { ws, ext }, chunkDelayMs: spec.chunkDelayMs ?? 0, loaded: false };

  let fakeHostHome: string | undefined;
  let sshPidLog: string | undefined;
  let sshWrap: string | undefined;
  const commonEnv: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    ANTHROPIC_BASE_URL: ADAPTER_URL,
    ANTHROPIC_API_KEY: "sk-ant-emulate-test",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
  };

  if (track === "remote") {
    fakeHostHome = join(dir, "fake-host");
    mkdirSync(join(fakeHostHome, ".local/bin"), { recursive: true });
    daemonHomes.push(fakeHostHome);
    await runCli(fakeHostHome, ["daemon", "install"], commonEnv);
    const pid = Number(readFileSync(join(fakeHostHome, ".cc-remote/daemon.pid"), "utf8").trim());
    if (pid > 0) daemonPids.add(pid);

    sshPidLog = join(dir, "attach-ssh.pids");
    sshPidFiles.push(sshPidLog);
    sshWrap = join(dir, "ssh.sh");
    writeFileSync(
      sshWrap,
      `#!/bin/sh
export FAKE_HOST_HOME=${JSON.stringify(fakeHostHome)}
export REAL_HOME=${JSON.stringify(process.env.HOME ?? "")}
export CLAUDE_CONFIG_DIR=${JSON.stringify(join(fakeHostHome, ".claude"))}
export ANTHROPIC_BASE_URL=${JSON.stringify(ADAPTER_URL)}
export ANTHROPIC_API_KEY="sk-ant-emulate-test"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1"
export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION="false"
export PATH=${JSON.stringify(commonEnv.PATH)}
case "$*" in *attach*) echo $$ >> ${JSON.stringify(sshPidLog)} ;; esac
exec ${JSON.stringify(FAKESSH)} "$@"
`,
    );
    chmodSync(sshWrap, 0o755);
  }

  const stderrFd = openSync(stderrLog, "a");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...commonEnv,
    HOME: localHome,
    CLAUDE_CONFIG_DIR: join(localHome, ".claude"),
    CC_REMOTE_CACHE_DIR: join(dir, "cache"),
    ...(track === "native"
      ? { CLAUDE_CODE_EXECUTABLE: CLAUDE_BIN }
      : { CC_REMOTE_SSH: sshWrap, CC_REMOTE_NO_SYSTEMD: "1" }),
  };
  const child = spawn(
    process.execPath,
    track === "native" ? [ACP_JS] : [MAIN_TS, "--host", "fakehost"],
    {
      cwd: ws,
      detached: true,
      stdio: ["pipe", "pipe", stderrFd],
      env,
    },
  );
  closeSync(stderrFd);
  if (child.pid) agentPids.add(child.pid);

  let rpcId = 0;
  let killedTrigger = false;
  const pending = new Map<number, (r: any) => void>();
  const rawEvents: any[] = [];
  let onIdleUpdate: ((u: any) => void) | undefined;
  const send = (m: object) => {
    if (child.stdin?.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  };
  const call = (method: string, params: any, timeoutMs = 20_000) =>
    new Promise<any>((resolve, reject) => {
      const i = ++rpcId;
      const t = setTimeout(() => {
        pending.delete(i);
        const stderrTail = existsSync(stderrLog) ? readFileSync(stderrLog, "utf8").slice(-1500) : "";
        reject(new Error(`${tag} RPC timeout on ${method}. stderr:\n${stderrTail}`));
      }, timeoutMs);
      pending.set(i, (r) => {
        clearTimeout(t);
        resolve(r);
      });
      send({ id: i, method, params });
    });

  const rl = createInterface({ input: child.stdout! });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method) {
      pending.get(m.id)?.(m);
      pending.delete(m.id);
      return;
    }
    if (m.method === "session/request_permission") {
      rawEvents.push({ type: "permission", params: m.params, ts: Date.now() });
      const chosen = spec.onPermission?.(m.params) ?? m.params.options?.[0]?.optionId;
      send({ id: m.id, result: { outcome: { outcome: "selected", optionId: chosen } } });
      return;
    }
    if (m.method === "session/update") {
      const u = m.params?.update;
      if (u?.sessionUpdate === "state_update" && u.state === "idle") {
        onIdleUpdate?.(u);
      }
      if (
        u?.sessionUpdate === "tool_call" ||
        u?.sessionUpdate === "tool_call_update" ||
        u?.sessionUpdate === "agent_message_chunk" ||
        u?.sessionUpdate === "terminal_update" ||
        u?.sessionUpdate === "terminal_output_chunk"
      ) {
        rawEvents.push({ type: "update", sessionId: m.params.sessionId, update: u, ts: Date.now() });
        spec.onTrackUpdate?.({
          track,
          update: u,
          sshPidLog,
          triggerKillOnce: (fn) => {
            if (!killedTrigger) {
              killedTrigger = true;
              fn();
            }
          },
        });
      }
      return;
    }
    if (m.id !== undefined && m.method) {
      send({ id: m.id, error: { code: -32601, message: "unsupported" } });
    }
  });

  try {
    const proto = spec.protocolVersion ?? 1;
    const init = await call(
      "initialize",
      proto === 2
        ? { protocolVersion: 2, info: { name: "acp-parity", version: "1.0.0" }, capabilities: spec.clientCapabilities }
        : { protocolVersion: 1, clientCapabilities: spec.clientCapabilities },
    );
    assert(!init.error, `${tag} initialize error: ${JSON.stringify(init.error)}`);
    if (proto === 2) assert(init.result?.protocolVersion === 2, `${tag} expected protocolVersion 2, got ${JSON.stringify(init.result)}`);
    const sess = await call("session/new", {
      cwd: ws,
      mcpServers: [],
      ...(proto === 2
        ? { configOptions: [{ configId: "mode", type: "id", value: spec.permissionMode }] }
        : {}),
      _meta: {
        claudeCode: {
          options: {
            permissionMode: spec.permissionMode,
            tools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep", "NotebookEdit"],
          },
        },
      },
    });
    assert(!sess.error && sess.result?.sessionId, `${tag} session/new error: ${JSON.stringify(sess.error)}`);
    if (proto === 1) {
      const modeRes = await call("session/set_mode", { sessionId: sess.result.sessionId, modeId: spec.permissionMode });
      assert(!modeRes.error, `${tag} session/set_mode error: ${JSON.stringify(modeRes.error)}`);
    }
    const idleDone = proto === 2
      ? new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => {
            onIdleUpdate = undefined;
            const stderrTail = existsSync(stderrLog) ? readFileSync(stderrLog, "utf8").slice(-1500) : "";
            reject(new Error(`${tag} timeout waiting for v2 state_update idle. stderr:\n${stderrTail}`));
          }, 30_000);
          onIdleUpdate = (u) => {
            clearTimeout(t);
            onIdleUpdate = undefined;
            if (u.stopReason && u.stopReason !== "end_turn") {
              reject(new Error(`${tag} v2 turn ended with stopReason=${u.stopReason}: ${JSON.stringify(u.error ?? u)}`));
            } else {
              resolve();
            }
          };
        })
      : Promise.resolve();
    const promptRes = await call("session/prompt", {
      sessionId: sess.result.sessionId,
      prompt: [{ type: "text", text: spec.prompt }],
    }, 30_000);
    assert(!promptRes.error, `${tag} session/prompt error: ${JSON.stringify(promptRes.error)}`);
    await idleDone;
    if (proto === 2) {
      await call("session/close", { sessionId: sess.result.sessionId }, 5_000).catch(() => {});
    }

    // Check internal cc server hidden via authenticate/mcp_status? We also verify no cc/mcp leak in rawEvents.
    spec.assertTrack?.({ track, rawEvents, sshPidLog });

    if (track === "remote") {
      const rawJson = JSON.stringify(rawEvents);
      assert(!rawJson.includes("mcp__cc__"), `${tag} leaked mcp__cc__ prefix in ACP stream`);
      assert(!rawJson.includes('"mcpServer"'), `${tag} leaked mcpServer in ACP stream`);
      assert(!rawJson.includes('"is_mcp_tool_call"'), `${tag} leaked is_mcp_tool_call in ACP stream`);
      assert(!rawJson.includes('"mcp":{'), `${tag} leaked air.mcp in ACP stream`);
    }
    return { rawEvents, ws, ext };
  } finally {
    rl.close();
    try { child.stdin?.end(); } catch {}
    await new Promise<void>((res) => {
      if (child.exitCode !== null || child.signalCode !== null) return res();
      const t = setTimeout(res, 1500);
      child.once("exit", () => { clearTimeout(t); res(); });
    });
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      killGroup(child.pid);
      await new Promise<void>((res) => {
        if (child.exitCode !== null || child.signalCode !== null) return res();
        const t = setTimeout(res, 1000);
        child.once("exit", () => { clearTimeout(t); res(); });
      });
    }
    if (fakeHostHome && existsSync(join(fakeHostHome, ".cc-remote/daemon.sock"))) {
      await runCli(fakeHostHome, ["daemon", "stop"], commonEnv).catch(() => {});
    }
    activeRun = undefined;
  }
}

function normalizeEvents(rawEvents: any[], ws: string, ext: string) {
  const tcMap = new Map<string, string>();
  const mapTc = (id: unknown) => {
    if (typeof id !== "string" || !id) return id;
    if (!tcMap.has(id)) tcMap.set(id, `<TC_${tcMap.size + 1}>`);
    return tcMap.get(id)!;
  };
  const extBase = basename(ext);
  const normStr = (s: string): string =>
    s
      .replaceAll(ws, "<WS>")
      .replaceAll(ext, "<EXT>")
      .replaceAll(`in ${extBase}/`, "in <EXT_BASE>/")
      .replaceAll(`from ${extBase}/`, "from <EXT_BASE>/")
      .replace(/\bcell [0-9a-f]{8}\b/g, "cell <CELL_ID>")
      .replace(/<cell id="[0-9a-f]{8}">/g, '<cell id="<CELL_ID>">')
      .replace(/<\/cell id="[0-9a-f]{8}">/g, '</cell id="<CELL_ID>">');

  /** Optional internal CLI telemetry/accounting keys on PostToolUse `toolResponse` that do not affect ACP rendering. */
  const CLI_TELEMETRY_RESPONSE_KEYS = new Set([
    "noOutputExpected",
    "isImage",
    "totalMatches",
    "countIsComplete",
    "totalFiles",
    "totalLines",
    "old_cell_type",
    "contentNotInModelContext",
  ]);

  const normToolResponse = (tr: any, toolName?: string): any => {
    if (!tr || typeof tr !== "object" || Array.isArray(tr)) return tr;
    const out: Record<string, any> = {};
    for (const k of Object.keys(tr).sort()) {
      const v = tr[k];
      if (CLI_TELEMETRY_RESPONSE_KEYS.has(k)) continue;
      if (k === "error" && v === "") continue;
      if (k === "userModified" && tr.type !== undefined) continue;
      if (k === "durationMs") { out[k] = "<MS>"; continue; }
      if (k === "cell_id" && typeof v === "string" && /^[0-9a-f]{8}$/.test(v)) { out[k] = "<CELL_ID>"; continue; }
      if ((k === "original_file" || k === "updated_file") && typeof v === "string") {
        // Normalize notebook JSON whitespace, equivalent string/string[] cell source, & generated 8-hex cell id
        try {
          const parsed = JSON.parse(v);
          if (Array.isArray(parsed.cells)) {
            parsed.cells = parsed.cells.map((c: any) => ({
              ...c,
              ...(typeof c?.id === "string" && /^[0-9a-f]{8}$/.test(c.id) ? { id: "<CELL_ID>" } : {}),
              ...(Array.isArray(c?.source) ? { source: c.source.join("") } : {}),
            }));
          }
          out[k] = normValue(parsed);
          continue;
        } catch {}
      }
      if ((toolName === "Glob" || toolName === "Grep") && k === "filenames" && Array.isArray(v)) {
        out[k] = v.map((p) => (typeof p === "string" ? normStr(p).replace(/^<WS>\//, "") : p));
        continue;
      }
      if (toolName === "Grep" && k === "content" && typeof v === "string") {
        out[k] = normStr(v).replaceAll("<WS>/", "");
        continue;
      }
      out[k] = normValue(v);
    }
    return out;
  };

  const normValue = (v: any, toolName?: string): any => {
    if (typeof v === "string") return normStr(v);
    if (Array.isArray(v)) return v.map((x) => normValue(x, toolName));
    if (v && typeof v === "object") {
      const keys = Object.keys(v).sort();
      const o: Record<string, any> = {};
      for (const k of keys) {
        const val = v[k];
        if (k === "toolCallId" || k === "terminalId" || k === "terminal_id") { o[k] = mapTc(val); continue; }
        if (k === "sessionId") { o[k] = "<SESSION>"; continue; }
        if (k === "cell_id" && typeof val === "string" && /^[0-9a-f]{8}$/.test(val)) { o[k] = "<CELL_ID>"; continue; }
        if (k === "toolResponse") { o[k] = normToolResponse(val, v.toolName ?? toolName); continue; }
        o[k] = normValue(val, v.toolName ?? toolName);
      }
      return o;
    }
    return v;
  };

  // Coalesce consecutive agent_message_chunk updates and partial input_json_delta rawInput streaming chunks,
  // while keeping every tool_call, result/hook tool_call_update, and permission frame intact.
  const out: any[] = [];
  for (const ev of rawEvents) {
    if (ev.type === "permission") {
      const p = normValue(ev.params);
      if (Array.isArray(p.options)) {
        p.options = p.options.map((opt: any) =>
          opt.optionId === "allow-with-updates" && typeof opt.name === "string"
            ? { ...opt, name: opt.name.replace(/ \* commands$/, " commands") }
            : opt,
        );
      }
      out.push({ type: "permission", params: p });
      continue;
    }
    const u = normValue(ev.update);
    if (u.sessionUpdate === "terminal_update" && typeof u.output?.data === "string") {
      const decoded = Buffer.from(u.output.data, "base64").toString("utf8");
      u.output.data = Buffer.from(normStr(decoded), "utf8").toString("base64");
    } else if (u.sessionUpdate === "terminal_output_chunk" && typeof u.data === "string") {
      const decoded = Buffer.from(u.data, "base64").toString("utf8");
      u.data = Buffer.from(normStr(decoded), "utf8").toString("base64");
    }
    if (u.sessionUpdate === "agent_message_chunk") {
      const prev = out.at(-1);
      if (prev?.type === "agent_text") prev.text += u.content?.text ?? "";
      else out.push({ type: "agent_text", text: u.content?.text ?? "" });
      continue;
    }
    // Collapse intermediate partial input_json_delta updates that repeat the same toolCallId before completion
    if (
      u.sessionUpdate === "tool_call_update" &&
      u.rawInput !== undefined &&
      !u.status &&
      !u.content &&
      !u._meta?.terminal_output &&
      !u._meta?.terminal_output_delta &&
      !u._meta?.claudeCode?.toolResponse
    ) {
      let prev: any;
      for (let i = out.length - 1; i >= 0; i--) {
        const item = out[i];
        const tcId = item?.type === "update" ? item.update.toolCallId
          : item?.type === "permission" ? (item.params?.toolCall?.toolCallId ?? item.params?.subject?.toolCall?.toolCallId)
          : undefined;
        if (tcId === u.toolCallId) { prev = item; break; }
      }
      if (
        prev?.type === "update" &&
        prev.update.sessionUpdate === "tool_call_update" &&
        prev.update.rawInput !== undefined &&
        !prev.update.status &&
        !prev.update.content &&
        !prev.update._meta?.terminal_output &&
        !prev.update._meta?.terminal_output_delta &&
        !prev.update._meta?.claudeCode?.toolResponse
      ) {
        prev.update = { ...prev.update, ...u };
        continue;
      }
    }
    out.push({ type: "update", update: u });
  }
  return out;
}

const NO_TERMINAL_CAPS = {};
const STANDARD_CAPS = { terminal: true, _meta: { terminal_output: true } };
const TERMINAL_DELTA_CAPS = { terminal: true, _meta: { terminal_output: true, terminal_output_delta: true } };
const AIR_CAPS = {
  terminal: true,
  _meta: {
    terminal_output: true,
    jetbrains: { air: { version: 1, capabilities: ["diffPatch", "rawInputRendering"] } },
  },
};

function collapseStreaming(normEvents: any[]) {
  const isV1PureTerminalOutput = (u: any) =>
    u?.sessionUpdate === "tool_call_update" &&
    !u.status &&
    !u.content &&
    !u.rawInput &&
    !u._meta?.terminal_exit &&
    !u._meta?.claudeCode &&
    (u._meta?.terminal_output !== undefined || u._meta?.terminal_output_delta !== undefined);

  const v1Outputs = new Map<string, string>();
  const v1LastIdx = new Map<string, number>();
  const v2ReplacedTerminals = new Set<string>();
  normEvents.forEach((ev, idx) => {
    if (ev.type !== "update") return;
    const u = ev.update;
    if (isV1PureTerminalOutput(u)) {
      const tcId = String(u.toolCallId);
      if (u._meta?.terminal_output) {
        v1Outputs.set(tcId, String(u._meta.terminal_output.data ?? ""));
      } else if (u._meta?.terminal_output_delta) {
        v1Outputs.set(tcId, (v1Outputs.get(tcId) ?? "") + String(u._meta.terminal_output_delta.data ?? ""));
      }
      v1LastIdx.set(tcId, idx);
    }
    if (u?.sessionUpdate === "terminal_update" && u.output?.data !== undefined) {
      v2ReplacedTerminals.add(String(u.terminalId));
    }
  });

  const collapsed: any[] = [];
  normEvents.forEach((ev, idx) => {
    if (ev.type !== "update") { collapsed.push(ev); return; }
    const u = ev.update;
    if (isV1PureTerminalOutput(u)) {
      const tcId = String(u.toolCallId);
      if (v1LastIdx.get(tcId) === idx) {
        collapsed.push({
          type: "update",
          update: {
            _meta: { terminal_output: { data: v1Outputs.get(tcId) ?? "", terminal_id: tcId } },
            sessionUpdate: "tool_call_update",
            toolCallId: tcId,
          },
        });
      }
      return;
    }
    if (u?.sessionUpdate === "terminal_output_chunk" && v2ReplacedTerminals.has(String(u.terminalId))) {
      return;
    }
    collapsed.push(ev);
  });
  return collapsed;
}

const sampleNb = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { language_info: { name: "python" } },
  cells: [
    { id: "intro", cell_type: "markdown", metadata: {}, source: ["# Notebook\n"] },
    {
      id: "calc",
      cell_type: "code",
      metadata: {},
      execution_count: 1,
      source: ["1 + 1"],
      outputs: [{ output_type: "execute_result", data: { "text/plain": ["2"] }, metadata: {}, execution_count: 1 }],
    },
  ],
};

const trajectories: TrajectorySpec[] = [
  {
    name: "1. Explore -> Edit -> Fail -> Fix",
    permissionMode: "bypassPermissions",
    clientCapabilities: STANDARD_CAPS,
    setupFiles: (ws) => {
      mkdirSync(join(ws, "src"), { recursive: true });
      mkdirSync(join(ws, "notes"), { recursive: true });
      mkdirSync(join(ws, "assets"), { recursive: true });
      const lines = Array.from({ length: 12 }, (_, i) => `const line${i + 1} = ${i === 0 || i === 11 ? "FACTOR" : i + 1};`);
      writeFileSync(join(ws, "src/calc.ts"), `${lines.join("\n")}\n`);
      writeFileSync(join(ws, "notes/empty.txt"), "");
      writeFileSync(join(ws, "assets/pixel.png"), PNG_1X1);
    },
    prompt: "Explore, edit calc.ts, run failing and passing commands.",
    steps: [
      {
        id: "t1-s1",
        calls: [
          { name: "Glob", input: () => ({ pattern: "src/*.ts" }) },
          { name: "Grep", input: ({ ws }) => ({ pattern: "FACTOR", path: join(ws, "src"), output_mode: "content" }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/calc.ts"), offset: 2, limit: 4 }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/calc.ts"), offset: 50, limit: 2 }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "notes/empty.txt") }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "assets/pixel.png") }) },
        ],
      },
      {
        id: "t1-s1b",
        hasToolResult: true,
        calls: [
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/calc.ts") }) },
        ],
      },
      {
        id: "t1-s2",
        hasToolResult: true,
        calls: [
          { name: "Edit", input: ({ ws }) => ({ file_path: join(ws, "src/calc.ts"), old_string: "const line5 = 5;", new_string: "const line5 = 50;" }) },
        ],
      },
      {
        id: "t1-s3",
        hasToolResult: true,
        calls: [
          { name: "Edit", input: ({ ws }) => ({ file_path: join(ws, "src/calc.ts"), old_string: "FACTOR", new_string: "SCALE", replace_all: true }) },
          { name: "Bash", input: () => ({ command: "echo FAIL calc; exit 1", description: "Run failing test" }) },
        ],
      },
      {
        id: "t1-s4",
        hasToolResult: true,
        calls: [
          { name: "Bash", input: () => ({ command: "echo PASS calc", description: "Run passing test" }) },
          { name: "Bash", input: () => ({ command: "mkdir -p build/out", description: "Create build dir" }) },
        ],
      },
      { id: "t1-s5", hasToolResult: true, text: "Trajectory 1 complete." },
    ],
    assertTrack: ({ track, rawEvents }) => {
      const updates = rawEvents.filter((e) => e.type === "update").map((e) => e.update);
      // Verify Bash exit_code === 1 on failing test and clean empty output on mkdir -p
      const exits = updates.filter((u) => u._meta?.terminal_exit).map((u) => u._meta.terminal_exit.exit_code);
      assert(exits.includes(1) && exits.filter((c) => c === 0).length === 2, `${track}: unexpected bash exit codes ${JSON.stringify(exits)}`);
      assert(!JSON.stringify(updates).includes("(No output)"), `${track}: silent Bash polluted ACP with (No output)`);
      // Verify Edit PostToolUse produced 3-line context diff + locations[].line > 1
      const editDiffUpdates = updates.filter((u) => Array.isArray(u.content) && u.content.some((c: any) => c.type === "diff") && u.locations?.some((l: any) => l.line > 1));
      assert(editDiffUpdates.length >= 2, `${track}: expected structured diff updates with locations[].line > 1`);
    },
  },
  {
    name: "2. Write create/update + NotebookEdit workflow",
    permissionMode: "bypassPermissions",
    clientCapabilities: STANDARD_CAPS,
    setupFiles: (ws) => {
      const lines = Array.from({ length: 10 }, (_, i) => `row-${i + 1}`);
      writeFileSync(join(ws, "existing.txt"), `${lines.join("\n")}\n`);
      writeFileSync(join(ws, "notebook.ipynb"), JSON.stringify(sampleNb, null, 1) + "\n");
    },
    prompt: "Create and overwrite files and edit the notebook.",
    steps: [
      {
        id: "t2-s1",
        calls: [
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "existing.txt") }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "notebook.ipynb") }) },
        ],
      },
      {
        id: "t2-s2",
        hasToolResult: true,
        calls: [
          { name: "Write", input: ({ ws }) => ({ file_path: join(ws, "created.ts"), content: "export const created = true;\n" }) },
          {
            name: "Write",
            input: ({ ws }) => ({
              file_path: join(ws, "existing.txt"),
              content: `${Array.from({ length: 10 }, (_, i) => (i === 4 ? "row-5-updated" : `row-${i + 1}`)).join("\n")}\n`,
            }),
          },
          { name: "NotebookEdit", input: ({ ws }) => ({ notebook_path: join(ws, "notebook.ipynb"), cell_id: "calc", new_source: "2 + 2" }) },
        ],
      },
      {
        id: "t2-s3",
        hasToolResult: true,
        calls: [
          { name: "NotebookEdit", input: ({ ws }) => ({ notebook_path: join(ws, "notebook.ipynb"), cell_id: "intro", new_source: "x = 1\ny = 2", cell_type: "code", edit_mode: "insert" }) },
        ],
      },
      {
        id: "t2-s4",
        hasToolResult: true,
        calls: [
          { name: "NotebookEdit", input: ({ ws }) => ({ notebook_path: join(ws, "notebook.ipynb"), cell_id: "intro", new_source: "", edit_mode: "delete" }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "notebook.ipynb") }) },
        ],
      },
      { id: "t2-s5", hasToolResult: true, text: "Trajectory 2 complete." },
    ],
    assertTrack: ({ track, rawEvents }) => {
      const updates = rawEvents.filter((e) => e.type === "update").map((e) => e.update);
      const overwriteDiff = updates.find((u) => u._meta?.claudeCode?.toolResponse?.type === "update");
      assert(overwriteDiff, `${track}: missing Write update PostToolUse`);
      assert(overwriteDiff.content?.[0]?.oldText !== null && overwriteDiff.content?.[0]?.oldText.includes("row-5"), `${track}: Write overwrite did not emit context diff`);
    },
  },
  {
    name: "3. Permission matrix (Standard & AIR)",
    permissionMode: "default",
    clientCapabilities: STANDARD_CAPS,
    setupFiles: (ws, ext) => {
      mkdirSync(join(ws, "src"), { recursive: true });
      writeFileSync(join(ws, "src/config.ts"), "export const mode = 'dev';\n");
      writeFileSync(join(ext, "note.txt"), "external\n");
    },
    prompt: "Run edits inside and outside workspace and run npm test.",
    steps: [
      {
        id: "t3-s1",
        calls: [{ name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/config.ts") }) }],
      },
      {
        id: "t3-s2",
        hasToolResult: true,
        calls: [{ name: "Edit", input: ({ ws }) => ({ file_path: join(ws, "src/config.ts"), old_string: "'dev'", new_string: "'prod'" }) }],
      },
      {
        id: "t3-s3",
        hasToolResult: true,
        calls: [{ name: "Edit", input: ({ ext }) => ({ file_path: join(ext, "ext-mod.ts"), old_string: "", new_string: "export const ok = 1;\n" }) }],
      },
      {
        id: "t3-s4",
        hasToolResult: true,
        calls: [{ name: "Edit", input: ({ ext }) => ({ file_path: join(ext, "ext-mod.ts"), old_string: "ok = 1", new_string: "ok = 2" }) }],
      },
      {
        id: "t3-s5",
        hasToolResult: true,
        calls: [{ name: "Bash", input: () => ({ command: "npm test", description: "Run tests" }) }],
      },
      { id: "t3-s6", hasToolResult: true, text: "Trajectory 3 complete." },
    ],
    onPermission: (params) => {
      const title = String(params.toolCall?.title ?? "");
      if (title.includes("ext-mod.ts")) {
        return params.options.find((o: any) => o.optionId === "allow-with-updates")?.optionId ?? params.options[0].optionId;
      }
      return params.options.find((o: any) => o.optionId === "allow-once")?.optionId ?? params.options[0].optionId;
    },
    assertTrack: ({ track, rawEvents }) => {
      const perms = rawEvents.filter((e) => e.type === "permission").map((e) => e.params);
      assert(perms.length === 3, `${track}: expected 3 permission prompts (in-ws Edit, out-ws Edit, Bash), got ${perms.length}`);
      assert(perms[0]!.options.some((o: any) => o.name === "Yes, allow all edits during this session"), `${track}: missing acceptEdits option`);
      assert(perms[1]!.options.some((o: any) => o.name.startsWith("Yes, allow all edits in ") && o.name.endsWith("during this session")), `${track}: missing addDirectories option`);
      assert(perms[2]!.options.some((o: any) => o.name.includes("npm test")), `${track}: missing npm test prefix option`);
      const serialized = JSON.stringify(rawEvents);
      assert(
        !serialized.includes("mcpServer") &&
          !serialized.includes("is_mcp_tool_call") &&
          !serialized.includes("mcp__cc__") &&
          !serialized.includes('"mcp"'),
        `${track}: unexpected MCP leakage in raw ACP events`,
      );
    },
  },
  {
    name: "4. Concurrent multi-tool + daemon kill -9 ssh reconnect",
    chunkDelayMs: 60,
    permissionMode: "bypassPermissions",
    clientCapabilities: STANDARD_CAPS,
    setupFiles: (ws) => {
      mkdirSync(join(ws, "src"), { recursive: true });
      writeFileSync(join(ws, "src/a.ts"), "export const ALPHA = 1;\n");
      writeFileSync(join(ws, "src/b.ts"), "export const BETA = 2;\n");
      writeFileSync(join(ws, "src/c.ts"), "export const GAMMA = 3;\n");
    },
    prompt: "Read and grep files concurrently, then summarize.",
    steps: [
      {
        id: "t4-s1",
        calls: [
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/a.ts") }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/b.ts") }) },
          { name: "Grep", input: ({ ws }) => ({ pattern: "ALPHA", path: join(ws, "src/a.ts"), output_mode: "content" }) },
          { name: "Grep", input: ({ ws }) => ({ pattern: "BETA", path: join(ws, "src/b.ts"), output_mode: "files_with_matches" }) },
        ],
      },
      {
        id: "t4-s2",
        hasToolResult: true,
        calls: [{ name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/c.ts") }) }],
      },
      {
        id: "t4-s3",
        hasToolResult: true,
        text: "All concurrent reads and greps finished cleanly across daemon SSH reconnect.",
      },
    ],
    onTrackUpdate: ({ track, update, sshPidLog, triggerKillOnce }) => {
      if (
        track === "remote" &&
        sshPidLog &&
        ((update.sessionUpdate === "tool_call" && String(update.title ?? "").includes("c.ts")) ||
          update.sessionUpdate === "agent_message_chunk")
      ) {
        triggerKillOnce(() => {
          const pids = readFileSync(sshPidLog, "utf8").trim().split("\n").map(Number).filter((n) => n > 0);
          const target = pids.at(-1);
          if (target) try { process.kill(target, "SIGKILL"); } catch {}
        });
      }
    },
    assertTrack: ({ track, sshPidLog }) => {
      if (track === "remote" && sshPidLog) {
        const pids = readFileSync(sshPidLog, "utf8").trim().split("\n").filter(Boolean);
        assert(pids.length >= 2, `Expected daemon reconnect (>=2 attach ssh PIDs), got ${pids.length}`);
      }
    },
  },
  {
    name: "5. ACP v2 Read/Write/Edit/Bash + permissions",
    protocolVersion: 2,
    permissionMode: "default",
    clientCapabilities: {},
    setupFiles: (ws) => {
      mkdirSync(join(ws, "src"), { recursive: true });
      const lines = Array.from({ length: 10 }, (_, i) => `export const val${i + 1} = ${i + 1};`);
      writeFileSync(join(ws, "src/mod.ts"), `${lines.join("\n")}\n`);
      writeFileSync(join(ws, "existing.txt"), "before\nline2\n");
    },
    prompt: "Search, read, write, edit files, and run terminal commands in ACP v2.",
    steps: [
      {
        id: "t5-s1",
        calls: [
          { name: "Glob", input: () => ({ pattern: "src/*.ts" }) },
          { name: "Grep", input: ({ ws }) => ({ pattern: "val5", path: join(ws, "src"), output_mode: "content" }) },
          { name: "Read", input: ({ ws }) => ({ file_path: join(ws, "src/mod.ts"), offset: 2, limit: 4 }) },
        ],
      },
      {
        id: "t5-s2",
        hasToolResult: true,
        calls: [
          { name: "Write", input: ({ ws }) => ({ file_path: join(ws, "created.ts"), content: "export const created = 1;\n" }) },
          { name: "Write", input: ({ ws }) => ({ file_path: join(ws, "existing.txt"), content: "after\nline2\n" }) },
        ],
      },
      {
        id: "t5-s3",
        hasToolResult: true,
        calls: [
          { name: "Edit", input: ({ ws }) => ({ file_path: join(ws, "src/mod.ts"), old_string: "export const val5 = 5;", new_string: "export const val5 = 50;" }) },
        ],
      },
      {
        id: "t5-s4",
        hasToolResult: true,
        calls: [
          { name: "Bash", input: () => ({ command: "npm fail", description: "Failing v2 command" }) },
          { name: "Bash", input: () => ({ command: "npm test", description: "Passing v2 command" }) },
        ],
      },
      { id: "t5-s5", hasToolResult: true, text: "Trajectory 5 (ACP v2) complete." },
    ],
    onPermission: (params) => {
      const title = String(params.toolCall?.title ?? params.subject?.toolCall?.title ?? params.title ?? "");
      assert(title.length > 0, `Expected permission prompt title in ${JSON.stringify(params)}`);
      return params.options.find((o: any) => o.optionId === "allow-once")?.optionId ?? params.options[0].optionId;
    },
    assertTrack: ({ track, rawEvents }) => {
      const updates = rawEvents.filter((e) => e.type === "update").map((e) => e.update);
      const perms = rawEvents.filter((e) => e.type === "permission").map((e) => e.params);
      assert(perms.length === 5, `${track}: expected 5 v2 permission prompts (2x Write, Edit, 2x Bash), got ${perms.length}: ${JSON.stringify(perms.map((p) => p.title))}`);
      assert(perms.every((p) => p.subject?.type === "tool_call" && p.subject.toolCall?.toolCallId), `${track}: expected v2 permission subject.toolCall`);
      const globCall = updates.find((u) => u.name === "Glob");
      assert(globCall && updates.some((u) => u.toolCallId === globCall.toolCallId && u.title === "Find src/*.ts"), `${track}: expected plain-text v2 Glob title without backticks`);
      const v2Diffs = updates.filter((u) => Array.isArray(u.content) && u.content.some((c: any) => c.type === "diff" && Array.isArray(c.changes) && c.patch?.format === "git_patch"));
      assert(v2Diffs.length >= 3, `${track}: expected v2 git_patch diffs for Write/Edit, got ${v2Diffs.length}`);
      const editCall = updates.find((u) => u.name === "Edit");
      assert(editCall && updates.some((u) => u.toolCallId === editCall.toolCallId && u.locations?.some((l: any) => l.line > 1)), `${track}: expected Edit PostToolUse update with locations[].line > 1`);
      const exits = updates.filter((u) => u.sessionUpdate === "terminal_update" && u.exitStatus).map((u) => u.exitStatus.exitCode);
      assert(exits.includes(1) && exits.includes(0), `${track}: expected v2 terminal_update exit codes 1 and 0, got ${JSON.stringify(exits)}`);
    },
  },
  {
    name: "6. Segmented Bash live streaming (terminal_output_delta)",
    streaming: true,
    permissionMode: "bypassPermissions",
    clientCapabilities: TERMINAL_DELTA_CAPS,
    setupFiles: () => {},
    prompt: "Run a segmented streaming command and a failing command with stderr.",
    steps: [
      {
        id: "t6-s1",
        calls: [
          {
            name: "Bash",
            input: () => ({
              command: "printf 'seg-1\\n'; sleep 1.2; printf 'seg-2\\n'; sleep 1.2; printf 'seg-3\\n'; sleep 1.2; printf 'seg-4\\n'; sleep 1.2; printf 'seg-5\\n'",
              description: "Run segmented command",
            }),
          },
        ],
      },
      {
        id: "t6-s2",
        hasToolResult: true,
        calls: [
          {
            name: "Bash",
            input: () => ({
              command: "printf 'out-1\\n'; sleep 1.2; printf 'out-2\\n'; printf 'err-1\\n' >&2; exit 2",
              description: "Run failing stderr command",
            }),
          },
        ],
      },
      { id: "t6-s3", hasToolResult: true, text: "Trajectory 6 complete." },
    ],
    assertTrack: ({ track, rawEvents }) => {
      const updates = rawEvents.filter((e) => e.type === "update");
      const calls = updates.filter((e) => e.update.sessionUpdate === "tool_call");
      assert(calls.length === 2, `${track}: expected 2 Bash tool_calls, got ${calls.length}`);

      const tc1 = calls[0]!.update.toolCallId as string;
      const exitIdx1 = updates.findIndex((e) => e.update.toolCallId === tc1 && e.update._meta?.terminal_exit);
      assert(exitIdx1 > 0, `${track}: missing terminal_exit for step 1`);
      const exit1 = updates[exitIdx1]!;
      const preDeltas1 = updates
        .slice(0, exitIdx1)
        .filter((e) => e.update.toolCallId === tc1 && e.update._meta?.terminal_output_delta?.data);
      const minDeltas1 = track === "remote" ? 2 : 1;
      const minGapMs1 = track === "remote" ? 2000 : 400;
      assert(
        preDeltas1.length >= minDeltas1,
        `${track}: expected >=${minDeltas1} terminal_output_delta frames before terminal_exit, got ${preDeltas1.length}`,
      );
      const gap1 = exit1.ts - preDeltas1[0]!.ts;
      assert(gap1 >= minGapMs1, `${track}: expected first delta >=${minGapMs1}ms before exit, got ${gap1}ms`);
      const firstText1 = String(preDeltas1[0]!.update._meta.terminal_output_delta.data);
      assert(
        firstText1.includes("seg-1") && !firstText1.includes("seg-5"),
        `${track}: first delta must reflect early real output without seg-5, got ${JSON.stringify(firstText1)}`,
      );
      const snap1 = updates.findLast((e) => e.update.toolCallId === tc1 && e.update._meta?.terminal_output);
      assert(
        snap1?.update._meta.terminal_output.data === "seg-1\nseg-2\nseg-3\nseg-4\nseg-5",
        `${track}: unexpected final snapshot ${JSON.stringify(snap1?.update._meta?.terminal_output)}`,
      );
      assert(exit1.update._meta.terminal_exit.exit_code === 0, `${track}: expected exit_code 0`);

      const tc2 = calls[1]!.update.toolCallId as string;
      const exitIdx2 = updates.findIndex((e) => e.update.toolCallId === tc2 && e.update._meta?.terminal_exit);
      assert(exitIdx2 > 0, `${track}: missing terminal_exit for step 2`);
      const exit2 = updates[exitIdx2]!;
      const preDeltas2 = updates
        .slice(0, exitIdx2)
        .filter((e) => e.update.toolCallId === tc2 && e.update._meta?.terminal_output_delta?.data);
      if (track === "remote") {
        assert(preDeltas2.length >= 1, `remote: expected >=1 delta before exit on 1.2s failing command, got ${preDeltas2.length}`);
        assert(exit2.ts - preDeltas2[0]!.ts >= 400, `remote: expected >=400ms before exit on step 2, got ${exit2.ts - preDeltas2[0]!.ts}ms`);
        const firstText2 = String(preDeltas2[0]!.update._meta.terminal_output_delta.data);
        assert(firstText2.includes("out-1") && !firstText2.includes("out-2"), `remote: unexpected step 2 early delta ${JSON.stringify(firstText2)}`);
      }
      assert(exit2.update.status === "failed", `${track}: expected step 2 status failed, got ${exit2.update.status}`);
      assert(exit2.update._meta.terminal_exit.exit_code === 2, `${track}: expected step 2 exit_code 2`);
      const finalOut2 = updates
        .filter((e) => e.update.toolCallId === tc2)
        .map((e) => e.update._meta?.terminal_output?.data ?? e.update._meta?.terminal_output_delta?.data)
        .filter(Boolean)
        .at(-1);
      assert(
        typeof finalOut2 === "string" &&
          finalOut2.includes("Exit code 2") &&
          finalOut2.includes("out-1") &&
          finalOut2.includes("err-1") &&
          finalOut2.includes("out-2"),
        `${track}: unexpected step 2 final output ${JSON.stringify(finalOut2)}`,
      );
      console.log(`  [${track}] v1 delta: step1 preExitDeltas=${preDeltas1.length} (first->exit=${gap1}ms), step2 preExitDeltas=${preDeltas2.length}`);
    },
  },
  {
    name: "7. Terminal disabled (fenced console output, no terminal frames)",
    permissionMode: "bypassPermissions",
    clientCapabilities: NO_TERMINAL_CAPS,
    setupFiles: () => {},
    prompt: "Run passing and failing commands without terminal capability.",
    steps: [
      {
        id: "t7-s1",
        calls: [{ name: "Bash", input: () => ({ command: "printf 'plain-1\\n'; sleep 1.2; printf 'plain-2\\n'", description: "Passing non-terminal" }) }],
      },
      {
        id: "t7-s2",
        hasToolResult: true,
        calls: [{ name: "Bash", input: () => ({ command: "printf 'err-plain\\n' >&2; exit 3", description: "Failing non-terminal" }) }],
      },
      { id: "t7-s3", hasToolResult: true, text: "Trajectory 7 complete." },
    ],
    assertTrack: ({ track, rawEvents }) => {
      const serialized = JSON.stringify(rawEvents);
      for (const key of ["terminal_info", "terminal_output", "terminal_output_delta", "terminal_exit"]) {
        assert(!serialized.includes(key), `${track}: unexpected ${key} when terminal capability is disabled`);
      }
      const updates = rawEvents.filter((e) => e.type === "update").map((e) => e.update);
      assert(
        updates.some((u) => u.status === "completed" && u.content?.[0]?.content?.text === "```console\nplain-1\nplain-2\n```"),
        `${track}: expected fenced console output for completed non-terminal Bash`,
      );
      assert(
        updates.some((u) => u.status === "failed" && String(u.content?.[0]?.content?.text ?? "").includes("Exit code 3\nerr-plain")),
        `${track}: expected Exit code 3 error text for failed non-terminal Bash`,
      );
    },
  },
  {
    name: "8. ACP v2 segmented Bash live streaming",
    protocolVersion: 2,
    streaming: true,
    permissionMode: "bypassPermissions",
    clientCapabilities: {},
    setupFiles: () => {},
    prompt: "Run segmented command in ACP v2.",
    steps: [
      {
        id: "t8-s1",
        calls: [
          {
            name: "Bash",
            input: () => ({
              command: "printf 'v2-1\\n'; sleep 1.2; printf 'v2-2\\n'; sleep 1.2; printf 'v2-3\\n'; sleep 1.2; printf 'v2-4\\n'; sleep 1.2; printf 'v2-5\\n'",
              description: "Run v2 segmented command",
            }),
          },
        ],
      },
      { id: "t8-s2", hasToolResult: true, text: "Trajectory 8 complete." },
    ],
    assertTrack: ({ track, rawEvents }) => {
      const updates = rawEvents.filter((e) => e.type === "update");
      const exitIdx = updates.findIndex((e) => e.update.sessionUpdate === "terminal_update" && e.update.exitStatus);
      assert(exitIdx > 0, `${track}: missing v2 terminal_update with exitStatus`);
      const exitEv = updates[exitIdx]!;
      const tid = exitEv.update.terminalId as string;
      const chunks = updates
        .slice(0, exitIdx)
        .filter((e) => e.update.sessionUpdate === "terminal_output_chunk" && e.update.terminalId === tid);
      const minChunks = track === "remote" ? 2 : 1;
      const minGapMs = track === "remote" ? 2000 : 400;
      assert(chunks.length >= minChunks, `${track}: expected >=${minChunks} v2 terminal_output_chunk frames, got ${chunks.length}`);
      const gap = exitEv.ts - chunks[0]!.ts;
      assert(gap >= minGapMs, `${track}: expected first v2 chunk >=${minGapMs}ms before exit, got ${gap}ms`);
      const firstChunkText = Buffer.from(chunks[0]!.update.data, "base64").toString("utf8");
      assert(
        firstChunkText.includes("v2-1") && !firstChunkText.includes("v2-5"),
        `${track}: first v2 chunk must contain v2-1 without v2-5, got ${JSON.stringify(firstChunkText)}`,
      );
      assert(exitEv.update.exitStatus.exitCode === 0, `${track}: expected v2 exitCode 0`);
      const snapEv = updates.findLast((e) => e.update.sessionUpdate === "terminal_update" && e.update.terminalId === tid && e.update.output?.data);
      const fullText = Buffer.from(snapEv?.update.output?.data ?? "", "base64").toString("utf8");
      assert(fullText === "v2-1\r\nv2-2\r\nv2-3\r\nv2-4\r\nv2-5", `${track}: unexpected v2 final terminal output ${JSON.stringify(fullText)}`);
      console.log(`  [${track}] v2 chunk: preExitChunks=${chunks.length} (first->exit=${gap}ms)`);
    },
  },
];

async function runDifferential(spec: TrajectorySpec, caps = spec.clientCapabilities, variantTag = "std") {
  const variant: TrajectorySpec = { ...spec, clientCapabilities: caps };
  const t0 = Date.now();
  const native = await runTrack(variant, "native", variantTag);
  const remote = await runTrack(variant, "remote", variantTag);
  let normNative = normalizeEvents(native.rawEvents, native.ws, native.ext);
  let normRemote = normalizeEvents(remote.rawEvents, remote.ws, remote.ext);
  if (spec.streaming) {
    normNative = collapseStreaming(normNative);
    normRemote = collapseStreaming(normRemote);
  }

  // Compare:
  // 1) Ordered sequence of tool_call creations, permissions, and agent_text chunks
  // 2) Exact ordered update sequence per toolCallId (avoids false diffs from async completion order of concurrent tools)
  const orderedFrame = (arr: any[]) =>
    arr.filter((e) => e.type !== "update" || e.update.sessionUpdate === "tool_call" || typeof e.update.name === "string");
  const groupByTc = (arr: any[]) => {
    const m = new Map<string, any[]>();
    for (const item of arr) {
      const key = item.type === "update" ? (item.update.toolCallId ?? item.update.terminalId ?? "other")
        : item.type === "permission" ? `perm:${item.params?.toolCall?.toolCallId ?? item.params?.subject?.toolCall?.toolCallId ?? "none"}`
        : item.type;
      (m.get(key) ?? m.set(key, []).get(key)!).push(item);
    }
    return m;
  };
  const ordA = orderedFrame(normNative), ordB = orderedFrame(normRemote);
  const ga = groupByTc(normNative), gb = groupByTc(normRemote);
  const allKeys = [...new Set([...ga.keys(), ...gb.keys()])];
  const diffs: string[] = [];
  if (JSON.stringify(ordA) !== JSON.stringify(ordB)) {
    diffs.push(`Ordered skeleton mismatch:\n  NATIVE: ${JSON.stringify(ordA)}\n  REMOTE: ${JSON.stringify(ordB)}`);
  }
  for (const k of allKeys) {
    const va = ga.get(k) ?? [], vb = gb.get(k) ?? [];
    if (JSON.stringify(va) !== JSON.stringify(vb)) {
      diffs.push(`KEY ${k}:\n  NATIVE(${va.length}): ${JSON.stringify(va)}\n  REMOTE(${vb.length}): ${JSON.stringify(vb)}`);
    }
  }
  if (diffs.length) {
    throw new Error(`Parity mismatch in [${spec.name} (${variantTag})]:\n${diffs.join("\n")}`);
  }
  console.log(`PASS ${spec.name} (${variantTag}) [${normNative.length} normalized events, ${Date.now() - t0}ms]`);
}

try {
  await runDifferential(trajectories[0]!);
  await runDifferential(trajectories[1]!);
  await runDifferential(trajectories[2]!, STANDARD_CAPS, "std");
  await runDifferential(trajectories[2]!, AIR_CAPS, "air");
  await runDifferential(trajectories[3]!);
  await runDifferential(trajectories[4]!, {}, "v2");
  await runDifferential(trajectories[5]!, TERMINAL_DELTA_CAPS, "delta");
  await runDifferential(trajectories[6]!, NO_TERMINAL_CAPS, "no-term");
  await runDifferential(trajectories[7]!, {}, "v2-stream");

  // Verify zero surviving daemon, agent, or ssh child processes and zero /proc references to runRoot.
  await Bun.sleep(100);
  for (const h of daemonHomes) {
    if (existsSync(join(h, ".cc-remote/daemon.sock"))) {
      await runCli(h, ["daemon", "stop"], {}).catch(() => {});
    }
  }
  await Bun.sleep(50);
  const leakedDaemons = [...daemonPids].filter(alive);
  assert(leakedDaemons.length === 0, `Leaked daemon PIDs: ${leakedDaemons.join(", ")}`);
  const leakedAgents = [...agentPids].filter(alive);
  assert(leakedAgents.length === 0, `Leaked agent PIDs: ${leakedAgents.join(", ")}`);

  if (process.platform === "linux" && existsSync("/proc")) {
    const findSurvivors = () => {
      const found: string[] = [];
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
          const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
          if (cmdline.includes(runRoot) || environ.includes(runRoot)) {
            found.push(`${pid}:${cmdline.replaceAll("\0", " ").trim()}`);
          }
        } catch {}
      }
      return found;
    };
    let survivors = findSurvivors();
    for (const deadline = Date.now() + 3500; survivors.length > 0 && Date.now() < deadline; ) {
      await Bun.sleep(50);
      survivors = findSurvivors();
    }
    assert(survivors.length === 0, `Surviving processes referencing ${runRoot}: ${survivors.join("; ")}`);
  }
  console.log("PASS 6. zero leftover daemon/claude/ssh processes");
} finally {
  adapter.stop(true);
  await emu.close();
  cleanupSync();
}
