import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MasterLayout, tmuxRequest } from "../pane/layout.ts";
import { herdrBin, interactiveArgs, runInPane, sendToPane, shellQuote } from "../pane/transport.ts";

test("interactive transport removes JSON/print mode and keeps task bytes", () => {
  const task = "Task: 'quotes' !bang $HOME\n中文";
  const args = interactiveArgs(["--mode", "json", "-p", "--session", "/tmp/run/session.jsonl",
    "--no-extensions", "--extension", "/pkg/pane/child.ts", "--model", "provider/model", task]);
  assert.equal(args.includes("-p"), false);
  assert.equal(args.includes("json"), false);
  assert.ok(args.includes("--no-extensions"));
  // The child extension comes from `buildPiArgs` now; the pane rewrite only
  // strips print mode, and must pass every other option through untouched.
  assert.equal(args.filter((a) => a === "/pkg/pane/child.ts").length, 1);
  assert.deepEqual(args.slice(args.indexOf("--session"), args.indexOf("--session") + 2), ["--session", "/tmp/run/session.jsonl"]);
  assert.equal(args.at(-1), task);
});

test("runner arguments are shell-quoted, including apostrophes and metacharacters", () => {
  const value = "a' b;$(echo injected)!\n中文";
  assert.equal(execFileSync("bash", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" }), value);
});

test("a herdr upgraded out from under its server is still reachable", () => {
  const saved = process.env.HERDR_BIN_PATH;
  // A real executable to point at, so the "it is actually there" branch is
  // exercised against the filesystem rather than against a stub.
  const real = process.execPath;
  assert.ok(existsSync(real));
  try {
    // Linux appends this to /proc/self/exe once the running binary has been
    // replaced; herdr reads its own exe to fill HERDR_BIN_PATH, so a server
    // that lived across an upgrade hands the suffixed string to every pane.
    process.env.HERDR_BIN_PATH = `${real} (deleted)`;
    assert.equal(herdrBin(), real, "the deleted-marker path was not recovered");

    // Suffix stripped but the path is genuinely gone: PATH still resolves to
    // the new build, because an upgrade replaces the same path.
    process.env.HERDR_BIN_PATH = "/nonexistent/herdr (deleted)";
    assert.equal(herdrBin(), "herdr");
    process.env.HERDR_BIN_PATH = "/nonexistent/herdr";
    assert.equal(herdrBin(), "herdr");

    // An ordinary, intact override is still honoured — the point is to survive
    // an upgrade, not to stop believing the environment.
    process.env.HERDR_BIN_PATH = real;
    assert.equal(herdrBin(), real);

    for (const empty of ["", "   "]) {
      process.env.HERDR_BIN_PATH = empty;
      assert.equal(herdrBin(), "herdr");
    }
    delete process.env.HERDR_BIN_PATH;
    assert.equal(herdrBin(), "herdr");
  } finally {
    if (saved === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = saved;
  }
});

test("runInPane and sendToPane drive an interactive child inside a real tmux pane and clean up on exit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tmux-transport-test-"));
  const layoutDir = await fs.mkdtemp(path.join(os.tmpdir(), "tmux-transport-layout-"));
  const label = `pi-transport-${process.pid}-${Date.now()}`;
  const savedTmux = process.env.TMUX, savedPane = process.env.TMUX_PANE;
  const out = execFileSync("tmux", ["-L", label, "-f", "/dev/null", "new-session", "-d", "-x", "100", "-y", "48", "-P", "-F", "#{socket_path},#{pid},0\t#{pane_id}"], { encoding: "utf8" }).trim();
  const [tmuxEnv, master] = out.split("\t");
  process.env.TMUX = tmuxEnv;
  process.env.TMUX_PANE = master;
  try {
    const childEntry = path.join(dir, "fake-interactive-pi.mjs");
    await fs.writeFile(childEntry, `
      import fs from "node:fs";
      import path from "node:path";
      const runDir = process.env.PI_SUBAGENT_RUN_DIR;
      const emit = (e) => fs.appendFileSync(path.join(runDir, "events.jsonl"), JSON.stringify(e) + "\\n");
      emit({ type: "bridge_ready", pane: process.env.TMUX_PANE, handle: process.env.PI_SUBAGENT_HANDLE });
      process.stdin.setEncoding("utf8");
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        if (buf.includes("\\n") || buf.includes("\\r")) {
          emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: buf.trim() }] } });
          emit({ type: "bridge_complete" });
          process.exit(0);
        }
      });
    `);
    const layout = new MasterLayout(layoutDir, master, 0.6, 8, tmuxRequest);
    const events: any[] = [];
    let childPane: string | undefined;
    const exitPromise = runInPane(layout, {
      command: process.execPath,
      args: [childEntry, "--mode", "json", "-p", "Task: wait"],
      cwd: dir,
      env: { ...process.env, TMUX_PANE: master },
      directory: dir,
      name: "scout-1",
      bridge: "pi",
      onPane: (id) => { childPane = id; },
      onLine: (line) => {
        const evt = JSON.parse(line);
        events.push(evt);
        if (evt.type === "bridge_ready" && childPane) {
          void sendToPane(childPane, "Answer: 中文 ; ok");
        }
      },
    });
    const exit = await exitPromise;
    assert.equal(exit.code, 0);
    assert.ok(childPane && childPane !== master, `expected a distinct child pane, got ${childPane}`);
    assert.equal(events[0]?.pane, childPane, "child pane did not receive its own TMUX_PANE");
    assert.equal(events[0]?.handle, "scout-1");
    const msg = events.find((e) => e.type === "message_end");
    assert.equal(msg?.message?.content?.[0]?.text, "Answer: 中文 ; ok");
    const remaining = await tmuxRequest("pane.layout", { pane_id: master });
    assert.deepEqual(remaining.layout.panes.map((p: any) => p.pane_id), [master]);
  } finally {
    if (savedTmux === undefined) delete process.env.TMUX; else process.env.TMUX = savedTmux;
    if (savedPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = savedPane;
    try { execFileSync("tmux", ["-L", label, "kill-server"]); } catch {}
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(layoutDir, { recursive: true, force: true });
  }
});
