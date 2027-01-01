import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { headlessAsk, listProviders, listRequests } from "../src/core.js";
import { dispatch } from "../src/hub/dispatch.js";
import { fixture } from "./local-fixture.js";

async function writeImage(hub, name, shade = 255) {
  const filename = path.join(hub.exchange, name);
  const bytes = PNG.sync.write({ width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4, shade) });
  await fs.writeFile(filename, bytes);
  return {
    filename,
    part: { type: "image_url", image_url: { url: "data:image/png;base64," + bytes.toString("base64") } },
  };
}

test("local restricted chat pins the model and effort and never replays image bytes", async (t) => {
  const { add, call, hub } = await fixture(t);
  const response = { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "seen" } }] };
  const { posts } = await add("vision", "local model", { response });
  hub.update("vision", { effort: "high" });
  const image = await writeImage(hub, "local.png");
  const first = await call("llm_chat", { provider: "local", markdown: "look", images: [image.filename] });
  assert.equal(first.policy, "no_tools_http");
  assert.equal(first.imageCount, 1);
  assert.deepEqual(posts[0].messages[0].content[1], image.part);
  const follow = { provider: "local", sessionId: first.sessionId, markdown: "remember" };
  const second = await call("llm_chat", follow);
  assert.equal(second.sessionId, first.sessionId);
  assert.deepEqual(
    posts[1].messages.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.ok(!JSON.stringify(posts[1]).includes("base64"));
  for (const body of posts) {
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.tools, undefined);
    assert.equal(body.max_tokens, undefined);
  }
  hub.update("vision", { baseUrl: "http://localhost:40410/v1" });
  await assert.rejects(call("llm_chat", follow), /SESSION_LOST/);
  assert.equal(posts.length, 2);
});

test("a rejected oversize local follow-up does not destroy the previous conversation", async (t) => {
  const { add, client, call } = await fixture(t);
  const long = "x".repeat(3 * 1024 * 1024);
  const { posts } = await add("oversize", "model", {
    response: (_, n) => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: n < 3 ? long : "ok" } }] }),
  });
  const input = { provider: "local", markdown: "hello" };
  const first = await call("llm_chat", input);
  const args = { ...input, sessionId: first.sessionId };
  await call("llm_chat", args);
  const r = await client.callTool({ name: "llm_chat", arguments: { ...args, markdown: "a".repeat(2 * 1024 * 1024 - 200) } });
  const rejected = JSON.parse(r.content[0].text);
  assert.equal(rejected.code, "CHAT_HISTORY_FULL");
  assert.equal(rejected.details.sessionClosed, false);
  assert.equal(posts.length, 2);
  assert.equal((await call("llm_chat", { ...args, keepAlive: false })).answer, "ok");
  assert.equal(posts[2].messages.length, 5);
});

test("disabling a local account during a submitted edit withholds the reply and prevents a write", async (t) => {
  const { add, client, hub } = await fixture(t);
  const file = path.join(hub.exchange, "check.txt");
  await fs.writeFile(file, "original");
  const content = JSON.stringify({ answer: "ok", changes: [{ before: "original", after: "updated" }] });
  const active = await add("during", "model", {
    response: { choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] },
    onPost: () => hub.update("during", { enabled: false }),
  });
  const result = await client.callTool({
    name: "llm_chat",
    arguments: {
      provider: "local",
      editPath: file,
      markdown: "update",
      nonce: "disable-during-001",
    },
  });
  const r = JSON.parse(result.content[0].text);
  assert.equal(r.code, "CHAT_RESULT_WITHHELD");
  assert.equal(r.details.submitted, true);
  assert.equal(r.details.nonce, "disable-during-001");
  assert.equal(r.details.applied, false);
  assert.equal(r.retryable, false);
  assert.doesNotMatch(r.error, /no message sent|retry/i);
  assert.equal(await fs.readFile(file, "utf8"), "original");
  assert.equal(active.posts.length, 1);
  assert.equal(hub.chats.size, 0);
});

test("timeouts preserve the restricted request nonce and session state", async (t) => {
  const { add, client, hub } = await fixture(t);
  const model = await add("silent", "model", { hang: true });
  const result = await client.callTool({
    name: "llm_chat",
    arguments: { provider: "local", markdown: "hello", nonce: "timeout-123", timeoutMs: 1500 },
  });
  const r = JSON.parse(result.content[0].text);
  assert.equal(r.status, "timed_out");
  assert.equal(r.details.nonce, "timeout-123");
  assert.equal(r.details.sessionClosed, true);
  assert.equal(model.posts.length, 1);
  assert.equal(hub.chats.size, 0);
});

test("local edits reject unexpected commands and nonterminal replies without touching files or falling back", async (t) => {
  const { add, call, hub } = await fixture(t);
  const file = path.join(hub.exchange, "output.txt");
  await fs.writeFile(file, "before");
  const content = JSON.stringify({ answer: "changed", changes: [{ before: "before", after: "after" }] });
  for (const [index, extra, reason] of [
    [0, { tool_calls: [{ id: "x" }] }, "stop"],
    [1, { function_call: { name: "shell" } }, "stop"],
    [2, {}, "tool_calls"],
    [3, {}, "unknown"],
    [4, {}, "length"],
    [5, {}, undefined],
  ]) {
    const id = "model-" + index;
    const response = {
      choices: [{ finish_reason: reason, message: { role: "assistant", content, ...extra } }],
    };
    const { posts } = await add(id, id, { response });
    await assert.rejects(
      call("llm_chat", { provider: "local", account: id, editPath: file, markdown: "change" }),
      /CHAT_POLICY_MISMATCH|CHAT_INCOMPLETE|LOCAL_RESPONSE_TRUNCATED/,
    );
    assert.equal(posts.length, 1);
    assert.equal(await fs.readFile(file, "utf8"), "before");
    assert.equal(hub.chats.size, 0);
  }
});

test("local is a managed provider without tmux and exposes Model IDs without server addresses", async (t) => {
  const { add, hub, call, client } = await fixture(t);
  const localCatalog = async () => (await call("llm_list_providers")).providers.find((p) => p.id === "local");
  assert.equal((await localCatalog()).headlessAvailable, false);
  await add("offline", "off", { enabled: false });
  const disabled = await localCatalog();
  assert.equal(disabled.headlessAvailable, false);
  assert.equal(disabled.defaultModel, null);
  const active = await add("backend", "model-id");
  hub.setNames("backend", { callId: "daily" });
  const { tools } = await client.listTools();
  const images = tools.find((x) => x.name === "llm_headless_ask").inputSchema.properties.images;
  assert.equal(images.type, "array");
  assert.equal(images.items.type, "string");
  assert.equal(images.minItems, 1);
  assert.equal(images.maxItems, 16);
  assert.match(images.description, /provider=local/);
  const accepting = tools.filter((x) => x.inputSchema.properties.provider?.enum?.includes("local"));
  assert.deepEqual(accepting.map((x) => x.name).sort(), [
    "llm_chat",
    "llm_headless_ask",
    "llm_requests",
    "llm_write_input",
  ]);
  const catalog = await call("llm_list_providers");
  const local = catalog.providers.find((p) => p.id === "local");
  assert.deepEqual(local.models, ["model-id"]);
  assert.equal(local.headlessAvailable, true);
  assert.equal(local.defaultModel, "model-id");
  assert.equal(local.tmuxAvailable, false);
  assert.equal(local.executable, undefined);
  assert.ok(local.effortLevels.includes("max"));
  assert.equal(local.effortLevelsVaryByModel, true);
  const accounts = await call("hub_accounts");
  assert.equal(accounts.accounts.find((a) => a.id === "daily").model, "model-id");
  assert.ok(!JSON.stringify([accounts, catalog]).includes(active.baseUrl));
  hub.update("offline", { enabled: true });
  assert.equal((await localCatalog()).defaultModel, null);
  assert.equal(active.probes(), 0);
  assert.equal(
    listProviders().some((p) => p.id === "local"),
    false,
  );
  await assert.rejects(headlessAsk({ provider: "local", markdown: "hello" }), /provider must/);
  await assert.rejects(listRequests({ provider: "local" }), /provider must/);
  await assert.rejects(call("llm_tmux_start", { provider: "local" }), /provider/i);
});

test("headless CLI strips legacy extras while local refuses unknown fields", async (t) => {
  const { call, ask } = await fixture(t);
  // A leaked command would fail the HTTP workspace guard before account selection.
  const params = { markdown: "question", command: "never run", vendorExtra: true };
  await assert.rejects(
    call("llm_headless_ask", { provider: "codex", ...params }),
    /No enabled, compatible account/,
  );
  await assert.rejects(ask(params), /unrecognized|unexpected|unknown key/i);
  await assert.rejects(
    ask({ markdown: "question", baseUrl: "http:\/\/127.0.0.1:1234/v1" }),
    /unrecognized|unexpected|unknown key/i,
  );
});

test("local requests are isolated, track history by call ID and preserve Markdown verbatim", async (t) => {
  const { hub, add, call, ask } = await fixture(t);
  const backend = await add("backend", "model-id");
  hub.setNames("backend", { callId: "daily" });
  const markdown = "안녕하세요!\n\nKeep **all** content, including the trailing newline.\n";
  const reply = await ask({ markdown, account: "daily", nonce: "local-turn-1" });
  assert.equal(reply.answer, "Local answer");
  assert.equal(reply.imageCount, 0);
  assert.equal(reply.accountId, "daily");
  assert.equal(reply.model, "model-id");
  assert.equal(reply.status, "completed");
  assert.equal(reply.usage.total_tokens, 19);
  assert.equal(await fs.readFile(reply.responsePath, "utf8"), reply.answer + "\n");
  assert.equal(hub.get("backend").status, "ready");
  const { inputPath } = await call("llm_write_input", { provider: "local", markdown: "new question" });
  await ask({ inputPath, nonce: "local-turn-2" });
  await assert.rejects(ask({ markdown, nonce: "local-turn-1" }), /NONCE_IN_USE/);
  assert.deepEqual(
    backend.posts,
    [markdown, "new question"].map((content) => ({
      model: "model-id",
      messages: [{ role: "user", content }],
      stream: false,
    })),
  );
  hub.setNames("backend", { callId: "renamed" });
  const meta = path.join(hub.state, "requests", "local", "local-turn-1.meta.json");
  assert.doesNotMatch(await fs.readFile(meta, "utf8"), /Local answer|안녕하세요|127\.0\.0\.1/);
  for (const filter of [{}, { provider: "local", mode: "headless" }]) {
    const history = await call("llm_requests", filter);
    assert.equal(history.total, 2);
    assert.ok(history.requests.every((r) => r.imageCount === 0));
    assert.ok(history.requests.every((r) => r.accountId === "renamed" && r.status === "completed"));
    assert.doesNotMatch(JSON.stringify(history), /Local answer|new question|안녕하세요|127\.0\.0\.1/);
  }
});

test("local vision sends ordered bytes with either prompt source and records only the image count", async (t) => {
  const { hub, add, ask, call } = await fixture(t);
  const backend = await add("backend", "model-id");
  const first = await writeImage(hub, "private-z.jpg", 127); // MIME follows file contents.
  const second = await writeImage(hub, "private-a.png");
  const markdown = "Compare the attached pictures.\n";
  const { inputPath } = await call("llm_write_input", { provider: "local", markdown });
  for (const [i, source] of [{ markdown }, { inputPath }].entries()) {
    const nonce = "local-vision-" + i;
    const reply = await ask({ ...source, images: [first.filename, second.filename], effort: "high", nonce });
    assert.deepEqual(backend.posts[i], {
      model: "model-id",
      messages: [{ role: "user", content: [{ type: "text", text: markdown }, first.part, second.part] }],
      stream: false,
      reasoning_effort: "high",
    });
    assert.equal(reply.imageCount, 2);
    const history = await call("llm_requests", { provider: "local", nonce });
    assert.equal(history.requests[0].imageCount, 2);
    const meta = await fs.readFile(path.join(hub.state, "requests", "local", nonce + ".meta.json"), "utf8");
    assert.doesNotMatch(JSON.stringify([reply, history, meta]), /private-z|private-a|data:image|iVBORw0KGgo/);
    assert.equal(await fs.readFile(reply.inputPath, "utf8"), markdown);
  }
});

test("invalid local attachments cannot be dropped, partially sent or forwarded to a CLI", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const backend = await add("backend", "model-id");
  const { filename } = await writeImage(hub, "valid.png");
  const bad = path.join(hub.exchange, "invalid.png");
  const blocked = path.join(hub.home, "blocked.png");
  await fs.writeFile(bad, "not an image");
  await fs.copyFile(filename, blocked);
  const markdown = "inspect";
  for (const images of [
    [],
    Array(17).fill(filename),
    [{ path: filename }],
    ["https://example.invalid/test.png"],
    [hub.exchange],
    [blocked],
    [filename, bad],
    [filename, path.join(hub.exchange, "missing.png")],
  ])
    await assert.rejects(ask({ markdown, images }));
  await assert.rejects(ask({ provider: "codex", markdown, images: [filename] }), /local/i);
  const full = path.join(hub.exchange, "full.png");
  await fs.writeFile(full, "");
  await fs.truncate(full, 32 * 1024 * 1024);
  await assert.rejects(ask({ markdown, images: [filename, full] }), /Combined chat images exceed 32 MiB/);
  assert.equal(backend.probes(), 0);
  assert.equal(backend.posts.length, 0);
});

test("a backend rejecting vision gets one image POST and no text retry or account fallback", async (t) => {
  const { hub, add, ask, call } = await fixture(t);
  const first = await add("first", "one", { status: 400, response: { error: "private rejection" } });
  const second = await add("second", "one");
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first", "second"] });
  const { filename, part } = await writeImage(hub, "private-vision.png");
  const nonce = "local-rejected";
  await assert.rejects(ask({ markdown: "inspect", images: [filename], nonce }), /HTTP 400/);
  assert.equal(first.posts.length, 1);
  assert.deepEqual(first.posts[0].messages[0].content[1], part);
  assert.equal(second.probes(), 0);
  assert.equal(second.posts.length, 0);
  const history = await call("llm_requests", { provider: "local", nonce });
  assert.equal(history.requests[0].status, "failed");
  assert.equal(history.requests[0].imageCount, 1);
  assert.doesNotMatch(JSON.stringify(history), /private-vision|private rejection|data:image|iVBORw0KGgo/);
});

test("local effort follows the selected account, a one-off override and reset to server default", async (t) => {
  const { hub, add, ask, call } = await fixture(t);
  const first = await add("first", "one", { models: ["other"] });
  const second = await add("second", "two", { appliedEffort: "high" });
  hub.update("first", { effort: "low" });
  hub.update("second", { effort: "max" });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first", "second"] });
  const rows = (await call("hub_accounts")).accounts;
  assert.deepEqual(rows.map((a) => a.defaultEffort).sort(), ["low", "max"]);
  const firstReply = await ask({ markdown: "default" });
  assert.equal(firstReply.requestedEffort, "max");
  assert.equal(firstReply.appliedEffort, "high");
  const history = (await call("llm_requests", { provider: "local" })).requests;
  assert.equal(history[0].requestedEffort, "max");
  assert.equal(history[0].appliedEffort, "high");
  assert.equal((await ask({ markdown: "override", effort: "none" })).requestedEffort, "none");
  assert.equal(hub.get("second").effort, "max");
  hub.update("second", { effort: null });
  const reply = await ask({ markdown: "server" });
  assert.equal(Object.hasOwn(reply, "requestedEffort"), false);
  assert.deepEqual(
    second.posts.map((p) => p.reasoning_effort),
    ["max", "none", undefined],
  );
  assert.equal(Object.hasOwn(second.posts[2], "reasoning_effort"), false);
  assert.equal(first.posts.length, 0);
});

test("local length errors retain safe MCP diagnostics and never publish or resubmit an incomplete answer", async (t) => {
  const { hub, add, call, client } = await fixture(t);
  const usage = { prompt_tokens: 120, completion_tokens: 99, total_tokens: 219 };
  const first = await add("first", "one", {
    appliedEffort: "max",
    response: {
      choices: [{ finish_reason: "length", message: { role: "assistant", content: "private partial" } }],
      usage: { ...usage, completion_tokens_details: { reasoning_tokens: "private" }, secret: "private" },
    },
  });
  const second = await add("second", "one");
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first", "second"] });
  const nonce = "local-truncated";
  const result = await client.callTool({
    name: "llm_headless_ask",
    arguments: { provider: "local", markdown: "private question", effort: "max", nonce },
  });
  assert.equal(result.isError, true);
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.code, "LOCAL_RESPONSE_TRUNCATED");
  assert.equal(body.retryable, false);
  const history = await call("llm_requests", { provider: "local", nonce });
  assert.equal(history.total, 1);
  const [record] = history.requests;
  for (const info of [record, body.details]) {
    assert.equal(info.finishReason, "length");
    assert.equal(info.maxTokens, null);
    assert.equal(info.requestedEffort, "max");
    assert.equal(info.appliedEffort, "max");
    assert.deepEqual(info.usage, usage);
  }
  assert.equal(record.status, "failed");
  assert.equal(record.responsePath, undefined);
  assert.doesNotMatch(JSON.stringify([body, record]), /private|127\.0\.0\.1/);
  assert.equal(first.posts.length, 1);
  assert.equal(Object.hasOwn(first.posts[0], "max_tokens"), false);
  assert.equal(second.probes(), 0);
  assert.equal(hub.activeRequests.size, 0);
});

test("one loaded local model wins over the order, without inferring readiness from sibling replicas", async (t) => {
  const { hub, add, call, ask } = await fixture(t);
  const models = [
    { id: "base", loaded: false },
    { id: "other", loaded: true },
    { id: "other-a", replica_of: "other", loaded: true },
    { id: "other-b", replica_of: "other", loaded: false },
  ];
  const server = await add("first", "base", { models });
  hub.add({ id: "second", provider: "local", mode: "local", baseUrl: server.baseUrl, model: "other-a", modelAlias: "둘째", effort: "max" });
  hub.add({ id: "third", provider: "local", mode: "local", baseUrl: server.baseUrl, model: "other-b" });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first", "third", "second"] });
  const live = await call("hub_accounts", { checkLocal: true });
  assert.equal(server.probes(), 1);
  assert.deepEqual(live.accounts.map((a) => a.availability), ["model-unloaded", "loaded", "model-unloaded"]);
  assert.equal(live.accounts[1].modelAlias, "둘째");
  assert.ok(!JSON.stringify(live).includes(server.baseUrl));
  const answer = await ask({ markdown: "auto" });
  assert.equal(answer.accountId, "second");
  assert.equal(answer.model, "other-a");
  assert.equal(server.posts[0].reasoning_effort, "max");
  await assert.rejects(ask({ model: "base", markdown: "no" }), /LOCAL_MODEL_UNLOADED/);
  await assert.rejects(ask({ account: "third", markdown: "no" }), /LOCAL_MODEL_UNLOADED/);
  models[0].loaded = true;
  await assert.rejects(ask({ markdown: "ambiguous" }), /LOCAL_MODEL_AMBIGUOUS/);
  models[2].loaded = false;
  assert.equal((await ask({ markdown: "changed" })).model, "base");
  models[0].loaded = false;
  await assert.rejects(ask({ markdown: "none" }), /LOCAL_MODEL_UNLOADED/);
  assert.deepEqual(server.posts.map((p) => p.model), ["other-a", "base"]);
});

test("a common model ID follows the server's ready replica without loading or guessing a different model", async (t) => {
  const { add, hub, ask } = await fixture(t);
  const models = [
    { id: "voice", loaded: true },
    { id: "voice-a", replica_of: "voice", loaded: false },
    { id: "voice-b", replica_of: "voice", loaded: true },
    { id: "other", loaded: true },
  ];
  const server = await add("local-voice", "voice", { models });
  hub.update("local-voice", { modelAlias: "목소리" });
  const args = { model: "목소리", markdown: "ready" };
  assert.equal((await ask(args)).model, "voice");
  models[1].loaded = true;
  models[2].loaded = false;
  assert.equal((await ask(args)).model, "voice");
  models[0].loaded = models[1].loaded = false;
  await assert.rejects(ask(args), /LOCAL_MODEL_UNLOADED/);
  await assert.rejects(ask({ markdown: "auto" }), /LOCAL_MODEL_UNLOADED/);
  assert.deepEqual(server.posts.map((post) => post.model), ["voice", "voice"]);
});

test("local aliases resolve to one exact ID, honor same-model fallback, pin chats and stay separate from private names", async (t) => {
  const { hub, add, call, ask } = await fixture(t);
  const response = { model: "real-id", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] };
  const offline = await add("front", "real-id", { models: [{ id: "real-id", loaded: false }] });
  const second = await add("back", "real-id", { response });
  const other = await add("third", "ignored-id");
  hub.setNames("front", { alias: "display-only", callId: "private-call" });
  hub.update("front", { modelAlias: "  MyModel " });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["third", "front", "back"] });
  for (const output of [await call("llm_list_providers"), await call("hub_accounts")]) {
    assert.match(JSON.stringify(output), /MyModel/);
    assert.doesNotMatch(JSON.stringify(output), /display-only|127\.0\.0\.1/);
  }
  await assert.rejects(ask({ model: "display-only", markdown: "ignore" }), /Model ID/);
  await assert.rejects(ask({ model: "MyModel", account: "third", markdown: "ignore" }), /Model ID/);
  const first = await ask({ model: " MYmodel ", markdown: "hello" });
  assert.equal(first.accountId, "back");
  assert.equal(first.model, "real-id");
  assert.equal(offline.posts.length + other.probes(), 0);
  const chat = (args) => call("llm_chat", { provider: "local", markdown: "hi", ...args });
  const { sessionId } = await chat({ model: "mymodel" });
  await assert.rejects(chat({ sessionId, model: "ignored-id" }), /CHAT_MISMATCH/);
  await chat({ sessionId, model: "MyModel" });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["back"] });
  const providerInfo = async () => (await call("llm_list_providers")).providers.find((p) => p.id === "local");
  assert.deepEqual((await providerInfo()).modelAliases, [{ model: "real-id", modelAlias: "MyModel" }]);
  hub.update("back", { modelAlias: "mymodel" });
  assert.equal((await providerInfo()).modelAliases.length, 1);
  hub.setRoute({ provider: "local", purpose: "chat", order: ["third"] });
  assert.deepEqual((await providerInfo()).modelAliases, []);
  await assert.rejects(ask({ model: "MyModel", markdown: "excluded" }), /Model ID/);
  assert.deepEqual((await call("llm_list_providers")).providers.find((p) => p.id === "local").models, ["ignored-id"]);
  hub.update("front", { modelAlias: "new" });
  await chat({ sessionId, keepAlive: false });
  assert.deepEqual(second.posts.map((p) => p.model), Array(4).fill("real-id"));
  assert.equal(other.probes(), 0);
});

test("unverified catalogs cannot choose between IDs, verified readiness beats an unverified ID", async (t) => {
  const { add, call, ask } = await fixture(t);
  const models = [{ id: "b" }];
  const first = await add("first", "a", { models: ["a"] });
  const second = await add("second", "b", { models });
  await assert.rejects(ask({ markdown: "do not guess" }), /LOCAL_MODEL_UNVERIFIED/);
  assert.equal(first.posts.length + second.posts.length, 0);
  assert.deepEqual((await call("hub_accounts", { checkLocal: true })).accounts.map((a) => a.availability), ["listed", "listed"]);
  models[0].loaded = true;
  assert.equal((await ask({ markdown: "auto" })).model, "b");
  assert.equal((await ask({ model: "a", markdown: "explicit" })).model, "a");
});

test("automatic routing never submits to a catalog-only server, even with one ID or an unloaded competitor", async (t) => {
  const { add, ask, hub } = await fixture(t);
  const first = await add("catalog", "a", { models: ["a"] });
  await assert.rejects(ask({ markdown: "single" }), /LOCAL_MODEL_UNVERIFIED/);
  const cold = await add("cold", "b", { models: [{ id: "b", loaded: false }, { id: "a", loaded: false }] });
  await assert.rejects(ask({ markdown: "mixed" }), /LOCAL_MODEL_UNLOADED/);
  hub.update("cold", { model: "a" });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["cold", "catalog"] });
  await assert.rejects(ask({ markdown: "single ID" }), /LOCAL_MODEL_UNLOADED/);
  await assert.rejects(ask({ model: "a", markdown: "same model" }), /LOCAL_MODEL_UNLOADED/);
  assert.equal(first.posts.length + cold.posts.length, 0);
  assert.equal((await ask({ account: "catalog", markdown: "explicit" })).model, "a");
});

test("automatic selection stops if the leased catalog loses confirmation or gains another model", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const models = [{ id: "a" }, { id: "b" }];
  let change;
  const server = await add("first", "a", {
    models,
    onProbe: () => { if (server.probes() % 2 === 0) change(); },
  });
  hub.add({ id: "second", provider: "local", mode: "local", baseUrl: server.baseUrl, model: "b" });
  for (const [initial, next, other] of [
    [true, true, true],
    [true, undefined, undefined],
  ]) {
    models[0].loaded = initial;
    models.splice(1, 1, { id: "b", loaded: false });
    change = () => {
      models[0].loaded = next;
      models.splice(1, 1, { id: "b", loaded: other });
    };
    await assert.rejects(ask({ markdown: "never submit" }), /LOCAL_MODEL_CHANGED/);
  }
  assert.equal(server.posts.length, 0);
  assert.equal(hub.db.prepare("SELECT count(*) AS n FROM lease").get().n, 0);
});

test("inconsistent load flags cannot authorize a prompt or select a different model", async (t) => {
  const { add, ask, call } = await fixture(t);
  const models = [{ id: "a", loaded: true }, { id: "a", loaded: false }];
  const first = await add("first", "a", { models });
  const second = await add("second", "b", { models: [{ id: "b", loaded: true }] });
  for (const other of [{ id: "a", loaded: false }, { id: "b" }, { id: "a", loaded: "false" }]) {
    models[1] = other;
    assert.equal((await call("hub_accounts", { checkLocal: true })).accounts[0].availability, "local-invalid");
    await assert.rejects(ask({ markdown: "never submit" }), /LOCAL_MODEL_AMBIGUOUS/);
    await assert.rejects(ask({ model: "a", markdown: "never submit" }), /local-invalid/);
  }
  assert.equal(first.posts.length + second.posts.length, 0);
});

test("a malformed HTTP response cannot be treated as an offline competitor", async (t) => {
  const { add, ask, call } = await fixture(t);
  await add("first", "other-id", { malformed: true });
  const ready = await add("second", "available", { models: [{ id: "available", loaded: true }] });
  const accounts = (await call("hub_accounts", { checkLocal: true })).accounts;
  assert.equal(accounts[0].availability, "local-invalid");
  await assert.rejects(ask({ markdown: "never submit" }), /LOCAL_MODEL_AMBIGUOUS/);
  assert.equal(ready.posts.length, 0);
});

test("a lost catalog cannot pick a different ID and an unexpected upgrade releases the request", { timeout: 15000 }, async (t) => {
  const { hub, add, ask } = await fixture(t);
  await add("first", "unverified", { upgrade: "GET" });
  const healthy = await add("other", "other-id", { models: [{ id: "other-id", loaded: true }] });
  await assert.rejects(ask({ markdown: "never send" }), /LOCAL_MODEL_AMBIGUOUS/);
  assert.equal(healthy.posts.length, 0);
  await add("post", "upgrade", { upgrade: "POST" });
  await assert.rejects(ask({ model: "upgrade", markdown: "test" }), /interrupted/);
  assert.equal(hub.activeRequests.size, 0);
  assert.equal(hub.db.prepare("SELECT count(*) AS n FROM lease").get().n, 0);
});

test("local lost readiness and response model mismatch never cause another POST or publish a foreign answer", async (t) => {
  const { add, ask } = await fixture(t);
  const server = await add("first", "a", {
    response: { model: "unexpected", choices: [{ message: { role: "assistant", content: "wrong answer" } }] },
  });
  const conflict = await add("second", "b", { status: 409 });
  const backup = await add("third", "b");
  await assert.rejects(ask({ model: "a", markdown: "check" }), (e) => /LOCAL_MODEL_MISMATCH/.test(e.message) && !e.message.includes("wrong answer"));
  await assert.rejects(ask({ model: "b", markdown: "check" }), /LOCAL_MODEL_CONFLICT/);
  assert.equal(server.posts.length, 1);
  assert.equal(conflict.posts.length, 1);
  assert.equal(backup.probes(), 0);
});

test("local explicit models, pins and unsupported options fail closed before contacting other accounts", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const first = await add("first", "alpha");
  const second = await add("second", "beta");
  hub.add({ id: "cloud", provider: "codex", mode: "key", keyRef: "HUB_KEY_UNUSED" });
  for (const args of [
    { model: "unknown" },
    { model: "" },
    { model: "alpha", account: "second" },
    { account: "cloud" },
    { effort: "unknown" },
    { inputMode: "auto" },
    { cwd: hub.exchange },
    { baseUrl: first.baseUrl },
    { command: "ignored" },
  ])
    await assert.rejects(ask({ markdown: "never send", ...args }));
  assert.equal(first.probes() + second.probes(), 0);
  assert.equal(hub.get("cloud").status, "unchecked");
  const selected = await ask({ model: "beta", markdown: "use beta" });
  assert.equal(selected.accountId, "second");
  assert.equal(first.probes(), 0);
  assert.equal(second.posts.length, 1);
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first"] });
  await assert.rejects(ask({ model: "beta", markdown: "excluded" }), /Model ID/);
  hub.setRoute({ provider: "local", purpose: "chat", order: [], excludeAll: true });
  await assert.rejects(ask({ markdown: "excluded" }), /excluded/);
  assert.equal((await ask({ account: "first", markdown: "pinned" })).accountId, "first");
});

test("local failover follows only the explicit order before submission, never after a POST", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const last = await add("a-last", "local-id");
  const missing = await add("z-first", "local-id", { models: ["other-id"] });
  const failed = await add("y-second", "local-id", { status: 500 });
  const route = (order) => hub.setRoute({ provider: "local", purpose: "chat", order });
  route(["z-first", "y-second", "a-last"]);
  await assert.rejects(ask({ markdown: "only once", model: "local-id" }), /HTTP 500/);
  assert.equal(hub.get("z-first").status, "model-missing");
  assert.equal(missing.posts.length, 0);
  assert.equal(failed.posts.length, 1);
  assert.equal(last.probes(), 0);
  route(["z-first", "a-last"]);
  assert.equal((await ask({ markdown: "retry explicitly" })).accountId, "a-last");
  assert.equal(last.posts.length, 1);
});

test("an explicit model cannot change between candidate selection and the use lease", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const server = await add("second", "requested", { models: ["requested", "replacement"] });
  await add("first", "requested", {
    models: [],
    onProbe: () => hub.update("second", { baseUrl: server.baseUrl, model: "replacement" }),
  });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first", "second"] });
  await assert.rejects(ask({ model: "requested", markdown: "never send" }), /changed during preflight/);
  assert.equal(hub.get("second").model, "replacement");
  assert.equal(server.probes() + server.posts.length, 0);
});

test("a queued local endpoint cannot be replaced while another account is probed", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const replacement = await add("replacement", "same", { enabled: false });
  const second = await add("second", "same");
  await add("first", "same", {
    models: [],
    onProbe: () => hub.update("second", { baseUrl: replacement.baseUrl, model: "same" }),
  });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["first", "second"] });
  await assert.rejects(ask({ markdown: "never send" }), /changed during preflight/);
  assert.equal(second.probes() + replacement.probes(), 0);
  assert.equal(second.posts.length + replacement.posts.length, 0);
});

test("local rechecks both the probe result and the account immediately before POST", async (t) => {
  const { hub, add, ask } = await fixture(t);
  const replacement = await add("replacement", "same", { enabled: false });
  // Simulate a concurrent writer that does not know about endpoint leases.
  const original = await add("original", "same", {
    onProbe: () =>
      hub.db
        .prepare("UPDATE local_endpoint SET baseUrl=? WHERE accountId=?")
        .run(replacement.baseUrl, "original"),
  });
  await assert.rejects(ask({ markdown: "never send", account: "original" }), /changed during preflight/);
  assert.equal(original.posts.length + replacement.posts.length, 0);

  const late = await add("late", "same");
  for (const [change, expected] of [
    [() => hub.update("late", { enabled: false }), /disabled before submission/],
    [
      () => hub.db.prepare("UPDATE local_endpoint SET model='other' WHERE accountId='late'").run(),
      /changed during preflight/,
    ],
  ]) {
    hub.update("late", { enabled: true });
    await assert.rejects(
      dispatch(
        hub,
        "llm_headless_ask",
        { provider: "local", account: "late", markdown: "never send" },
        {},
        (args) => {
          change();
          return headlessAsk(args);
        },
      ),
      expected,
    );
  }
  assert.equal(late.probes(), 2);
  assert.equal(late.posts.length, 0);
});

test("the caller's timeout also covers the local model probe", { timeout: 15000 }, async (t) => {
  const { add, ask, hub } = await fixture(t);
  const backend = await add("backend", "model-id", { models: null });
  await assert.rejects(ask({ markdown: "never send", timeoutMs: 1000 }), /timed_out/);
  assert.equal(backend.probes(), 1);
  assert.equal(backend.posts.length, 0);
  assert.equal(hub.get("backend").status, "unchecked");
});

test(
  "local cancellation and timeout are recorded and release all active leases",
  { timeout: 15000 },
  async (t) => {
    const { hub, add, call, ask } = await fixture(t);
    const backend = await add("backend", "model-id", { hang: true });
    const controller = new AbortController();
    const request = dispatch(
      hub,
      "llm_headless_ask",
      {
        provider: "local",
        markdown: "cancel me",
        nonce: "local-cancel",
      },
      { signal: controller.signal },
      (args, extra) => headlessAsk({ ...args, signal: extra.signal }),
    );
    await backend.posted;
    assert.equal(hub.activeRequests.size, 1);
    controller.abort();
    await assert.rejects(request, (e) => e.details?.cancelled === true);
    await assert.rejects(ask({ markdown: "timeout", nonce: "local-timeout", timeoutMs: 1500 }), /timed_out/);
    const history = await call("llm_requests", { provider: "local" });
    assert.deepEqual(history.requests.map((r) => r.status).sort(), ["cancelled", "timed_out"]);
    assert.equal(hub.activeRequests.size, 0);
    assert.equal(hub.db.prepare("SELECT count(*) AS n FROM lease").get().n, 0);
    assert.equal(backend.posts.length, 2);
  },
);
