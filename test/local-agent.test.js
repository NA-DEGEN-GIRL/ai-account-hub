import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { findExecutable } from "../src/process.js";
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
  assert.deepEqual(
    first.toolCalls.map((x) => [x.tool, x.status]),
    [
      ["workspace_write", "completed"],
      ["workspace_read", "completed"],
    ],
  );
  assert.equal(first.usage.total_tokens, 24);
  assert.equal(first.modelRounds, 2);
  assert.equal(await fs.readFile(path.join(cwd, "output.txt"), "utf8"), "roundtrip");
  assert.equal(posts[1].messages.at(-3).reasoning_content, "private reasoning");
  assert.match(posts[1].messages.at(-1).content, /roundtrip/);
  const follow = { ...args, sessionId: first.sessionId };
  await assert.rejects(call("llm_chat", { ...base, sessionId: first.sessionId }), /CHAT_MISMATCH/);
  await assert.rejects(call("llm_chat", { ...follow, hubMedia: true }), /CHAT_MISMATCH/);
  await assert.rejects(
    call("llm_chat", { ...follow, cwd: await fs.mkdtemp(path.join(hub.exchange, "other")) }),
    /CHAT_MISMATCH/,
  );
  const second = await call("llm_chat", { ...follow, keepAlive: false });
  assert.equal(second.closed, true);
  assert.equal(second.toolCalls[0].tool, "workspace_skill");
  assert.doesNotMatch(JSON.stringify(posts[2].messages), /roundtrip|private reasoning|tool_call_id/);
  for (const req of posts) {
    assert.equal(req.max_tokens, undefined);
    assert.deepEqual(req.tools.map((t) => t.function.name).sort(), [
      "hub_accounts",
      "workspace_read",
      "workspace_run",
      "workspace_skill",
      "workspace_write",
    ]);
  }
});

test("workspace media is opt-in on headless too, with no route to another agent", async (t) => {
  const { run, posts } = await setup(
    t,
    tools(tool("hub_accounts", {})),
    done,
    tools(tool("llm_chat", { provider: "local" })),
  );
  const result = await run({ hubMedia: true });
  assert.equal(result.ok, true);
  assert.equal(result.toolCalls[0].tool, "hub_accounts");
  const names = posts[0].tools.map((t) => t.function.name);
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
    tools(write(), { ...tool("workspace_read", {}), function: { name: "workspace_read", arguments: "{" } }),
    message(null, [write()], "length"),
    message("ok", [write()], "stop"),
  );
  for (const code of [
    "PERMISSION_DENIED",
    "LOCAL_TOOL_INVALID",
    "LOCAL_TOOL_INVALID",
    "LOCAL_RESPONSE_TRUNCATED",
    "CHAT_INCOMPLETE",
  ]) {
    const result = await run();
    assert.equal(result.code, code, JSON.stringify(result));
    assert.equal(result.retryable, false);
    assert.deepEqual(result.details.toolCalls, []);
  }
  assert.equal(posts.length, 5);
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
  assert.equal((await run()).code, "LOCAL_TOOL_INVALID");
  assert.deepEqual(await fs.readdir(cwd), ["ok.txt"]);
});

const ffmpeg = findExecutable("ffmpeg");
test(
  "MP4 and WebM samples use actual source times, at most four images, no audio and no replay",
  { skip: !ffmpeg || !findExecutable("ffprobe") },
  async (t) => {
    const { call, hub, posts, cwd } = await setup(t);
    for (const [ext, codec, count] of [
      ["mp4", "mpeg4", 5],
      ["webm", "libvpx", 16],
    ]) {
      const videoPath = path.join(hub.exchange, "테스트 clip." + ext);
      execFileSync(ffmpeg, [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=96x64:r=20:d=3",
        "-c:v",
        codec,
        "-threads",
        "1",
        videoPath,
      ]);
      const args = { ...base, videoPath, startSeconds: 1, endSeconds: 2.8, frameCount: count };
      const r = await call("llm_chat", args);
      const v = r.videoInput;
      assert.equal(v.audioIncluded, false);
      assert.equal(v.sampleSeconds.length, count);
      assert.ok(v.sampleSeconds.every((x, i, a) => x >= 1 && x < 2.8 && (!i || x >= a[i - 1])));
      assert.equal(r.imageCount, Math.ceil(count / (v.rows * v.columns)));
      assert.ok(r.imageCount <= 4);
      const msg = posts.at(-1).messages[0];
      assert.match(msg.content[0].text, /NO audio/);
      assert.ok(msg.content.slice(1).every((p) => p.image_url.url.startsWith("data:image/jpeg;base64,")));
      assert.equal(msg.content.length, r.imageCount + 1);
      await call("llm_chat", { ...base, sessionId: r.sessionId, keepAlive: false });
      assert.doesNotMatch(JSON.stringify(posts.at(-1).messages), /base64|clip\.(mp4|webm)/);
      await assert.rejects(call("llm_headless_ask", { ...args, endSeconds: 5 }), /valid interval/);
    }
    const videoPath = path.join(hub.exchange, "테스트 clip.mp4");
    const local = { ...base, cwd, permissions: "workspace", frameCount: 2, videoPath };
    await call("llm_headless_ask", local);
    const prompt = () => posts.at(-1).messages.at(-1).content[0].text;
    assert.ok(!prompt().includes("clip.mp4"));
    await call("llm_headless_ask", { ...local, hubMedia: true });
    assert.ok(prompt().includes(JSON.stringify(videoPath)));
    const fake = path.join(hub.exchange, "fake.mp4");
    await fs.writeFile(fake, "#EXTM3U\nfile:///ignored");
    await assert.rejects(call("llm_chat", { ...base, videoPath: fake }), /MP4 or WebM/);
    assert.equal(posts.length, 6);
  },
);
