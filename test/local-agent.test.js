import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { soundPlan } from "../src/hub/sound.js";
import { extensionPlan } from "../src/hub/sound-extension.js";
import { dispatch } from "../src/hub/dispatch.js";
import { chat } from "../src/hub/chat.js";
import { workspaceTools } from "../src/hub/workspace-tools.js";
import { localReceipts } from "../src/hub/local-agent.js";
import { fixture } from "./local-fixture.js";

const tool = (name, args, id = name) => ({
  type: "function",
  id,
  function: { name, arguments: JSON.stringify(args) },
});
const write = (file = "output.txt", id) => tool("workspace_write", { path: file, text: "roundtrip" }, id);
const message = (content, tool_calls, finish_reason = tool_calls ? "tool_calls" : "stop") => ({
  choices: [
    {
      finish_reason,
      message: {
        role: "assistant",
        content,
        ...(tool_calls ? { tool_calls, reasoning_content: "private reasoning" } : {}),
      },
    },
  ],
  usage: { total_tokens: 12 },
});
const done = message("all done");
const tools = (...calls) => message(null, calls);
const base = { provider: "local", markdown: "task" };

test("both published Sound schemas and server plans accept every tenth without submitting audio", async (t) => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  const validator = new AjvJsonSchemaValidator();
  for (const [name, plan, fields] of [
    ["sound_generate", soundPlan, { kind: "sfx" }],
    ["sound_extend", extensionPlan, { sourceNonce: "11111111-1111-4111-8111-111111111111" }],
  ]) {
    const spec = tools.find((tool) => tool.name === name);
    const validate = validator.getValidator(spec.inputSchema);
    const make = (seconds) => ({ ...fields, prompt: "short tap", seconds, idempotencyKey: "duration-check" });
    for (let n = 1; n <= 1800; n++) {
      const args = make(n / 10);
      const result = validate(args);
      assert.ok(result.valid, name + " " + args.seconds + ": " + result.errorMessage);
      assert.equal(plan(args).seconds, args.seconds);
    }
    for (const value of [0, -0.1, 0.11, 0.15, 0.35, 179.99, 180.1, "1.2"]) {
      assert.throws(() => plan(make(value)));
      const response = await client.callTool({ name, arguments: make(value) });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /seconds/);
    }
  }
});

async function setup(t, ...steps) {
  const ctx = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(ctx.hub.exchange, "project "));
  const { posts } = await ctx.add("test-local", "vision-model", { response: (_, n) => steps[n - 1] ?? done });
  const args = { ...base, permissions: "workspace", cwd };
  const run = async (extra = {}, name = "llm_headless_ask") => {
    const r = await ctx.client.callTool({ name, arguments: { ...args, ...extra } });
    return JSON.parse(r.content[0].text);
  };
  return { ...ctx, cwd, posts, args, run };
}

test("host execution applies to project agents only, including on the same local model", async (t) => {
  const { hub, call, add } = await fixture(t, { host: true });
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "project "));
  const { posts } = await add("host-local", "text-model", {
    response: (_, n) =>
      n === 2 ? tools(tool("workspace_run", { argv: ["node", "-e", 'console.log("host proof")'] })) : done,
  });
  const restricted = await call("llm_chat", { ...base, keepAlive: false });
  assert.equal(restricted.shell, "denied");
  assert.equal(posts[0].tools, undefined);
  const result = await call("llm_chat", { ...base, cwd, permissions: "workspace", keepAlive: false });
  assert.equal(result.shell, "host");
  assert.equal(result.toolCalls[0].execution, "host");
  assert.equal(result.toolCalls[0].exitCode, 0);
  assert.match(posts[1].messages[0].content, /directly on this Hub host/);
  assert.match(posts[2].messages.at(-1).content, /host proof/);
  assert.equal(
    posts[1].tools.some((entry) => entry.function.name.startsWith("llm_")),
    false,
  );
});

test("local project reports mixed command exits without losing files or replaying jobs", async (t) => {
  const { hub, client, add, call } = await fixture(t, { host: true });
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "project "));
  const { posts } = await add("mixed-local", "text-model", {
    response: (_, n) =>
      n === 1
        ? tools(
            tool("workspace_run", { argv: ["node", "-e", "process.exit(1)"] }, "probe"),
            tool(
              "workspace_run",
              { argv: ["node", "-e", "require('node:fs').writeFileSync('frame.txt', 'ok')"] },
              "render",
            ),
          )
        : done,
  });
  const r = await client.callTool({
    name: "llm_chat",
    arguments: { ...base, cwd, permissions: "workspace", keepAlive: false },
  });
  const result = JSON.parse(r.content[0].text);
  assert.equal(result.status, "partial");
  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.deepEqual(
    result.toolCalls.map((x) => x.exitCode),
    [1, 0],
  );
  assert.equal(await fs.readFile(path.join(cwd, "frame.txt"), "utf8"), "ok");
  assert.equal(posts.length, 2);
  const history = await call("llm_requests", { provider: "local", nonce: result.nonce });
  assert.equal(history.requests[0].status, "partial");
  assert.doesNotMatch(JSON.stringify(history), /writeFileSync|frame\.txt/);
});

test("local workspace executes real MCP calls, preserves reasoning only within a turn and pins privileges", async (t) => {
  const { call, posts, args, cwd, hub } = await setup(
    t,
    tools(write(), tool("workspace_read", { path: "output.txt" })),
    done,
    tools(tool("workspace_skill", { name: "hub-video-understanding" })),
    done,
  );
  const first = await call("llm_chat", args);
  assert.equal(first.policy, "workspace");
  assert.equal(first.shell, "sandboxed");
  assert.equal(first.hubMedia, true);
  assert.deepEqual(
    first.toolCalls.map((x) => [x.tool, x.status]),
    [
      ["workspace_write", "completed"],
      ["workspace_read", "completed"],
    ],
  );
  assert.deepEqual(first.toolSummary.workspace_write, { completed: 1 });
  const { requests } = await call("llm_requests", { provider: "local", nonce: first.nonce });
  assert.deepEqual(requests[0].toolSummary, first.toolSummary);
  assert.equal(first.usage.total_tokens, 24);
  assert.equal(first.modelRounds, 2);
  assert.equal(await fs.readFile(path.join(cwd, "output.txt"), "utf8"), "roundtrip");
  assert.equal(posts[1].messages.at(-3).reasoning_content, "private reasoning");
  assert.match(posts[1].messages.at(-1).content, /roundtrip/);
  const follow = { ...args, sessionId: first.sessionId };
  await assert.rejects(call("llm_chat", { ...base, sessionId: first.sessionId }), /CHAT_MISMATCH/);
  await assert.rejects(call("llm_chat", { ...follow, hubMedia: false }), /CHAT_MISMATCH/);
  await assert.rejects(
    call("llm_chat", { ...follow, cwd: await fs.mkdtemp(path.join(hub.exchange, "other")) }),
    /CHAT_MISMATCH/,
  );
  const second = await call("llm_chat", { ...follow, hubMedia: true, keepAlive: false });
  assert.equal(second.closed, true);
  assert.equal(second.toolCalls[0].tool, "workspace_skill");
  assert.doesNotMatch(JSON.stringify(posts[2].messages), /roundtrip|private reasoning|tool_call_id/);
  for (const req of posts) {
    assert.equal(req.max_tokens, undefined);
    assert.deepEqual(req.tools.map((t) => t.function.name).sort(), [...workspaceTools].sort());
  }
});

test("headless and chat expose the same workspace tools as CLI agents, without delegation", async (t) => {
  const { run, posts } = await setup(
    t,
    tools(tool("hub_accounts", {})),
    done,
    tools(tool("llm_chat", { provider: "local" })),
  );
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.toolCalls[0].tool, "hub_accounts");
  const names = posts[0].tools.map((t) => t.function.name);
  assert.deepEqual([...names].sort(), [...workspaceTools].sort());
  for (const name of [
    "video_understand",
    "image_generate",
    "sound_generate",
    "audio_understand",
    "analysis_status",
  ])
    assert.ok(names.includes(name));
  assert.ok(!names.some((name) => name.startsWith("llm_")));
  const blocked = await run({ hubMedia: true });
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.details.deniedTools, ["llm_chat"]);
  assert.equal(posts.length, 3);
});

test("unexpected media, malformed calls and truncated replies never execute a partial batch", async (t) => {
  const { run, cwd, posts } = await setup(
    t,
    tools(write(), tool("video_understand", {})),
    tools(write(), tool("workspace_read", { path: "output.txt" }, "workspace_write")),
    message(null, [write()], "length"),
    message("ok", [write()], "stop"),
  );
  for (const code of [
    "PERMISSION_DENIED",
    "LOCAL_TOOL_INVALID",
    "LOCAL_RESPONSE_TRUNCATED",
    "CHAT_INCOMPLETE",
  ]) {
    const result = await run({ hubMedia: false });
    assert.equal(result.code, code, JSON.stringify(result));
    assert.equal(result.retryable, false);
    assert.deepEqual(result.details.toolCalls, []);
  }
  assert.equal(posts.length, 4);
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("local failure after a write retains receipts without retry or a misleading no-execution claim", async (t) => {
  const { run, cwd, posts, call } = await setup(t, tools(write()), tools(write("bad.txt", "")));
  const r = await run({ nonce: "partial-job-001" }, "llm_chat");
  assert.equal(r.ok, false);
  assert.equal(r.details.sessionClosed, true);
  assert.equal(r.details.nonce, "partial-job-001");
  assert.equal(r.details.toolCalls[0].status, "completed");
  assert.doesNotMatch(r.error, /nothing executed|no request sent/i);
  assert.equal(r.retryable, false);
  assert.equal(posts.length, 2);
  assert.deepEqual(await fs.readdir(cwd), ["output.txt"]);
  const history = JSON.stringify(await call("llm_requests", { provider: "local" }));
  assert.match(history, /workspace_write/);
  assert.doesNotMatch(history, /roundtrip|private reasoning|bad\.txt/);
});

test("the first local workspace HTTP failure reports the status without the server body", async (t) => {
  const { hub, client, add } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "project "));
  const { posts } = await add("test-local", "test-model", {
    status: 500,
    response: { error: "private body" },
  });
  const response = await client.callTool({
    name: "llm_chat",
    arguments: { ...base, permissions: "workspace", cwd, keepAlive: false },
  });
  const result = JSON.parse(response.content[0].text);
  assert.equal(posts.length, 1);
  assert.equal(result.code ?? result.details.code, "LOCAL_SERVER_HTTP");
  assert.deepEqual(result.details.toolCalls, []);
  assert.match(result.error, /Local model server HTTP 500/);
  assert.doesNotMatch(result.error, /private body/);
});

test("a later successful write cannot erase an earlier failure or denial", async (t) => {
  const { run, cwd } = await setup(
    t,
    tools(write("missing/file.txt", "a"), write("good.txt", "b")),
    done,
    tools(write("../escape.txt", "c"), write("good2.txt", "d")),
    done,
  );
  const failed = await run();
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "partial");
  assert.deepEqual(failed.toolSummary.workspace_write, { failed: 1, completed: 1 });
  assert.deepEqual(
    failed.toolCalls.map((c) => c.status),
    ["failed", "completed"],
  );
  const blocked = await run();
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.deniedTools, ["workspace_write"]);
  assert.equal(blocked.deniedToolCalls, 1);
  await assert.rejects(fs.stat(path.join(cwd, "../escape.txt")), /ENOENT/);
});

test("invalid local modes and video options fail before contacting the model", async (t) => {
  const { call, posts, args, hub } = await setup(t);
  for (const input of [
    { ...base, permissions: "workspace" },
    { ...base, hubMedia: true },
    { ...args, mode: "review" },
    { ...base, videoPath: "relative.mp4" },
    { ...base, frameCount: 3 },
    { ...base, provider: "codex", videoPath: "file.mp4" },
    { ...base, images: ["x.png"], videoPath: path.join(hub.exchange, "x.mp4") },
    { ...base, videoPath: path.join(hub.home, "private.mp4") },
  ])
    await assert.rejects(call("llm_chat", input));
  assert.equal(posts.length, 0);
});

test("changing the login during inference prevents the next action even if the URL is unchanged", async (t) => {
  const { hub, call, add } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "account-"));
  const { posts } = await add("edited-local", "edit-model", {
    onPost: () => hub.markLoginChange("edited-local"),
    response: tools(write()),
  });
  await assert.rejects(
    call("llm_headless_ask", { ...base, cwd, permissions: "workspace" }),
    /LOCAL_ACCOUNT_CHANGED/,
  );
  assert.equal(posts.length, 1);
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("a changed local chat login withholds the answer without reporting a cancellation", async (t) => {
  const { hub, client, add } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "account-"));
  const { posts } = await add("edited-local", "edit-model", {
    onPost: () => hub.markLoginChange("edited-local"),
    response: message("private answer"),
  });
  const reply = await client.callTool({
    name: "llm_chat",
    arguments: { ...base, cwd, permissions: "workspace", keepAlive: false },
  });
  const result = JSON.parse(reply.content[0].text);
  assert.equal(result.code ?? result.details.code, "LOCAL_ACCOUNT_CHANGED");
  assert.equal(result.details.sessionClosed, true);
  assert.notEqual(result.status, "cancelled");
  assert.notEqual(result.details.cancelled, true);
  assert.doesNotMatch(JSON.stringify(result), /private answer/);
  assert.equal(posts.length, 1);
});

test("a rejected function request never falls back to text-only or another account", async (t) => {
  const { hub, call, add } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "unsupported-"));
  const rejected = await add("no-functions", "text-model", { status: 422 });
  await assert.rejects(
    call("llm_headless_ask", { ...base, cwd, permissions: "workspace" }),
    /LOCAL_TOOLS_REJECTED/,
  );
  assert.equal(rejected.posts.length, 1);
  assert.ok(rejected.posts[0].tools.length > 0);
});

test("an interrupted audit retains earlier receipts and the last started action", () => {
  const records = [
    { ready: true },
    { id: "first", tool: "workspace_write", status: "completed" },
    { id: "next", tool: "image_generate", status: "started" },
  ];
  const result = localReceipts(records.map((x) => JSON.stringify(x)).join("\n") + '\n{"id":"next",');
  assert.equal(result.invalid, true);
  assert.deepEqual(
    result.calls.map((c) => c.status),
    ["completed", "started"],
  );
});

test("round-local IDs are paired correctly and an invalid argument type prevents the whole batch", async (t) => {
  const { run, posts, cwd } = await setup(
    t,
    tools(write("ok.txt", "call_0")),
    tools(tool("workspace_read", { path: "ok.txt" }, "call_0")),
    done,
    tools(write("wrong.txt"), tool("workspace_read", { path: 42 })),
  );
  assert.equal((await run()).ok, true);
  const log = posts[2].messages;
  const ids = log.filter((m) => m.tool_calls).map((m) => m.tool_calls[0].id);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(
    log.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
    ids,
  );
  const incomplete = await run();
  assert.equal(incomplete.code, "LOCAL_TOOL_INVALID");
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.status, "paused");
  assert.deepEqual(incomplete.toolCalls, []);
  assert.deepEqual(incomplete.skippedTools, ["workspace_write", "workspace_read"]);
  assert.match(posts.at(-1).messages.at(-1).content, /path.*string/);
  assert.deepEqual(await fs.readdir(cwd), ["ok.txt"]);
});

test("invalid JSON, fields and skipped siblings get paired feedback, then run exactly once", async (t) => {
  const { run, posts, cwd, call } = await setup(
    t,
    tools(write("ok.txt"), {
      ...tool("workspace_read", {}),
      function: { name: "workspace_read", arguments: "{" },
    }),
    tools(write("ok.txt"), tool("workspace_read", { path: "ok.txt", typo: "sensitive" })),
    tools(write("ok.txt"), tool("workspace_read", { path: "ok.txt" })),
    done,
  );
  const r = await run();
  assert.equal(r.ok, true);
  assert.equal(r.invalidBatches, 2);
  assert.equal(r.modelRounds, 4);
  assert.equal(r.toolCalls.length, 2);
  assert.deepEqual(await fs.readdir(cwd), ["ok.txt"]);
  const previous = posts[1].messages.at(-3).tool_calls;
  assert.equal(previous[1].function.arguments, "{}");
  for (const post of posts.slice(1, 3)) {
    const ids = post.messages.at(-3).tool_calls.map((call) => call.id);
    const feedback = post.messages.slice(-2);
    assert.deepEqual(
      feedback.map((m) => m.tool_call_id),
      ids,
    );
    assert.match(feedback[0].content, /LOCAL_TOOL_SKIPPED/);
    assert.match(feedback[1].content, /LOCAL_TOOL_INVALID/);
    assert.doesNotMatch(feedback[1].content, /sensitive/);
  }
  assert.match(posts[1].messages.at(-1).content, /JSON object/);
  assert.match(posts[2].messages.at(-1).content, /typo/);
  const history = await call("llm_requests", { provider: "local", nonce: r.nonce });
  assert.equal(history.requests[0].invalidBatches, 2);
  assert.doesNotMatch(JSON.stringify(history), /sensitive|ok\.txt|private reasoning/);
});

test("local project passes 32 rounds and 64 calls, then continues with compact receipts", async (t) => {
  const rounds = Array.from({ length: 34 }, () =>
    tools(tool("workspace_list", {}, "0"), tool("workspace_list", {}, "1")),
  );
  const { run, posts } = await setup(t, ...rounds, done, done);
  const first = await run({}, "llm_chat");
  assert.equal(first.ok, true);
  assert.equal(first.modelRounds, 35);
  assert.equal(first.toolSummary.workspace_list.completed, 68);
  assert.equal(first.usage.total_tokens, 420);
  const next = await run({ sessionId: first.sessionId, keepAlive: false, markdown: "continue" }, "llm_chat");
  assert.equal(next.ok, true);
  assert.match(posts.at(-1).messages.at(-2).content, /all done\n.*Hub execution receipts/);
  assert.doesNotMatch(JSON.stringify(posts.at(-1).messages), /tool_call_id|private reasoning/);
});

test("a work checkpoint keeps the first chat, rejects the entire over-budget batch and never replays it", async (t) => {
  const { run, posts, cwd, call } = await setup(
    t,
    tools(write()),
    tools(...Array.from({ length: 256 }, (_, i) => write("skip.txt", "x" + i))),
    tools(tool("workspace_read", { path: "output.txt" })),
    done,
  );
  const first = await run({ markdown: "initial task" }, "llm_chat");
  assert.equal(first.code, "LOCAL_AGENT_LIMIT");
  assert.equal(first.status, "paused");
  assert.equal(first.ok, false);
  assert.equal(first.retryable, false);
  assert.match(first.sessionId, /^[a-f0-9]{48}$/);
  assert.equal(first.toolCalls.length, 1);
  const history = await call("llm_requests", { provider: "local", nonce: first.nonce });
  assert.equal(history.requests[0].status, "paused");
  assert.ok(!JSON.stringify(history).includes(first.sessionId));
  const next = await run({ sessionId: first.sessionId, markdown: "continue", keepAlive: false }, "llm_chat");
  assert.equal(next.ok, true);
  assert.deepEqual(await fs.readdir(cwd), ["output.txt"]);
  assert.equal(posts[2].messages.at(-3).content, "initial task");
  assert.match(posts[2].messages.at(-2).content, /workspace_write.*completed/);
  assert.doesNotMatch(
    JSON.stringify(posts[2].messages),
    /skip\.txt|roundtrip|private reasoning|tool_call_id/,
  );
});

test("a raw local tool request is corrected in the same turn, never executed or replayed", async (t) => {
  const raw = '[TOOL_CALLS]workspace_run[ARGS]{"argv":["node","--never-execute","timeoutMs":90000}';
  const { run, posts, call } = await setup(t,
    message("I will check." + raw),
    tools(tool("workspace_run", { argv: ["node", "--version"] })),
    done, done,
  );
  const r = await run({ hubMedia: false, nonce: "text-call-repair" }, "llm_chat");
  assert.equal(r.unparsedToolCalls, 1);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].tool, "workspace_run");
  assert.equal(r.modelRounds, 3);
  assert.match(posts[1].messages.at(-1).content, /did not execute.*argv array/);
  const follow = await run({ sessionId: r.sessionId, markdown: "continue", keepAlive: false, hubMedia: false }, "llm_chat");
  assert.equal(follow.status, "completed");
  const history = await call("llm_requests", { provider: "local", nonce: "text-call-repair" });
  assert.equal(history.requests[0].unparsedToolCalls, 1);
  assert.doesNotMatch(JSON.stringify([r, history, posts]), /TOOL_CALLS|never-execute/);
});

test("repeated tool text pauses with receipts, including after a denied read, without replay", async (t) => {
  const raw = message('[TOOL_CALLS]workspace_write[ARGS]{"path":"never.txt","text":"do not repeat"}');
  const { run, posts, cwd } = await setup(t, tools(write(), tool("workspace_read", { path: ".env" })),
    raw, raw, raw, done);
  const r = await run({}, "llm_chat");
  assert.equal(r.status, "paused");
  assert.equal(r.code, "LOCAL_TOOL_TEXT");
  assert.equal(r.ok, false);
  assert.equal(r.retryable, false);
  assert.equal(r.unparsedToolCalls, 3);
  assert.deepEqual(r.deniedTools, ["workspace_read"]);
  assert.deepEqual(r.skippedTools, ["workspace_write"]);
  assert.deepEqual(r.toolSummary.workspace_write, { completed: 1 });
  assert.deepEqual(await fs.readdir(cwd), ["output.txt"]);
  assert.equal(posts.length, 4);
  assert.equal((await run({ sessionId: r.sessionId, markdown: "continue", keepAlive: false }, "llm_chat")).ok, true);
  assert.match(JSON.stringify(posts.at(-1)), /execution receipts/);
  assert.doesNotMatch(JSON.stringify([r, ...posts]), /TOOL_CALLS|never\.txt/);
});

test("tool examples in documentation and ordinary chat stay text, genuine XML slips do not", async (t) => {
  const raw = '[TOOL_CALLS]workspace_read[ARGS]{"path":"private.md"}';
  const examples = ["```text", raw, "```", "~~~", raw, "~~~", "> " + raw, "`" + raw + "`",
    "Use `[TOOL_CALLS]not_offered[ARGS]{}` as an example."].join("\n");
  const { run, call, posts } = await setup(t,
    message(examples), message(raw),
    message('Inspect:\n<tool_call>\n{"name":"workspace_read","arguments":{"path":"private-example.md"}}</tool_call>'),
    tools(tool("workspace_read", { path: "allowed.md" })), done,
  );
  assert.equal((await run()).answer, examples);
  assert.equal((await call("llm_chat", { ...base, keepAlive: false })).answer, raw);
  const r = await run();
  assert.equal(r.unparsedToolCalls, 1);
  assert.equal(r.toolCalls.length, 1);
  assert.doesNotMatch(JSON.stringify(posts.slice(2)), /private-example/);
});

test("a mixed native and text batch pauses before any action, without storing either argument", async (t) => {
  const { run, posts, cwd } = await setup(t,
    message('준비합니다: [TOOL_CALLS][{"name":"workspace_read","arguments":{"path":"omitted.md"}}]', [write()]),
    done,
  );
  const r = await run({}, "llm_chat");
  assert.equal(r.status, "paused");
  assert.equal(r.code, "LOCAL_TOOL_TEXT");
  assert.deepEqual(r.toolCalls, []);
  assert.deepEqual(r.skippedTools, ["workspace_read", "workspace_write"]);
  assert.deepEqual(await fs.readdir(cwd), []);
  await run({ sessionId: r.sessionId, markdown: "continue", keepAlive: false }, "llm_chat");
  assert.doesNotMatch(JSON.stringify([r, posts]), /omitted\.md|output\.txt/);
});

test("new valid calls reset the text repair budget and unknown names are never echoed", async (t) => {
  const slip = message('[TOOL_CALLS]unknown-private[ARGS]{}');
  const ok = tools(tool("workspace_list", {}));
  const { run, posts } = await setup(t, slip, slip, ok, message("[TOOL_CALLS]workspace_list{}"), ok, done);
  const r = await run();
  assert.equal(r.unparsedToolCalls, 3);
  assert.equal(r.toolCalls.length, 2);
  assert.equal(r.ok, true);
  assert.doesNotMatch(JSON.stringify([r, posts]), /unknown-private/);
});

test("repeated bad arguments pause, and a later truncated reply retains the pinned chat", async (t) => {
  const bad = tools(tool("workspace_read", {}));
  const { run, posts, cwd } = await setup(
    t,
    bad,
    bad,
    bad,
    bad,
    tools(write()),
    message(null, [write("cut.txt")], "length"),
    done,
  );
  const first = await run({}, "llm_chat");
  assert.equal(first.code, "LOCAL_TOOL_INVALID");
  assert.equal(first.invalidBatches, 4);
  assert.equal(first.status, "paused");
  assert.equal(posts.length, 4);
  assert.match(posts[1].messages.at(-1).content, /required.*path/);
  const next = await run({ sessionId: first.sessionId, markdown: "continue" }, "llm_chat");
  assert.equal(next.status, "paused");
  assert.equal(next.code, "LOCAL_RESPONSE_TRUNCATED");
  assert.equal(next.finishReason, "length");
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(next.toolCalls[0].status, "completed");
  assert.deepEqual(await fs.readdir(cwd), ["output.txt"]);
  assert.equal((await run({ sessionId: next.sessionId, keepAlive: false }, "llm_chat")).ok, true);
  assert.doesNotMatch(JSON.stringify(posts.at(-1)), /cut\.txt|private reasoning/);
});

test("local file and skill pages accept explicit excerpts, preserving Unicode and revisions", async (t) => {
  const source = "a".repeat(16383) + "🎆" + "한".repeat(21000);
  const { run, posts, cwd } = await setup(
    t,
    tools(tool("workspace_read", { path: "file.txt", maxChars: 16384 })),
    tools(tool("workspace_read", { path: "file.txt", offset: 16383, maxChars: 65536 })),
    tools(tool("workspace_skill", { name: "hub-video-understanding" })),
    done,
    tools(tool("workspace_read", { path: "file.txt", revision: "0000000000000000" })),
    done,
  );
  await fs.writeFile(path.join(cwd, "file.txt"), source);
  assert.equal((await run()).ok, true);
  const [first, second, skill] = posts.slice(1).map((p) => JSON.parse(p.messages.at(-1).content));
  assert.equal(first.nextOffset, 16383);
  assert.equal(first.totalChars, source.length);
  assert.equal(first.revision, second.revision);
  assert.equal(first.text + second.text, source);
  assert.equal(second.nextOffset, undefined);
  assert.ok(skill.text.length > 3000);
  assert.equal((await run()).ok, false);
  assert.match(posts.at(-1).messages.at(-1).content, /File changed/);
});

test("an invalid duration prevents earlier writes and valid sound submissions in the same proposal", async (t) => {
  const args = { kind: "sfx", seconds: 0.3, prompt: "tap", idempotencyKey: "batch-args" };
  const { run, posts, cwd } = await setup(
    t,
    tools(
      write(),
      tool("sound_generate", args),
      tool("sound_extend", {
        sourceNonce: "11111111-1111-4111-8111-111111111111",
        prompt: "tap",
        seconds: 0.15,
        idempotencyKey: "bad",
      }),
    ),
    done,
  );
  const response = await run();
  assert.equal(response.status, "paused");
  assert.deepEqual(response.toolCalls, []);
  assert.deepEqual(await fs.readdir(cwd), []);
  assert.match(posts[1].messages.at(-2).content, /LOCAL_TOOL_SKIPPED/);
  assert.match(posts[1].messages.at(-1).content, /seconds.*0.1-second/);
  assert.ok(posts[0].tools.every((entry) => entry.function.parameters.additionalProperties === false));
});

test("server-only refinements are checked before any tool in a local batch", async (t) => {
  const { run, posts, cwd } = await setup(
    t,
    tools(
      write(),
      tool("sound_generate", { kind: "sfx", seconds: 0.3, prompt: "  ", idempotencyKey: "skip" }),
    ),
    done,
  );
  const r = await run();
  assert.deepEqual(r.toolCalls, []);
  assert.equal(r.invalidBatches, 1);
  assert.match(posts[1].messages.at(-1).content, /prompt/);
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("a deadline after a write preserves the chat and its receipt, not the raw transcript", async (t) => {
  const { hub, call, add } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "deadline-"));
  const controller = new AbortController();
  const { posts } = await add("deadline-local", "text-model", {
    response: (_, n) => {
      if (n === 1) return tools(write());
      if (n === 2) controller.abort(new DOMException("deadline", "TimeoutError"));
      return done;
    },
  });
  const args = { ...base, permissions: "workspace", cwd };
  let sessionId;
  await assert.rejects(
    dispatch(
      hub,
      "llm_chat",
      args,
      { signal: controller.signal },
      (a, extra) => chat(hub, a, extra, true),
      true,
    ),
    (e) => {
      assert.equal(e.details.timedOut, true);
      assert.equal(e.details.sessionClosed, false);
      assert.equal(e.details.toolCalls[0].status, "completed");
      sessionId = e.details.sessionId;
      return !!sessionId;
    },
  );
  const result = await call("llm_chat", { ...args, sessionId, keepAlive: false });
  assert.equal(result.ok, true);
  const prior = posts[2].messages.at(-2).content;
  assert.match(prior, /timed out/);
  assert.match(prior, /workspace_write.*completed/);
  assert.doesNotMatch(prior, /roundtrip|private reasoning/);
});

test("rejected or truncated first answers leave the last accepted conversation unchanged", async (t) => {
  const { hub, add, client } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "rejected-"));
  const { posts } = await add("pinned-local", "text-model", {
    status: (n) => n === 2 ? 422 : 200,
    response: (_, n) => n === 3 ? message("discard me", null, "length") : done,
  });
  const ask = async (args = {}) => {
    const r = await client.callTool({ name: "llm_chat", arguments: { ...base, permissions: "workspace", cwd, ...args } });
    return { isError: r.isError, ...JSON.parse(r.content[0].text) };
  };
  const { sessionId } = await ask();
  assert.ok(sessionId);
  for (const code of ["LOCAL_TOOLS_REJECTED", "LOCAL_RESPONSE_TRUNCATED"]) {
    const r = await ask({ markdown: "discard this follow-up", sessionId });
    assert.equal(r.isError, true);
    assert.equal(r.code, code);
    assert.equal(r.details.sessionId, sessionId);
    assert.equal(r.details.sessionClosed, false);
    assert.equal(!!r.details.notSubmitted, code === "LOCAL_TOOLS_REJECTED");
    assert.deepEqual(r.details.toolCalls, []);
  }
  const answer = await ask({ markdown: "shorter", sessionId, keepAlive: false });
  assert.equal(answer.ok, true);
  assert.deepEqual(posts.at(-1).messages.slice(1).map((m) => m.content), ["task", "all done", "shorter"]);
});

test("a changed account at timeout closes the session without hiding executed work", async (t) => {
  const { hub, add } = await fixture(t);
  const cwd = await fs.mkdtemp(path.join(hub.exchange, "revoked-"));
  const controller = new AbortController();
  await add("revoked-local", "text-model", {
    response: (_, n) => {
      if (n === 1) return tools(write());
      hub.update("revoked-local", { enabled: false });
      controller.abort(new DOMException("deadline", "TimeoutError"));
      return done;
    },
  });
  await assert.rejects(
    dispatch(hub, "llm_chat", { ...base, permissions: "workspace", cwd }, { signal: controller.signal },
      (a, extra) => chat(hub, a, extra, true), true),
    ({ details }) => {
      assert.equal(details.code, "CHAT_RESULT_WITHHELD");
      assert.equal(details.timedOut, true);
      assert.equal(details.sessionClosed, true);
      assert.equal(details.sessionId, undefined);
      assert.equal(details.toolCalls[0].status, "completed");
      return !!details.nonce;
    },
  );
  assert.equal(hub.chats.size, 0);
});

test("a skipped second write is not cleared by the first write and a useful answer survives", async (t) => {
  const { run, cwd } = await setup(t,
    tools(write("a", "first"), write("b", "second"), tool("workspace_read", { path: 5 })),
    tools(write("a"), tool("workspace_read", { path: "a" })),
    message("I only wrote the first file"),
  );
  const r = await run();
  assert.equal(r.status, "paused");
  assert.equal(r.ok, false);
  assert.equal(r.answer, "I only wrote the first file");
  assert.match(r.error, /skipped/);
  assert.deepEqual(r.skippedTools, ["workspace_write"]);
  assert.deepEqual(await fs.readdir(cwd), ["a"]);
});

test("video lookup validation and disallowed over-budget batches never execute sibling writes", async (t) => {
  const { run, cwd } = await setup(t,
    tools(write(), tool("video_status", { idempotencyKey: "   " })), done,
    tools(...Array.from({ length: 256 }, (_, i) => write("skip.txt", "x" + i)), tool("llm_chat", {})),
  );
  const invalid = await run();
  assert.equal(invalid.invalidBatches, 1);
  assert.deepEqual(invalid.toolCalls, []);
  const denied = await run();
  assert.equal(denied.status, "blocked");
  assert.equal(denied.code, "PERMISSION_DENIED");
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("the byte limit drops an unstarted batch, keeps earlier receipts and never replays private content", async (t) => {
  const heavy = tools(tool("workspace_list", {}));
  const unstarted = tools(write("unstarted.txt"));
  for (const item of [heavy, unstarted]) item.choices[0].message.reasoning_content = "hidden".repeat(500000);
  const { run, cwd, posts } = await setup(t, heavy, heavy, unstarted, done);
  const first = await run({}, "llm_chat");
  assert.equal(first.status, "paused");
  assert.equal(first.code, "LOCAL_AGENT_LIMIT");
  assert.deepEqual(first.toolSummary, { workspace_list: { completed: 2 } });
  assert.deepEqual(await fs.readdir(cwd), []);
  const second = await run({ sessionId: first.sessionId, keepAlive: false }, "llm_chat");
  assert.equal(second.ok, true);
  assert.doesNotMatch(JSON.stringify(posts.at(-1)), /hiddenhidden|unstarted\.txt/);
});

test("a bare project request lets the model discover arbitrary inputs and choose a skill", async (t) => {
  const { call, posts, args, cwd } = await setup(
    t,
    tools(tool("workspace_list", {})),
    tools(tool("workspace_list", { path: "assets" })),
    tools(tool("workspace_skill", { name: "hub-audio-understanding" })),
    done,
  );
  await fs.mkdir(path.join(cwd, "assets"));
  await fs.writeFile(path.join(cwd, "assets", "clip.mp4"), "NOT A VIDEO");
  await fs.writeFile(path.join(cwd, "assets", "sound.wav"), "NOT A WAV");
  const result = await call("llm_chat", { ...args, markdown: "Inspect the project.", keepAlive: false });
  assert.equal(result.imageCount, 0);
  assert.equal(result.videoInput, undefined);
  assert.equal(result.hubMedia, true);
  assert.deepEqual(
    result.toolCalls.map((c) => c.tool),
    ["workspace_list", "workspace_list", "workspace_skill"],
  );
  assert.equal(posts[0].messages.at(-1).content, "Inspect the project.");
  // Workspace prompts use the canonical path, even under a short or differently cased Windows TEMP.
  assert.ok(posts[0].messages[0].content.includes(JSON.stringify(await fs.realpath(cwd))));
  assert.doesNotMatch(JSON.stringify(posts[0].messages), /clip\.mp4|sound\.wav/);
  assert.match(posts[2].messages.at(-1).content, /sound\.wav/);
  assert.match(posts[2].messages.at(-1).content, /clip\.mp4/);
  assert.doesNotMatch(JSON.stringify(posts), /NOT A VIDEO|NOT A WAV|data:image|sampleSeconds/);
});

test("an explicit local media opt-out stays pinned and plain chat gets no tools", async (t) => {
  const { call, posts, args } = await setup(t);
  const first = await call("llm_chat", { ...args, hubMedia: false });
  assert.equal(first.hubMedia, false);
  const follow = { ...args, sessionId: first.sessionId };
  await assert.rejects(call("llm_chat", follow), /CHAT_MISMATCH/);
  await assert.rejects(call("llm_chat", { ...follow, hubMedia: true }), /CHAT_MISMATCH/);
  await call("llm_chat", { ...follow, hubMedia: false, keepAlive: false });
  await call("llm_headless_ask", { ...args, hubMedia: false });
  for (const req of posts) {
    assert.deepEqual(req.tools.map((t) => t.function.name).sort(), [
      "hub_accounts",
      "workspace_list",
      "workspace_read",
      "workspace_run",
      "workspace_skill",
      "workspace_write",
    ]);
  }
  await call("llm_chat", { ...base, keepAlive: false });
  assert.equal(posts.at(-1).tools, undefined);
});

test("retired sampling inputs are rejected with a workspace migration hint before inference", async (t) => {
  const { client, call, posts, args } = await setup(t);
  const registry = (await client.listTools()).tools;
  for (const name of ["llm_chat", "llm_headless_ask"]) {
    const { properties } = registry.find((t) => t.name === name).inputSchema;
    for (const key of ["videoPath", "frameCount", "startSeconds", "endSeconds"]) {
      assert.ok(!(key in properties));
      await assert.rejects(
        call(name, { ...args, [key]: key === "videoPath" ? "test.mp4" : 1 }),
        /permissions=workspace.*cwd/,
      );
    }
  }
  assert.equal(posts.length, 0);
});
