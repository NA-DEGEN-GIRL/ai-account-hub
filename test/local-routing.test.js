import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PNG } from "pngjs";
import { headlessAsk, listProviders, listRequests } from "../src/core.js";
import { dispatch } from "../src/hub/dispatch.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";

async function writeImage(hub, name, shade = 255) {
  const filename = path.join(hub.exchange, name);
  const bytes = PNG.sync.write({ width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4, shade) });
  await fs.writeFile(filename, bytes);
  return {
    filename,
    part: { type: "image_url", image_url: { url: "data:image/png;base64," + bytes.toString("base64") } },
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-local-routing-"));
  const hub = new Hub(root);
  const server = createServer(hub, { http: true });
  const client = new Client({ name: "local-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const sockets = [];
  t.after(async () => {
    await client.close();
    await server.close();
    for (const socket of sockets) {
      socket.closeAllConnections();
      socket.close();
    }
    hub.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await server.connect(right);
  await client.connect(left);

  async function add(
    id,
    model,
    {
      models = [model],
      enabled = true,
      status = 200,
      hang = false,
      onProbe,
      onPost,
      appliedEffort,
      response,
    } = {},
  ) {
    const posts = [];
    let probes = 0;
    const posted = Promise.withResolvers();
    const socket = http.createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && req.url === "/v1/models") {
        probes++;
        onProbe?.();
        if (!models) return;
        return res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
      let data = "";
      req.setEncoding("utf8");
      for await (const chunk of req) data += chunk;
      posts.push(JSON.parse(data));
      onPost?.();
      posted.resolve();
      if (hang) return;
      if (appliedEffort) res.setHeader("x-local-llm-reasoning-effort", appliedEffort);
      res.writeHead(status).end(
        JSON.stringify(
          response ?? {
            choices: [{ message: { role: "assistant", content: "Local answer" } }],
            usage: { total_tokens: 19 },
          },
        ),
      );
    });
    sockets.push(socket);
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const baseUrl = "http://127.0.0.1:" + socket.address().port + "/v1";
    hub.add({ id, provider: "local", mode: "local", baseUrl, model, enabled });
    return { posts, posted: posted.promise, probes: () => probes, baseUrl };
  }
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const ask = (args) => call("llm_headless_ask", { provider: "local", ...args });
  return { hub, client, add, call, ask };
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
  const second = await add("second", "two");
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
  const second = await add("second", "two");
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
