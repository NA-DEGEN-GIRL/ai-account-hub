import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { analyze } from "../src/hub/analysis.js";
import { dispatch } from "../src/hub/dispatch.js";
import { lookupJob } from "../src/hub/jobs.js";
import { saveDefaults } from "../src/hub/model-defaults.js";
import { managePrivateKey } from "../src/hub/private-keys.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";

const provider = "codex";
const purpose = "analysis";
const model = "gpt-6.3-astra";
async function fixture(t, { cleanupFails = false } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "hub-api-routing-"));
  const h = new Hub(home);
  t.after(async () => {
    h.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const videoPath = path.join(h.exchange, "private-name.mp4");
  await writeFile(videoPath, "fake clip");
  for (const id of ["first", "second"])
    await managePrivateKey(h, "add", {
      id,
      provider,
      mode: "key",
      key: "mock-only-" + id,
      priority: 1,
    });
  const requests = [];
  let uploads = 0;
  const send = async (url, init) => {
    if (init.method === "DELETE")
      return Response.json({
        id: url.split("/").at(-1),
        deleted: !cleanupFails,
      });
    if (url.endsWith("/files"))
      return Response.json({
        id: "file-test-" + ++uploads,
        purpose: "user_data",
        object: "file",
      });
    assert.ok(url.endsWith("/responses"));
    const body = JSON.parse(init.body);
    requests.push({ body, auth: init.headers.Authorization });
    return responses(body);
  };
  let responses = success;
  function success(body) {
    const output = body.input[0].content
      .filter((p) => p.file_id)
      .flatMap(({ file_id }, i) => {
        const common = {
          call_id: "c-" + i,
          execution: "server",
          status: "completed",
        };
        return [
          { ...common, type: "video_read_call", file_id },
          {
            ...common,
            type: "video_read_call_output",
            output: { frames: [{ timestamp_seconds: 1 }] },
          },
        ];
      });
    output.push({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Verified." }],
    });
    return Response.json({
      output,
      status: "completed",
      usage: { total_tokens: 31 },
    });
  }
  const ask = (input, signal) =>
    dispatch(h, "video_understand", { videoPath, ...input }, { signal }, (args, extra) =>
      analyze({ ...args, signal: extra.signal }, () => assert.fail("CLI invoked"), send),
    );
  return {
    h,
    videoPath,
    ask,
    send,
    requests,
    success,
    respond: (fn) => (responses = fn),
    uploads: () => uploads,
  };
}

test("an audio request never uploads to a pinned key or to an explicit key route", async (t) => {
  const { h, ask, requests, uploads } = await fixture(t);
  h.setRoute({ provider, purpose, order: ["first", "second"] });
  const input = { audio: true, idempotencyKey: "sound-check-only" };
  for (const pin of [{ account: "first" }, {}])
    await assert.rejects(ask({ ...input, ...pin }), /VIDEO_API_AUDIO_REQUIRES_CODEX_LOGIN/);
  assert.equal(uploads(), 0);
  assert.equal(requests.length, 0);
  assert.throws(() => lookupJob(h, "analysis", input), /No analysis job/);
  assert.equal((await ask({ ...input, audio: false })).status, "completed");
  assert.equal(uploads(), 1);
});

test("video billing requires a pin or an explicit route, including on a key-only host", async (t) => {
  const { h, ask, uploads } = await fixture(t);
  assert.equal(h.defaultBilling(provider).analysis, null);
  await assert.rejects(ask({}), /explicit route/);
  h.add({ id: "login", provider, priority: 99 });
  assert.equal(h.defaultBilling(provider).analysis, "login");
  assert.equal(h.defaultBilling(provider).chat, "api");
  assert.deepEqual(
    h.candidates(provider, purpose).map((a) => a.id),
    ["login"],
  );
  h.update("login", { enabled: false });
  await assert.rejects(ask({}), /explicit route/);
  h.setRoute({ provider, purpose, order: ["first"] });
  h.update("first", { enabled: false });
  await assert.rejects(ask({}), /No enabled/);
  await assert.rejects(ask({ account: "first" }), /No enabled/);
  assert.equal(uploads(), 0);
  assert.equal((await ask({ account: "second" })).accountId, "second");
});

test("MCP routes a pinned API call, returns evidence, and replays without any CLI or live account", async (t) => {
  const { h, videoPath, send, requests, uploads } = await fixture(t);
  h.setNames("first", { callId: "by-name" });
  saveDefaults(h, {
    provider,
    defaults: { analysis: { model, effort: "xhigh" } },
    expectedRevision: 0,
  });
  const server = createServer(h);
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "video-test", version: "1" });
  await server.connect(right);
  await client.connect(left);
  const oldPath = process.env.PATH;
  process.env.PATH = "";
  t.mock.method(globalThis, "fetch", send);
  t.after(async () => {
    process.env.PATH = oldPath;
    await client.close();
    await server.close();
  });
  const call = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const args = {
    account: "by-name",
    videoPath,
    idempotencyKey: "api-keyed",
    mode: "query",
    question: "Color?",
  };
  const first = await call("video_understand", args);
  assert.equal(first.source, "openai.responses.video_read");
  assert.equal(first.accountId, "by-name");
  assert.equal(first.effort, "xhigh");
  assert.equal(first.clips[0].frames, 1);
  assert.equal(first.usage.total_tokens, 31);
  assert.equal(requests[0].auth, "Bearer mock-only-first");
  assert.equal(requests[0].body.reasoning.effort, "xhigh");
  assert.equal(requests[0].body.model, model);
  h.update("first", { enabled: false });
  saveDefaults(h, {
    provider,
    defaults: { analysis: { effort: "high" } },
    expectedRevision: 1,
  });
  const replay = await call("video_understand", args);
  assert.equal(replay.reused, true);
  assert.equal(replay.nonce, first.nonce);
  const saved = await call("analysis_status", { nonce: first.nonce });
  assert.deepEqual(saved, first);
  assert.doesNotMatch(JSON.stringify(saved), /private-name|mock-only|file-test-/);
  assert.equal(uploads(), 1);
});

test("a clear API rejection can fall back but uncertain submissions are never repeated automatically", async (t) => {
  const { h, ask, requests, respond, success } = await fixture(t);
  h.setRoute({ provider, purpose, order: ["first", "second"] });
  respond((body) => (requests.length === 1 ? Response.json({}, { status: 429 }) : success(body)));
  const accepted = await ask({ idempotencyKey: "fallback" });
  assert.equal(accepted.status, "completed");
  assert.equal(accepted.accountId, "second");
  assert.deepEqual(
    requests.map((r) => r.auth),
    ["Bearer mock-only-first", "Bearer mock-only-second"],
  );
  assert.equal(h.cooling("first"), true);
  h.cool("first", 0);
  const idempotencyKey = "unknown";
  respond(() => {
    throw new Error("private failure");
  });
  const unknown = await ask({ idempotencyKey });
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.retryable, false);
  assert.doesNotMatch(JSON.stringify(unknown), /private failure/);
  assert.equal(lookupJob(h, purpose, { idempotencyKey }).nonce, unknown.nonce);
  assert.equal((await ask({ idempotencyKey })).reused, true);
  assert.equal(requests.length, 3);
  respond(success);
  const retried = await ask({ idempotencyKey, retryFailed: true });
  assert.equal(retried.status, "completed");
  assert.notEqual(retried.nonce, unknown.nonce);
  assert.equal(requests.length, 4);
});

test("unsupported CLI-only efforts reject before upload, explicit API overrides and comparison work", async (t) => {
  const { h, ask, uploads } = await fixture(t);
  const comparePath = path.join(h.exchange, "second.webm");
  await writeFile(comparePath, "fake webm");
  saveDefaults(h, {
    provider,
    defaults: { analysis: { effort: "ultra" } },
    expectedRevision: 0,
  });
  h.setRoute({ provider, purpose, order: ["first"] });
  await assert.rejects(ask({}), /VIDEO_API_EFFORT_UNSUPPORTED/);
  assert.equal(uploads(), 0);
  const report = await ask({ effort: "high", mode: "compare", comparePath });
  assert.equal(report.mode, "compare");
  assert.equal(report.clips.length, 2);
  assert.equal(report.effort, "high");
  assert.equal(uploads(), 2);
});

test("a file mutation after upload preserves the paid answer and cleanup warning without fallback", async (t) => {
  const { h, ask, videoPath, respond, success, requests } = await fixture(t, {
    cleanupFails: true,
  });
  h.setRoute({ provider, purpose, order: ["first", "second"] });
  respond(async (body) => {
    await writeFile(videoPath, "modified after submission");
    return success(body);
  });
  const report = await ask({ idempotencyKey: "changed" });
  assert.equal(report.status, "completed");
  assert.equal(report.answer, "Verified.");
  assert.match(report.warning, /changed after upload/);
  assert.equal(lookupJob(h, purpose, { idempotencyKey: "changed" }).answer, report.answer);
  assert.match(report.warning, /deletion/);
  assert.equal(lookupJob(h, purpose, { nonce: report.nonce }).warning, report.warning);
  assert.equal(requests.length, 1);
});

test("a disconnected API analysis drains to its journal and concurrent replays do not submit", async (t) => {
  const { h, ask, uploads, respond, success } = await fixture(t);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  respond(async (body) => {
    started.resolve();
    await resume.promise;
    return success(body);
  });
  const abort = new AbortController();
  const args = {
    account: "first",
    idempotencyKey: "disconnect",
    mode: "interval",
    startSeconds: 0,
    endSeconds: 2,
  };
  const work = ask(args, abort.signal);
  await Promise.race([started.promise, work.then(() => assert.fail("No API submission"))]);
  abort.abort();
  try {
    assert.equal(h.activeRequests.size, 1);
    assert.equal((await ask(args)).status, "running");
    await assert.rejects(ask({ ...args, account: "second" }), /different account/);
  } finally {
    resume.resolve();
  }
  const done = await work;
  assert.equal(done.status, "completed");
  assert.equal(lookupJob(h, purpose, { nonce: done.nonce }).answer, "Verified.");
  assert.equal(h.activeRequests.size, 0);
  assert.equal(uploads(), 1);
});
