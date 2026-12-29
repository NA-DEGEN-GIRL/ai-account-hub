import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import {
  askLocal,
  completeLocal,
  listLocalModels,
  localModelCatalog,
  probeLocal,
} from "../src/hub/local-chat.js";

async function endpoint(t, route, host = "127.0.0.1") {
  const server = http.createServer(async (req, res) => {
    const data = [];
    for await (const part of req) data.push(part);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    route(req.url, res, data.length ? JSON.parse(Buffer.concat(data)) : undefined);
  });
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    mode: "local",
    provider: "local",
    model: "lab/model:8b",
    baseUrl: "http://localhost:" + server.address().port + "/v1/",
  };
}

test("local model discovery filters untrusted IDs, preserves order and ignores extra response fields", async (t) => {
  const a = await endpoint(t, (url, res) => {
    assert.equal(url, "/v1/models");
    res.end(
      JSON.stringify({
        data: [
          null,
          {},
          { id: "x\nx" },
          { id: "x".repeat(257) },
          { id: "beta" },
          { id: "lab/model:8b" },
          { id: "beta" },
        ],
      }),
    );
  });
  assert.deepEqual(await listLocalModels(a.baseUrl), ["beta", a.model]);
  assert.equal(await probeLocal(a), "ready");
  assert.equal(await probeLocal({ ...a, model: "other" }), "model-missing");
});

test("known local efforts only, account defaults for tool loops, applied effort kept distinct", async (t) => {
  const posts = [];
  const a = await endpoint(t, (url, res, body) => {
    if (url === "/v1/models")
      return res.end(
        JSON.stringify({
          data: [
            {
              id: "a",
              reasoning_efforts: ["low", "low", { value: "high" }, "xhigh", "max", "secret"],
              default_reasoning_effort: "max",
            },
            { id: "b", reasoning_efforts: "wrong", default_reasoning_effort: "secret" },
          ],
        }),
      );
    posts.push(body);
    res.setHeader("x-local-llm-reasoning-effort", posts.length === 1 ? "high" : "secret");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
  });
  assert.deepEqual((await localModelCatalog(a.baseUrl)).modelDetails, [
    { id: "a", efforts: ["low", "high", "xhigh", "max"], defaultEffort: "max" },
    { id: "b", efforts: [], defaultEffort: null },
  ]);
  const reply = await completeLocal(
    { ...a, effort: "xhigh" },
    {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function" }],
    },
  );
  assert.equal(reply.requestedEffort, "xhigh");
  assert.equal(reply.appliedEffort, "high");
  assert.equal(posts[0].reasoning_effort, "xhigh");
  assert.equal(posts[0].tool_choice, "auto");
  assert.equal(Object.hasOwn(await askLocal(a, { prompt: "again" }), "appliedEffort"), false);
  await assert.rejects(askLocal(a, { prompt: "never", effort: "unrecognized" }));
  assert.equal(posts.length, 2);
});

test("localhost can reach IPv6-only loopback without resubmitting a prompt", async (t) => {
  let posts = 0;
  let a;
  try {
    a = await endpoint(
      t,
      (url, res) => {
        if (url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "lab/model:8b" }] }));
        posts++;
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
      },
      "::1",
    );
  } catch (error) {
    if (["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code)) return t.skip("IPv6 disabled");
    throw error;
  }
  assert.equal(await probeLocal(a), "ready");
  assert.equal((await askLocal(a, { prompt: "hi" })).answer, "ok");
  assert.equal(posts, 1);
});

test("model checks distinguish response errors without disclosing a server message", async (t) => {
  let n = 0;
  const a = await endpoint(t, (_, res) => {
    if (n++ === 0) res.writeHead(401);
    res.end("private");
  });
  assert.equal(await probeLocal(a), "local-http-401");
  assert.equal(await probeLocal(a), "local-invalid");
});

test("each local ask starts with exactly its own prompt and returns only the answer and numeric usage", async (t) => {
  const sent = [];
  const a = await endpoint(t, (_, res, data) => {
    sent.push(data);
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Hello",
              reasoning_content: "private",
            },
          },
        ],
        usage: { prompt_tokens: 8, total_tokens: 12, more: "private" },
      }),
    );
  });
  for (const prompt of ["first", "second"]) {
    const result = await askLocal(a, { prompt });
    assert.deepEqual(result, {
      provider: "local",
      model: a.model,
      answer: "Hello",
      usage: { prompt_tokens: 8, total_tokens: 12 },
    });
    assert.deepEqual(sent.at(-1), {
      model: a.model,
      stream: false,
      messages: [{ role: "user", content: prompt }],
    });
  }
  await assert.rejects(() => askLocal(a, { prompt: "bad", model: "other" }), /does not match/);
  await assert.rejects(() => askLocal({ ...a, enabled: false }, { prompt: "disabled" }), /enabled/);
  assert.equal(sent.length, 2);
});

test("local transport never follows redirects, reflects response bodies or accepts partial chat answers", async (t) => {
  let count = 0;
  const a = await endpoint(t, (_, res) => {
    const step = count++;
    if (step === 0) {
      res.writeHead(302, { Location: "/elsewhere" });
      res.end("private body");
    } else if (step === 1) res.end("private body");
    else if (step === 2)
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "private" },
              finish_reason: "length",
            },
          ],
        }),
      );
    else if (step === 3) res.end("x".repeat(1024 * 1024 + 10));
    else res.end("{}");
  });
  await assert.rejects(() => askLocal(a, { prompt: "a" }), /^Error: Local model server HTTP 302$/);
  assert.equal(count, 1);
  await assert.rejects(() => askLocal(a, { prompt: "b" }), /Invalid JSON/);
  await assert.rejects(() => askLocal(a, { prompt: "c" }), /truncated/);
  await assert.rejects(() => listLocalModels(a.baseUrl), /too large/);
  await assert.rejects(() => askLocal(a, { prompt: "d" }), /Missing assistant/);
});

test("a truncated tool call exposes only validated counts, effort and the caller's explicit limit", async (t) => {
  const sent = [];
  const a = await endpoint(t, (_, res, body) => {
    sent.push(body);
    res.setHeader("x-local-llm-reasoning-effort", "high");
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "length",
            message: {
              role: "assistant",
              content: "private",
              reasoning_content: "private",
              tool_calls: [{ function: { name: "private", arguments: "partially written" } }],
            },
          },
        ],
        usage: {
          prompt_tokens: -1,
          total_tokens: "private",
          completion_tokens: 24576,
          extra: "private",
          completion_tokens_details: { reasoning_tokens: 21987, other: "private" },
        },
      }),
    );
  });
  const input = {
    messages: [{ role: "user", content: "private" }],
    tools: [{ type: "function" }],
    effort: "xhigh",
    maxTokens: 24576,
  };
  await assert.rejects(completeLocal(a, input), (e) => {
    assert.deepEqual(e.details, {
      provider: "local",
      code: "LOCAL_RESPONSE_TRUNCATED",
      finishReason: "length",
      retryable: false,
      model: a.model,
      requestedEffort: "xhigh",
      appliedEffort: "high",
      maxTokens: 24576,
      usage: { completion_tokens: 24576, completion_tokens_details: { reasoning_tokens: 21987 } },
    });
    assert.doesNotMatch(e.message, /private|partially/);
    return true;
  });
  for (const maxTokens of [-1, 0, 0.25, "65536", Infinity, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(completeLocal(a, { ...input, maxTokens }), /maxTokens/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].max_tokens, 24576);
  assert.equal(sent[0].reasoning_effort, "xhigh");
  assert.equal(sent[0].chat_template_kwargs, undefined);
});

test("malformed, cancelled and explicitly incomplete replies cannot become local answers", async (t) => {
  const choice = { message: { role: "assistant", content: "partial" } };
  const result = { choices: { 0: choice } };
  const a = await endpoint(t, (_, res) => res.end(JSON.stringify(result)));
  await assert.rejects(askLocal(a, { prompt: "test" }), /Missing assistant/);
  result.choices = [choice];
  for (const stop of ["error", "cancelled", "content_filter"]) {
    choice.finish_reason = stop;
    await assert.rejects(askLocal(a, { prompt: "test" }), (e) => e.details.code === "CHAT_INCOMPLETE");
  }
  choice.finish_reason = "tool_calls";
  choice.message.tool_calls = [{ type: "function", function: {} }];
  await assert.rejects(completeLocal(a, { messages: [], tools: [{}] }), /Invalid local tool request/);
});

test("local client tool calls are handed to the calling harness and never executed by the transport", async (t) => {
  const action = {
    id: "call_one",
    type: "function",
    function: { name: "test_tool", arguments: "{}" },
  };
  const tools = [
    {
      type: "function",
      function: {
        name: "test_tool",
        parameters: { type: "object", properties: {} },
      },
    },
  ];
  const a = await endpoint(t, (_, res, data) => {
    assert.deepEqual(data.tools, tools);
    assert.equal(data.tool_choice, "auto");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { role: "assistant", content: null, tool_calls: [action] },
            finish_reason: "tool_calls",
          },
        ],
      }),
    );
  });
  const reply = await completeLocal(a, {
    messages: [{ role: "user", content: "test" }],
    tools,
  });
  assert.deepEqual(reply.message.tool_calls, [action]);
  assert.equal(reply.finishReason, "tool_calls");
});
