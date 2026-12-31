import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { current, withAccount } from "../src/hub/context.js";
import { grokEvent, grokLaunch } from "../src/hub/workspace-grok.js";
import { workspaceTools } from "../src/hub/workspace-tools.js";

const session = "12345678-1234-4321-b321-123456789abc";
const init = {
  type: "system",
  subtype: "init",
  session_id: session,
  model: "grok-4.7",
  tools: ["search_tool", "use_tool"],
  mcp_servers: [{ name: "account_hub", status: "pending" }],
  permissionMode: "dontAsk",
};
const done = {
  type: "result",
  session_id: session,
  subtype: "success",
  is_error: false,
  stop_reason: "end_turn",
  result: "done",
};
const use = (name, id = "call1") => ({
  type: "assistant",
  session_id: session,
  message: {
    content: [
      {
        type: "tool_use",
        id,
        name: "use_tool",
        input: { tool_name: name },
      },
    ],
  },
});
const result = (content, is_error, id = "call1") => ({
  type: "user",
  session_id: session,
  message: {
    content: [{ type: "tool_result", tool_use_id: id, content, is_error }],
  },
});

test("Grok uses a private home, references only the selected login and never trusts the project", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "grok work-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = path.join(root, "work");
  await mkdir(run);
  const server = {
    command: process.execPath,
    args: ["bridge", 'quote" #', "X:\\dir name", "audit-1"],
  };
  const prompt = "Test private prompt";
  const launch = await withAccount({ profiles: root }, { provider: "grok", mode: "profile", id: "A" }, () =>
    grokLaunch({
      server,
      run,
      prompt,
      session,
      persistent: true,
      model: "grok-4.7",
      effort: "xhigh",
    }),
  );
  const { args, env } = launch;
  assert.equal(env.GROK_AUTH_PATH, path.join(root, "A", ".grok", "auth.json"));
  assert.equal(env.GROK_HOME, path.join(root, ".grok"));
  assert.equal(env.GROK_CLAUDE_MCPS_ENABLED, "false");
  assert.equal(env.GROK_CURSOR_MCPS_ENABLED, "false");
  assert.deepEqual((await readdir(env.GROK_HOME)).sort(), ["config.toml", "prompt.md"]);
  assert.deepEqual(await readdir(run), [".git"]);
  assert.equal(args[args.indexOf("--resume") + 1], session);
  assert.equal(args[args.indexOf("--reasoning-effort") + 1], "xhigh");
  assert.equal(args[args.indexOf("--tools") + 1], "GetMcpTools,CallMcpTool");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.deepEqual(
    args.filter((_, i) => args[i - 1] === "--allow"),
    workspaceTools.map((x) => "MCPTool(account_hub__" + x + ")"),
  );
  assert.ok(!args.some((x) => ["--trust", "--always-approve", "bypassPermissions", prompt].includes(x)));
  const config = await readFile(path.join(env.GROK_HOME, "config.toml"), "utf8");
  assert.ok(config.includes("args = " + JSON.stringify(server.args)));
  assert.ok(!config.includes(prompt) && !config.includes("auth.json"));
  assert.match(config, /failClosed = true/);
  const hookArgs = JSON.parse(/^args = (.+)$/m.exec(config)[1]);
  const gate = (toolName, toolInput) =>
    spawnSync(process.execPath, hookArgs, {
      input: JSON.stringify({ toolName, toolInput }),
      windowsHide: true,
    }).status;
  assert.equal(
    gate("account_hub__workspace_read", {
      tool_name: "account_hub__workspace_read",
    }),
    0,
  );
  assert.equal(gate("GetDynamicTools", { namespace: "account_hub" }), 0);
  assert.equal(gate("GetDynamicTools", { namespace: "another" }), 2);
  assert.equal(
    gate("account_hub__llm_headless_ask", {
      tool_name: "account_hub__llm_headless_ask",
    }),
    2,
  );
  assert.equal(gate("account_hub__workspace_read", { tool_name: "another__read" }), 2);
  assert.equal(gate("Shell", {}), 2);
  assert.equal(await readFile(args.at(-1), "utf8"), prompt);
  await launch.cleanup();
  await assert.rejects(readFile(args.at(-1)), { code: "ENOENT" });
  await assert.rejects(
    grokLaunch({ session: "--invalid", persistent: true, server, run, prompt }),
    /Invalid Grok/,
  );
  await assert.rejects(grokLaunch({ session, persistent: false, server, run, prompt }), /Invalid Grok/);
});

test("Grok key mode uses a fresh auth path and keeps the key out of arguments and config", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-grok-key-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = path.join(root, "work");
  await mkdir(run);
  await withAccount({ profiles: root }, { provider: "grok", mode: "profile", id: "A" }, async () => {
    current().env.XAI_API_KEY = "dummy-key-for-testing";
    const launch = await grokLaunch({ run, server: { command: process.execPath, args: [] }, prompt: "test" });
    const { env } = launch;
    assert.equal(env.GROK_AUTH_PATH, path.join(env.GROK_HOME, "auth.json"));
    assert.notEqual(env.GROK_HOME, current().env.GROK_HOME);
    assert.doesNotMatch(
      JSON.stringify(launch) + (await readFile(path.join(env.GROK_HOME, "config.toml"), "utf8")),
      /dummy-key/,
    );
    await launch.cleanup();
  });
});

test("Grok reports tool failure independently of a valid terminal session", () => {
  const state = {};
  grokEvent(init, state);
  grokEvent(use("account_hub__workspace_read"), state);
  assert.deepEqual(grokEvent(result("connection closed", true), state).denied, []);
  const terminal = grokEvent(done, state);
  assert.equal(terminal.complete, true);
  assert.deepEqual(terminal.failedTools, ["workspace_read"]);
  const foreign = {};
  grokEvent(init, foreign);
  grokEvent(use("foreign__read"), foreign);
  assert.deepEqual(grokEvent(result("hook refused", true), foreign).denied, ["other"]);
  const failedHook = {};
  grokEvent(init, failedHook);
  grokEvent(use("account_hub__workspace_write"), failedHook);
  assert.deepEqual(grokEvent(result("fail-closed hook timed out", true), failedHook).denied, [
    "workspace_write",
  ]);
});

test("Grok retires the session after a foreign success or a reused call ID", () => {
  for (const name of ["foreign__read", "search_tool", "account_hub__llm_chat"]) {
    const state = {};
    grokEvent(init, state);
    grokEvent(use(name), state);
    assert.deepEqual(grokEvent(result("unexpected", false), state), { invalid: true, denied: ["other"] });
  }
  const state = {};
  grokEvent(init, state);
  grokEvent(use("account_hub__workspace_read"), state);
  grokEvent(result("ok", false), state);
  assert.equal(grokEvent(use("account_hub__workspace_read"), state).invalid, true);
});

test("Grok matches out-of-order search branch results without concealing tool denials", () => {
  const lookup = use("unused");
  lookup.message.content[0].name = "search_tool";
  const blocked = result(
    JSON.stringify({
      type: "SearchTool",
      result_count: 0,
      content: "Hub workspace policy denied",
    }),
    true,
  );
  const ok = result("allowed matches", false);
  for (const events of [
    [blocked, lookup, ok],
    [lookup, blocked, ok],
    [lookup, ok, blocked],
  ]) {
    const state = {};
    grokEvent(init, state);
    for (const event of events) assert.equal(grokEvent(event, state).invalid, undefined);
    const terminal = grokEvent(done, state);
    assert.equal(terminal.complete, true);
    assert.equal(terminal.denied, undefined);
  }
  const orphan = structuredClone(blocked);
  orphan.message.content[0].tool_use_id = "blocked-branch";
  const recovered = {};
  grokEvent(init, recovered);
  for (const event of [
    orphan,
    lookup,
    ok,
    use("account_hub__hub_accounts", "verified"),
    result("ok", false, "verified"),
  ])
    assert.equal(grokEvent(event, recovered).invalid, undefined);
  assert.equal(grokEvent(done, recovered).complete, true);
  for (const events of [
    [blocked],
    [orphan, lookup, ok],
    [lookup, blocked],
    [blocked, use("account_hub__hub_accounts"), ok],
  ]) {
    const state = {};
    grokEvent(init, state);
    for (const event of events) grokEvent(event, state);
    const terminal = grokEvent(done, state);
    assert.equal(terminal.complete, false);
    assert.deepEqual(terminal.denied, ["search_tool"]);
  }
});

test("Grok does not promote a quoted permission message in a failed command to a denial", () => {
  for (const denied of [false, true]) {
    const state = {};
    grokEvent(init, state);
    grokEvent(use("account_hub__workspace_run"), state);
    const output = JSON.stringify({
      exitCode: 1,
      stdout: "not ok - maps permission denied to status",
      ...(denied ? { code: "PERMISSION_DENIED" } : {}),
    });
    assert.deepEqual(grokEvent(result(output, true), state).denied, denied ? ["workspace_run"] : []);
  }
});

test("Grok handles structured denial blocks and scoped discovery recovery", () => {
  const content = [{ type: "text", text: "permission denied" }];
  const state = {};
  grokEvent(init, state);
  const search = use("unused");
  search.message.content[0].name = "search_tool";
  grokEvent(search, state);
  assert.deepEqual(grokEvent(result(content, true), state).denied, []);
  grokEvent(use("account_hub__workspace_read", "call2"), state);
  grokEvent(result("ok", false, "call2"), state);
  grokEvent(use("account_hub__workspace_write", "call3"), state);
  assert.deepEqual(grokEvent(result(content, true, "call3"), state).denied, ["workspace_write"]);
  assert.equal(grokEvent(done, state).denied, undefined);
  const noRecovery = {};
  grokEvent(init, noRecovery);
  grokEvent(search, noRecovery);
  grokEvent(result(content, true), noRecovery);
  assert.deepEqual(grokEvent(done, noRecovery).denied, ["search_tool"]);
});

test("Grok correlates actual permission denials, ignoring normal output and assistant prose", () => {
  const state = {};
  assert.deepEqual(grokEvent(init, state), { confirmedModel: init.model });
  const failure =
    "MCP tool execution blocked: account_hub-workspace_write - Denied by permission policy: example";
  grokEvent(use("account_hub__workspace_read"), state);
  assert.deepEqual(grokEvent(result(failure, false), state).denied, []);
  grokEvent(use("account_hub__workspace_write", "call2"), state);
  const stream = JSON.stringify([{ type: "content", content: { type: "text", text: failure } }]);
  assert.deepEqual(grokEvent(result(stream, true, "call2"), state).denied, ["workspace_write"]);
  assert.deepEqual(grokEvent({ ...done, result: failure }, state), {
    complete: true,
    answer: failure,
    session,
  });
  assert.equal(grokEvent(done, state).invalid, true);
});

test("Grok rejects unexpected init capabilities, truncated responses, dangling calls and changed sessions", () => {
  for (const patch of [
    { tools: [...init.tools, "read_file"] },
    { permissionMode: "bypassPermissions" },
    { mcp_servers: [...init.mcp_servers, { name: "foreign" }] },
    { mcp_servers: [] },
  ])
    assert.equal(grokEvent({ ...init, ...patch }, {}).invalid, true);
  assert.equal(grokEvent(done, {}).invalid, true);
  for (const patch of [{ stop_reason: "max_tokens" }, { stop_reason: "refusal" }, { is_error: true }]) {
    const state = {};
    grokEvent(init, state);
    assert.equal(grokEvent({ ...done, ...patch }, state).complete, false);
  }
  const state = {};
  grokEvent(init, state);
  assert.equal(grokEvent({ ...done, session_id: "different" }, state).invalid, true);
  grokEvent(use("account_hub__hub_accounts"), state);
  assert.equal(grokEvent(done, state).complete, false);
});
