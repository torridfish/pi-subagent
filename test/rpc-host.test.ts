import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";

// Pinned for the reasons given in async-dispatch.test.ts.
process.env.PI_SUBAGENT_BACKEND = "process";
process.env.PI_SUBAGENT_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-state-"));
// This process plays the host-driven parent, never a child of the extension.
delete process.env.PI_SUBAGENT_DISCOVERED_TOOLS;
const { default: extension, asyncRunState, asyncSnapshot, ASYNC_WIDGET_KEY, ASYNC_WIDGET_PREFIX } = await import("../index.ts");

// The contract with a host that drives pi over RPC (T3 Code): the ack names the
// run with `asyncId` and carries no result, and the roster arrives as lines of
// JSON on the `subagent-async` widget until the run reaches a terminal state.

const tools = new Map<string, any>(), handlers = new Map<string, any>();
const widgets: { key: string; content: any }[] = [];

extension({
  registerTool: (t: any) => tools.set(t.name, t),
  registerCommand() {},
  on: (n: string, fn: any) => handlers.set(n, fn),
  getAllTools: () => [],
  registerMessageRenderer() {},
  sendMessage() {},
} as any);

const uiCtx = { mode: "rpc", isIdle: () => true, ui: { setWidget: (key: string, content: any) => { widgets.push({ key, content }); } } };
const ctx = { cwd: process.cwd(), model: { provider: "vllm", id: "some-model" },
  modelRegistry: { find: () => undefined }, ui: { notify() {} } };

const decode = (line: string) => JSON.parse(line.slice(ASYNC_WIDGET_PREFIX.length));

test("an RPC host gets an asyncId ack and a JSON roster through to a terminal state", async (t) => {
  handlers.get("session_start")({}, uiCtx);
  assert.equal(widgets.length, 0, "an empty roster was published");
  const ack = await tools.get("subagent").execute("t", { agent: "scout", task: "t" }, undefined, undefined, ctx);
  // Registered before any assertion: a failed assertion must not leave the child running.
  t.after(() => handlers.get("session_shutdown")());

  const id = ack.details.asyncId;
  assert.match(id, /^scout-\d+$/);
  assert.equal(ack.details.dispatched, id);
  // A result with `agent` and `task` makes the host close the run at dispatch.
  assert.deepEqual(ack.details.results, []);

  assert.ok(widgets.length > 0, "no roster was published at dispatch");
  for (const widget of widgets) {
    assert.equal(widget.key, ASYNC_WIDGET_KEY);
    // pi drops a component factory in RPC mode; only a string array arrives.
    assert.ok(Array.isArray(widget.content) && widget.content.length === 1);
    assert.ok(widget.content[0].startsWith(ASYNC_WIDGET_PREFIX));
  }
  const first = decode(widgets[0].content[0]).runs.find((run: any) => run.id === id);
  assert.ok(["queued", "running"].includes(first.state), `unexpected first state ${first.state}`);
  assert.deepEqual(first.children.map((child: any) => [child.kind, child.agent]), [["step", "scout"]]);

  await handlers.get("session_shutdown")();

  const last = decode(widgets.at(-1)!.content[0]).runs.find((run: any) => run.id === id);
  assert.ok(["complete", "failed", "stopped"].includes(last.state), `the roster never closed the run: ${last.state}`);
  assert.equal(last.children[0].state, last.state);

  const lines = widgets.map((widget) => widget.content[0]);
  assert.ok(lines.every((line, index) => index === 0 || line !== lines[index - 1]), "an unchanged roster was sent twice");
});

test("run states map to the roster vocabulary, and a stop is not a failure", () => {
  const result = (status: string, extra: object = {}, exitCode = 0) =>
    ({ agent: "scout", task: "t", output: "", exitCode, progress: { status, ...extra } }) as any;
  assert.equal(asyncRunState(result("pending", {}, -1)), "queued");
  assert.equal(asyncRunState(result("running", {}, -1)), "running");
  assert.equal(asyncRunState(result("waiting", {}, -1)), "paused");
  assert.equal(asyncRunState(result("completed")), "complete");
  assert.equal(asyncRunState(result("failed", { error: "boom" }, 1)), "failed");
  assert.equal(asyncRunState(result("failed", { stoppedBy: "user" }, 1)), "stopped");
  assert.equal(decode(asyncSnapshot([{ id: "scout-1", result: result("waiting", {}, -1) }])).runs[0].children[0].state, "paused");
});
