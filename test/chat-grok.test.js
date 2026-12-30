import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { literalGrokPrompt } from "../src/grok-prompt.js";
import { withAccount } from "../src/hub/context.js";
import { grokChatEvent, grokChatLaunch, grokLaunch, grokSearchLaunch } from "../src/hub/workspace-grok.js";

const session = "12345678-1234-4321-b321-123456789abc";
const init = {
  type: "system",
  subtype: "init",
  session_id: session,
  model: "grok-4.7",
  tools: [],
  permissionMode: "dontAsk",
  mcp_servers: [],
};
const answer = {
  type: "assistant",
  session_id: session,
  parent_tool_use_id: null,
  message: {
    role: "assistant",
    model: init.model,
    stop_reason: "end_turn",
    content: [{ type: "thinking" }, { type: "text", text: "OK" }],
  },
};
const done = {
  type: "result",
  subtype: "success",
  session_id: session,
  is_error: false,
  stop_reason: "end_turn",
  num_turns: 1,
  result: "OK",
};

async function fixture(t, fn) {
  const root = await mkdtemp(path.join(tmpdir(), "hub grok chat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = path.join(root, "work");
  await mkdir(run);
  return withAccount({ profiles: root }, { provider: "grok", mode: "profile", id: "A" }, () => fn(root, run));
}

test("X search permits only the native XSearch hook and keeps local tools disabled", async (t) => {
  await fixture(t, async (root, run) => {
    const { args, env } = await grokSearchLaunch({ run, prompt: "Search X" });
    assert.equal(env.GROK_AUTH_PATH, path.join(root, "A", ".grok", "auth.json"));
    assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
    for (const arg of ["--tools", "--json-schema", "--disable-web-search", "--resume", "bypassPermissions"])
      assert.ok(!args.includes(arg));
    const disallowed = args[args.indexOf("--disallowed-tools") + 1].split(",");
    for (const name of ["run_terminal_cmd", "read_file", "write", "use_tool", "search_tool", "web_search", "web_fetch"])
      assert.ok(disallowed.includes(name));
    const config = await readFile(path.join(env.GROK_HOME, "config.toml"), "utf8");
    assert.match(config, /failClosed = true/);
    assert.doesNotMatch(config, /mcp_servers/);
    const hook = JSON.parse(/^args = (.+)$/m.exec(config)[1]);
    const check = (toolName, extra = {}) => spawnSync(process.execPath, hook, {
      windowsHide: true,
      input: JSON.stringify({ toolName, toolInput: { query: "from:NASA", ...extra } }),
    }).status;
    assert.equal(check("XSearch", { allowed_x_handles: ["NASA"] }), 0);
    for (const name of ["WebSearch", "Bash", "Read", "GetDynamicTools", "CallDynamicTool"])
      assert.equal(check(name), 2);
    assert.equal(check("XSearch", { tool_name: "account_hub__llm_x_search" }), 2);
  });
});

test("Grok chat removes all tools, never resumes, and installs a deny-all hook without a server", async (t) => {
  await fixture(t, async (root, run) => {
    const prompt = "Answer the last message: " + JSON.stringify([{ content: "private\\u0040" }]);
    const { args, env, cleanup } = await grokChatLaunch({
      run,
      prompt,
      model: init.model,
      effort: "xhigh",
      session,
      server: { command: "private-bridge", args: [] },
    });
    assert.equal(env.GROK_AUTH_PATH, path.join(root, "A", ".grok", "auth.json"));
    assert.equal(env.GROK_HOME, path.join(root, ".grok"));
    assert.equal(env.GROK_MANAGED_MCPS_ENABLED, "false");
    for (const key of ["TMP", "TEMP", "TMPDIR", "XDG_RUNTIME_DIR"]) {
      assert.equal(path.dirname(env[key]), root);
      assert.deepEqual(await readdir(env[key]), []);
    }
    assert.deepEqual(await readdir(run), [".git"]);
    assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
    assert.equal(args[args.indexOf("--max-turns") + 1], "1");
    assert.equal(args[args.indexOf("--tools") + 1], "GetMcpTools");
    assert.equal(args[args.indexOf("--deny") + 1], "MCPTool(*)");
    assert.equal(
      args[args.indexOf("--disallowed-tools") + 1],
      "GetMcpTools,CallMcpTool,FetchMcpResource,ListMcpResources",
    );
    for (const flag of ["--verbatim", "--no-memory", "--no-subagents", "--disable-web-search"])
      assert.ok(args.includes(flag));
    for (const value of ["--allow", "--resume", "--always-approve", "bypassPermissions", session, prompt])
      assert.ok(!args.includes(value));
    const config = await readFile(path.join(env.GROK_HOME, "config.toml"), "utf8");
    assert.match(config, /failClosed = true/);
    assert.match(config, /shared_daemon = false/);
    assert.doesNotMatch(config, /mcp_servers|private-bridge|account_hub/);
    const hookArgs = JSON.parse(/^args = (.+)$/m.exec(config)[1]);
    const blocked = spawnSync(process.execPath, hookArgs, {
      windowsHide: true,
      input: JSON.stringify({ toolName: "GetDynamicTools", toolInput: { namespace: "account_hub" } }),
    });
    assert.equal(blocked.status, 2);
    assert.equal(await readFile(args.at(-1), "utf8"), prompt);
    await cleanup();
    await assert.rejects(readFile(args.at(-1)), { code: "ENOENT" });
  });
});

test("Grok cannot auto-attach at-sign references in workspace or restricted chat", async (t) => {
  const prompt = "Start @Image1, end @Image2. Keep literal \\u0040. @C:/outside.txt\n@/outside.txt";
  assert.equal(literalGrokPrompt("plain message"), "plain message");
  for (const raw of [prompt, "/read outside.txt", " !cat outside.txt"]) {
    const encoded = literalGrokPrompt(raw);
    assert.doesNotMatch(encoded, /@|^\s*[!/]/);
    assert.equal(JSON.parse(encoded.split("\n").at(-1)), raw);
  }
  await fixture(t, async (_root, run) => {
    assert.throws(() => grokChatLaunch({ run, prompt }), /escaped conversation/);
    const launch = await grokLaunch({ run, prompt, server: { command: process.execPath, args: [] } });
    assert.equal(await readFile(launch.args.at(-1), "utf8"), literalGrokPrompt(prompt));
    await launch.cleanup();
  });
});

test("Grok chat accepts one verified empty-tool assistant turn", () => {
  const state = {};
  assert.deepEqual(grokChatEvent(init, state), { confirmedModel: init.model });
  assert.deepEqual(grokChatEvent(answer, state), {});
  assert.deepEqual(grokChatEvent(done, state), { complete: true, answer: "OK", session });
  assert.equal(grokChatEvent(done, state).invalid, true);
});

test("Grok chat rejects exposed tools, extra messages, tool blocks and incomplete results", () => {
  for (const patch of [
    { permissionMode: "bypassPermissions" },
    { tools: undefined },
    { tools: ["search_tool"] },
    { mcp_servers: [{ name: "account_hub" }] },
    { mcp_servers: null },
    { session_id: "invalid" },
    { model: "" },
  ])
    assert.equal(grokChatEvent({ ...init, ...patch }, {}).invalid, true);
  const started = (...events) => {
    const state = {};
    for (const event of [init, ...events]) grokChatEvent(event, state);
    return state;
  };
  assert.equal(grokChatEvent(answer, {}).invalid, true);
  for (const event of [
    init,
    done,
    { ...answer, session_id: "different" },
    { ...answer, parent_tool_use_id: "tool" },
    { ...answer, type: "user" },
    { ...answer, message: { ...answer.message, model: "other" } },
    ...["tool_use", "tool_result", "server_tool_use", "unknown"].map((type) => ({
      ...answer,
      message: { ...answer.message, content: [...answer.message.content, { type }] },
    })),
  ])
    assert.equal(grokChatEvent(event, started()).invalid, true);
  assert.equal(grokChatEvent(answer, started(answer)).invalid, true);
  assert.equal(
    grokChatEvent({ ...answer, message: { ...answer.message, stop_reason: "max_tokens" } }, started()).failed,
    true,
  );
  assert.equal(grokChatEvent({ ...done, num_turns: 2 }, started(answer)).invalid, true);
  for (const permission_denials of [[{ tool_name: "read_file" }], {}, null])
    assert.equal(grokChatEvent({ ...done, permission_denials }, started(answer)).invalid, true);
  for (const patch of [{ stop_reason: "max_tokens" }, { is_error: true }, { subtype: "error" }])
    assert.equal(grokChatEvent({ ...done, ...patch }, started(answer)).complete, false);
});
