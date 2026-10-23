import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import extension, { registerAgent } from "../index.ts";
import { tmuxRequest } from "../pane/layout.ts";

test("extension registers its tool and backend command, rejects bad requests before spawning", async () => {
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  const handlers = new Map<string, any>();
  const notifications: string[] = [];
  extension({ registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, fn: any) => handlers.set(name, fn), getAllTools: () => [],
    registerMessageRenderer() {}, sendMessage() {},
  } as any);
  const ctx = { cwd: process.cwd(), model: { provider: "test", id: "model" },
    modelRegistry: { find: () => undefined }, ui: { notify: (msg: string) => notifications.push(msg) } };
  try {
    assert.ok(tools.has("subagent"));
    await commands.get("subagent").handler("tmux", ctx);
    assert.match(notifications.at(-1) ?? "", /^Subagents: tmux;/);
    await commands.get("subagent").handler("process", ctx);
    const call = (params: any, signal?: AbortSignal) => tools.get("subagent").execute("test", params, signal, undefined, ctx);
    await assert.rejects(call({ agent: "unknown", task: "test" }), /Unknown agent/);
    await assert.rejects(call({ agent: "scout", task: "" }), /requires both/);
    await assert.rejects(call({ agent: "scout", task: "test" }, AbortSignal.abort()), /abort/i);
    registerAgent({ name: "missing-tool", description: "test", tools: ["uninstalled-tool"], model: "", thinking: "off", systemPrompt: "", filePath: "" });
    await assert.rejects(call({ agent: "missing-tool", task: "test" }), /requires unavailable tool uninstalled-tool/);
  } finally { await handlers.get("session_shutdown")(); }
});

test("auto backend dispatches into a visible tmux pane, answers caller_ping via send-keys, and cleans up the pane", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-e2e-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-e2e-state-"));
  const label = `pi-e2e-${process.pid}-${Date.now()}`;
  const saved = {
    TMUX: process.env.TMUX,
    TMUX_PANE: process.env.TMUX_PANE,
    HERDR_ENV: process.env.HERDR_ENV,
    PI_SUBAGENT_BACKEND: process.env.PI_SUBAGENT_BACKEND,
    PI_SUBAGENT_STATE_DIR: process.env.PI_SUBAGENT_STATE_DIR,
    argv1: process.argv[1],
  };
  const out = execFileSync("tmux", ["-L", label, "-f", "/dev/null", "new-session", "-d", "-x", "100", "-y", "48", "-P", "-F", "#{socket_path},#{pid},0\t#{pane_id}"], { encoding: "utf8" }).trim();
  const [tmuxEnv, master] = out.split("\t");
  process.env.TMUX = tmuxEnv;
  process.env.TMUX_PANE = master;
  delete process.env.HERDR_ENV;
  process.env.PI_SUBAGENT_BACKEND = "auto";
  process.env.PI_SUBAGENT_STATE_DIR = stateDir;

  const fakePi = path.join(dir, "fake-pane-pi.mjs");
  fs.writeFileSync(fakePi, `
    import fs from "node:fs";
    import path from "node:path";
    const runDir = process.env.PI_SUBAGENT_RUN_DIR;
    const emit = (e) => fs.appendFileSync(path.join(runDir, "events.jsonl"), JSON.stringify(e) + "\\n");
    fs.appendFileSync(path.join(runDir, "session.jsonl"), JSON.stringify({ type: "session" }) + "\\n");
    emit({ type: "bridge_ready" });
    emit({ type: "agent_start" });
    emit({ type: "tool_execution_start", toolName: "caller_ping", toolCallId: "q1", args: { question: "Use Redis or Memcached?" } });
    emit({ type: "tool_execution_end", toolName: "caller_ping", toolCallId: "q1" });
    emit({ type: "agent_settled" });
    process.stdin.setEncoding("utf8");
    let buf = "";
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      if (buf.includes("\\n") || buf.includes("\\r")) {
        emit({ type: "agent_start" });
        emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "TMUX_DONE: " + buf.trim() }] } });
        emit({ type: "agent_settled" });
        emit({ type: "bridge_complete" });
        process.exit(0);
      }
    });
  `);
  process.argv[1] = fakePi;

  const tools = new Map<string, any>(), handlers = new Map<string, any>();
  const steers: any[] = [];
  extension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {},
    on: (name: string, fn: any) => handlers.set(name, fn),
    getAllTools: () => [],
    registerMessageRenderer() {},
    sendMessage: (msg: any) => steers.push(msg),
  } as any);
  const ctx = { cwd: dir, model: { provider: "test", id: "model" },
    modelRegistry: { find: () => undefined }, ui: { notify() {}, setWidget() {} } };
  handlers.get("session_start")({}, ctx);

  const until = async (what: string, pred: () => boolean) => {
    const deadline = Date.now() + 15000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  try {
    const ack = await tools.get("subagent").execute("t", { agent: "scout", task: "check cache" }, undefined, undefined, ctx);
    const handle = ack.details.dispatched;
    const record = ack.details.results[0];

    await until("tmux child to park on caller_ping", () => record.progress.status === "waiting");
    assert.equal(record.question, "Use Redis or Memcached?");
    assert.equal(steers.at(-1)?.customType, "subagent_question");

    // While waiting, the child's tmux pane is open and visible alongside master.
    const liveLayout = await tmuxRequest("pane.layout", { pane_id: master });
    assert.equal(liveLayout.layout.panes.length, 2, "expected master + 1 child pane in tmux");
    const childPane = liveLayout.layout.panes.find((p: any) => p.pane_id !== master)?.pane_id;
    assert.ok(childPane);
    const title = execFileSync("tmux", ["-L", label, "display-message", "-p", "-t", childPane, "#{pane_title}"], { encoding: "utf8" }).trim();
    assert.equal(title, handle);

    // Answer the child; sendToPane types into the tmux pane and the child completes.
    await tools.get("subagent_message").execute("m", { handle, message: "Redis" }, undefined, undefined, ctx);
    await until("tmux child to finish", () => record.progress.status === "completed" || record.progress.status === "failed");
    assert.equal(record.progress.status, "completed", record.progress.error);
    assert.match(record.output, /TMUX_DONE: Your caller answered: Redis/);
    assert.equal(steers.at(-1)?.customType, "subagent_result");

    // Child pane is closed and master is back to full window.
    const afterLayout = await tmuxRequest("pane.layout", { pane_id: master });
    assert.deepEqual(afterLayout.layout.panes.map((p: any) => p.pane_id), [master]);
  } finally {
    await handlers.get("session_shutdown")();
    process.argv[1] = saved.argv1;
    for (const [k, v] of Object.entries(saved)) {
      if (k === "argv1") continue;
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { execFileSync("tmux", ["-L", label, "kill-server"]); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
