import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { Hub, supports } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import { saveDefaults, readSettings } from "../src/hub/model-defaults.js";
import { scopedInput } from "../src/hub/paths.js";
import { audioReplay, understandAudio } from "../src/hub/audio.js";
import { agyEvidence } from "../src/hub/audio-agy.js";
import { audioInputs, stageAudio } from "../src/hub/audio-files.js";
import { lookupJob, digest, fingerprint } from "../src/hub/jobs.js";
import { wavHeader, layout } from "../src/hub/sound-join.js";
import { findExecutable } from "../src/process.js";
import { NotSubmitted } from "../src/hub/accounts.js";

function wave(seconds, amplitude = 0, channels = 1, rate = 24000) {
  const data = Buffer.alloc(seconds * rate * channels * 2);
  if (amplitude) for (let i = 0; i < data.length; i += 2) data.writeInt16LE(amplitude, i);
  return Buffer.concat([wavHeader(rate, channels, data.length), data]);
}
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "listen-"));
  const hub = new Hub(path.join(dir, "hub"));
  t.after(async () => {
    hub.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  // Low-level readers and hooks receive native paths. The MCP input
  // adapter below also exercises the Hub's configured storage spelling.
  const exchange = await fs.realpath(hub.exchange);
  const first = path.join(exchange, "기대하는 감정.wav");
  const second = path.join(exchange, "quiet.wav");
  await fs.writeFile(first, wave(6, 2000, 2, 48000));
  await fs.writeFile(second, wave(1));
  const account = hub.add({ provider: "codex", id: "listener" });
  const execute = (args, run, a = account) => withAccount(hub, a, () => understandAudio(args, run));
  return { dir: await fs.realpath(dir), hub, first, second, account, execute };
}
const report = (ids, access = "audio") =>
  JSON.stringify({
    clips: ids.map((id) => ({ id, access, observations: id + " observation" })),
    answer: "Comparison",
  });

function codexWorker(ids, { mutate, after, output = report(ids) } = {}) {
  return async (command, args, { input, onStdoutLine }) => {
    assert.equal(command, "codex");
    for (const arg of [
      "--ignore-user-config",
      "features.multi_agent=false",
      "shell_tool",
      "read-only",
      "image_generation",
    ])
      assert.ok(args.includes(arg));
    assert.doesNotMatch(input, /기대하는 감정|quiet\.wav/i);
    const entry = args.find((a) => a.startsWith("mcp_servers.hub_listener.args="));
    const [, dir] = JSON.parse(entry.slice(entry.indexOf("=") + 1));
    const parts = JSON.parse(await fs.readFile(path.join(dir, "parts.json"), "utf8"));
    for (const [i, { part, mimeType }] of parts.entries()) {
      const bytes = await fs.readFile(path.join(dir, part + (mimeType === "audio/wav" ? ".wav" : ".mp3")));
      const item = {
        type: "mcp_tool_call",
        server: "hub_listener",
        tool: "listen",
        status: "completed",
        arguments: { part },
        result: {
          content: [
            { type: "text", text: part },
            { type: "audio", data: bytes.toString("base64"), mimeType },
          ],
        },
      };
      mutate?.(item, i);
      onStdoutLine(JSON.stringify({ type: "item.completed", item }));
    }
    await after?.(onStdoutLine);
    await fs.writeFile(args[args.indexOf("--output-last-message") + 1], output);
    return { code: 0 };
  };
}

test("ordered blind listening preserves exact windows, silence, gain, evidence and replay identity", async (t) => {
  const { hub, first, second, execute } = await setup(t);
  const input = {
    audioFiles: [{ path: first, startSeconds: 1, endSeconds: 5 }, second],
    idempotencyKey: "test",
    question: "Compare",
    normalize: true,
    modelDefaults: { effort: "high" },
  };
  const result = await execute(scopedInput(hub, input, true), codexWorker(["A2", "A1"]));
  assert.equal(result.status, "completed");
  assert.equal(result.effort, "high");
  assert.deepEqual(
    result.clips.map((c) => c.file),
    [path.basename(first), path.basename(second)],
  );
  assert.equal(result.clips[0].observations, "A1 observation");
  assert.deepEqual(result.clips[0].delivered, [
    [1, 3],
    [3, 5],
  ]);
  assert.equal(result.clips[0].peakDbfs, -24.29);
  assert.ok(result.clips[0].gainDb > 23);
  assert.equal(result.clips[1].gainDb, 0);
  assert.equal(result.clips[1].peakDbfs, null);
  assert.equal(result.clips[1].audioObserved, true);
  assert.equal(result.clips[1].nearSilent, true);
  assert.deepEqual(lookupJob(hub, "analysis", { nonce: result.nonce }), result);
  assert.equal((await audioReplay(hub, { ...input, modelDefaults: { effort: "low" } })).reused, true);
  assert.equal((await audioReplay(hub, { ...input, timeline: "auto" })).nonce, result.nonce);
  for (const change of [
    { provider: "gemini" },
    { normalize: false },
    { transport: "pcm" },
    { timeline: "off" },
    { timeline: "detailed" },
    { audioFiles: [second, first] },
  ])
    await assert.rejects(audioReplay(hub, { ...input, ...change }), /different inputs/);
  assert.deepEqual(await fs.readdir(path.join(hub.state, "native")), []);
  assert.ok(!JSON.stringify(result).includes("base64"));
  assert.ok((await fs.readFile(first)).equals(wave(6, 2000, 2, 48000)));
  await fs.writeFile(first, wave(6, 2001, 2, 48000));
  await assert.rejects(audioReplay(hub, input), /different inputs/);
});

test("a brief stays in the requested listen, never in a later blind test or a mismatched replay", async (t) => {
  const { first, second, execute } = await setup(t);
  const question =
    'A1은 "억누른 분노"를 의도했어.\nA2는 문이 닫히는 효과음이야. 어때?';
  const args = {
    audioFiles: [first, second],
    question,
    idempotencyKey: "brief",
  };
  const prompts = [];
  const worker = codexWorker(["A1", "A2"]);
  const listen = (...params) => {
    prompts.push(params[2].input);
    return worker(...params);
  };
  const result = await execute(args, listen);
  assert.equal(result.status, "completed");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /hypothesis to test/);
  assert.match(prompts[0], /fit judgments only in answer/);
  const data = JSON.parse(prompts[0].split("\n").at(-1));
  assert.equal(data.question, question);
  assert.deepEqual(
    [...new Set(data.parts.map((part) => part.id))],
    ["A1", "A2"],
  );
  assert.doesNotMatch(JSON.stringify(data.parts), /억누른 분노|문이 닫히는/);
  assert.equal((await execute(args, assert.fail)).nonce, result.nonce);
  const blind = { ...args, question: "어떤 소리로 들려?" };
  await assert.rejects(execute(blind, assert.fail), /different inputs/);
  const fresh = await execute({ ...blind, idempotencyKey: "blind" }, listen);
  assert.equal(fresh.status, "completed");
  assert.notEqual(fresh.nonce, result.nonce);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /억누른 분노|문이 닫히는/);
  const open = { audioFiles: args.audioFiles, idempotencyKey: "open" };
  assert.equal((await execute(open, listen)).status, "completed");
  assert.equal(prompts.length, 3);
  assert.doesNotMatch(prompts[2], /억누른 분노|문이 닫히는|어떤 소리로 들려/);
  assert.equal((await execute(open, assert.fail)).reused, true);
});

test("Gemini receives numbered copies and only the brief selected for each request", async (t) => {
  const { hub, first, execute } = await setup(t);
  const agy = hub.add({ provider: "antigravity", id: "other" });
  const prompts = [];
  const capture = async (command, args, { input }) => {
    prompts.push(JSON.parse(input).message.content);
    return { code: 1 };
  };
  for (const [key, question] of [
    ["brief", "A1은 북소리야. 어울려?"],
    ["blind", "어떻게 들려?"],
  ]) {
    const args = {
      audioFiles: [first],
      provider: "gemini",
      question,
      idempotencyKey: key,
    };
    const failed = await execute(args, capture, agy);
    assert.equal(failed.status, "failed");
    const prompt = prompts.at(-1);
    assert.doesNotMatch(prompt, /기대하는 감정/);
    assert.match(prompt, /fit judgments only in answer/);
    assert.equal(JSON.parse(prompt.split("\n").at(-1)).question, question);
  }
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /북소리/);
});

test("a 0.22 receipt replays without timing fields or a new listening request", async (t) => {
  const { hub, first, execute } = await setup(t);
  const args = { audioFiles: [first], idempotencyKey: "legacy" };
  const original = await execute(args, codexWorker(["A1"]));
  const legacyHash = fingerprint({
    tool: "audio_understand",
    provider: "codex",
    base: original.model,
    files: [[{ path: first }, digest(await fs.readFile(first))]],
    normalize: false,
    transport: "auto",
  });
  const legacy = { mode: "audio", answer: original.answer, clips: original.clips };
  hub.db
    .prepare("UPDATE job SET fingerprint=?, result=? WHERE nonce=?")
    .run(legacyHash, JSON.stringify(legacy), original.nonce);
  for (const input of [args, { ...args, timeline: "auto" }]) {
    const replay = await execute(input, assert.fail);
    assert.equal(replay.nonce, original.nonce);
    assert.equal(replay.timeline, undefined);
    assert.equal(replay.clips[0].segments, undefined);
    assert.equal(replay.answer, original.answer);
    assert.equal(replay.reused, true);
  }
});

const segment = (startSeconds, endSeconds, description = "event") => ({
  startSeconds,
  endSeconds,
  description,
});
function timedReport(segments, access = "audio") {
  const result = JSON.parse(report(["A1"], access));
  result.clips[0].segments = segments;
  return JSON.stringify(result);
}

test("timed estimates follow the source clock across parts and never displace the overall assessment", async (t) => {
  const { hub, first, second, execute } = await setup(t);
  const args = {
    audioFiles: [{ path: first, startSeconds: 1.23, endSeconds: 5.08 }, second],
    idempotencyKey: "timed",
  };
  const data = JSON.parse(report(["A2", "A1"]));
  data.clips[0].segments = [];
  data.clips[1].segments = [
    segment(0, 2, "wrong clock"),
    { ...segment(4, 5.1, " tail "), source: "measurement", extra: true },
    segment(1.2, 3.8, "bed"),
    segment(2, 3.4, "hit"),
    segment(2, 3.4, "hit"),
    segment(2, 3.4, "other layer"),
  ];
  let calls = 0;
  const worker = codexWorker([], { output: JSON.stringify(data) });
  const result = await execute(args, (...params) => {
    calls++;
    return worker(...params);
  });
  assert.equal(result.status, "completed");
  assert.equal(result.timeline, "auto");
  assert.equal(result.answer, "Comparison");
  const [a, b] = result.clips;
  assert.equal(a.delivered.length, 2);
  assert.equal(a.observations, "A1 observation");
  assert.deepEqual(
    a.segments,
    [
      segment(1.23, 3.8, "bed"),
      segment(2, 3.4, "hit"),
      segment(2, 3.4, "other layer"),
      segment(4, 5.08, "tail"),
    ].map((entry) => ({ ...entry, source: "model_estimate" })),
  );
  assert.ok(result.warnings.some((w) => w.includes("A1") && w.includes("segments")));
  assert.equal(b.peakDbfs, null);
  assert.deepEqual(b.segments, []);
  assert.ok(!result.warnings.some((w) => w.includes("A2")));
  assert.deepEqual(lookupJob(hub, "analysis", { idempotencyKey: "timed" }).clips, result.clips);
  assert.deepEqual((await execute({ ...args, timeline: "auto" }, assert.fail)).clips, result.clips);
  assert.equal(calls, 1);
});

test("rounded endpoints tolerate decimal ties and millisecond precision only at the selection boundary", async (t) => {
  const { first, execute } = await setup(t);
  for (const [endSeconds, rounded] of [
    [2.296875, 2.297],
    [1.45, 1.5],
    [1.005, 1.01],
  ]) {
    const result = await execute(
      { audioFiles: [{ path: first, endSeconds }] },
      codexWorker([], { output: timedReport([segment(0, rounded, "tail")]) }),
    );
    assert.deepEqual(result.clips[0].segments, [
      { ...segment(0, endSeconds, "tail"), source: "model_estimate" },
    ]);
  }
});

test("missing or malformed timing data cannot break an otherwise verified report", async (t) => {
  const { first, second, execute } = await setup(t);
  const invalid = [
    null,
    "event",
    segment("1", 2),
    segment(1, 2, " "),
    segment(1, 2, "x".repeat(401)),
    segment(-1, 1),
    segment(0, 1),
    segment(0, 2),
    segment(1, 5.01),
    { startSeconds: 1, endSeconds: 2, summary: "missing description" },
    segment(2, 2),
    segment(3, 2),
    segment(5, 6),
    segment(2, 6),
  ];
  for (const segments of [undefined, null, {}, invalid]) {
    const result = await execute(
      { audioFiles: [{ path: first, startSeconds: 1, endSeconds: 5 }] },
      codexWorker([], { output: timedReport(segments) }),
    );
    assert.equal(result.status, "completed");
    assert.equal(result.answer, "Comparison");
    assert.equal(result.clips[0].observations, "A1 observation");
    assert.equal(result.clips[0].segments, undefined);
    assert.ok(result.warnings.some((w) => w.includes("A1") && w.includes("segments")));
  }
  const silence = await execute(
    { audioFiles: [second] },
    codexWorker([], { output: timedReport([segment(0, 1)]) }),
  );
  assert.equal(silence.clips[0].segments, undefined);
  assert.equal(silence.clips[0].audioObserved, true);
});

test("timeline detail is bounded, off ignores unsolicited estimates and no mode changes effort or reads", async (t) => {
  const { first, execute } = await setup(t);
  const output = timedReport(Array.from({ length: 15 }, (_, i) => segment(i / 4, (i + 1) / 4)));
  for (const [timeline, count] of [
    ["auto", 4],
    ["detailed", 12],
    ["off", undefined],
  ]) {
    const result = await execute({ audioFiles: [first], timeline }, codexWorker([], { output }));
    assert.equal(result.timeline, timeline);
    assert.equal(result.effort, "medium");
    assert.equal(result.clips[0].segments?.length, count);
    assert.equal(
      result.warnings.some((w) => w.includes("A1")),
      timeline !== "off",
    );
    assert.deepEqual(result.clips[0].delivered, [
      [0, 3],
      [3, 6],
    ]);
  }
  await assert.rejects(execute({ audioFiles: [first], timeline: "everything" }, assert.fail), /timeline/);
});

test("missing audio or a transcript cannot support even plausible model timestamps", async (t) => {
  const { first, execute } = await setup(t);
  for (const access of ["audio", "transcript", "unavailable"]) {
    const result = await execute(
      { audioFiles: [first], timeline: "detailed" },
      codexWorker([], {
        output: timedReport([segment(0, 1)], access),
        mutate: (item, i) => {
          if (access === "audio" && i === 1) item.status = "failed";
        },
      }),
    );
    assert.equal(result.status, "failed");
    assert.equal(result.clips[0].audioObserved, false);
    assert.equal(result.clips[0].segments, undefined);
    assert.equal(result.answer, undefined);
  }
});

test("an unrelated completed action invalidates a Codex listening report even when every part arrived", async (t) => {
  const { second, execute } = await setup(t);
  for (const item of [
    { type: "mcp_tool_call", server: "other", tool: "listen" },
    { type: "mcp_tool_call", server: "hub_listener", tool: "other" },
    { type: "command_execution" },
  ]) {
    const result = await execute({ audioFiles: [second] }, codexWorker(["A1"], {
      after: (send) => send(JSON.stringify({ type: "item.completed", item: { ...item, status: "completed" } })),
    }));
    assert.equal(result.status, "failed");
    assert.match(result.error, /Unexpected tool/);
    assert.equal(result.answer, undefined);
    assert.equal(result.clips[0].audioObserved, false);
    assert.deepEqual(result.clips[0].missing, []);
  }
});

test("text truncation, wrong bytes or part, missing pages and transcript-only reports never certify a comparison", async (t) => {
  const { first, second, execute } = await setup(t);
  const ids = ["A1", "A2"];
  for (const mutate of [
    (e) => {
      e.result.content = [{ type: "text", text: "truncated" }];
    },
    (e) => {
      e.result.content[1].data = "YQ==";
    },
    (e) => {
      e.arguments.part = "A1-1";
    },
    (e) => {
      e.status = "failed";
    },
    (e) => {
      e.result.isError = true;
    },
    (e) => {
      e.result.content[1].mimeType = "audio/mpeg";
    },
  ]) {
    const b = await execute(
      { audioFiles: [first, second] },
      codexWorker(ids, { mutate: (e, i) => i === 1 && mutate(e) }),
    );
    assert.equal(b.status, "failed");
    assert.deepEqual(b.clips[0].missing, [[3, 6]]);
    assert.equal(b.clips[0].audioObserved, false);
    assert.equal(b.clips[1].audioObserved, true);
    assert.equal(b.answer, undefined);
  }
  for (const output of ["unavailable", report(ids, "transcript"), report(["A1", "A1"]), report(["A1"])]) {
    const result = await execute({ audioFiles: [first, second] }, codexWorker(ids, { output }));
    assert.equal(result.status, "failed");
    assert.equal(result.answer, undefined);
    assert.ok(result.clips.every((c) => !c.audioObserved));
  }
});

test("expand a configured storage alias for audio but never a redirected child", async (t) => {
  const { hub, first, dir } = await setup(t);
  const home = path.join(dir, "STORAG~1");
  const alias = { home, canonicalHome: hub.canonicalHome, exchange: path.join(home, "exchange") };
  const [source] = await audioInputs([path.join(alias.exchange, path.basename(first))], undefined, alias);
  assert.equal(source.spec.path, first);
  const link = path.join(hub.exchange, "redirect");
  await fs.symlink(hub.exchange, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    audioInputs([path.join(alias.exchange, "redirect", path.basename(first))], undefined, alias),
    /without links/,
  );
});

test("source change, path boundaries, malformed ranges, decode failure and key login fail safely", async (t) => {
  const { hub, first, second, dir, execute } = await setup(t);
  const input = { audioFiles: [second], idempotencyKey: "changed" };
  const key = hub.add({ provider: "codex", id: "key", mode: "key", keyRef: "HUB_KEY_UNUSED" });
  await withAccount(hub, key, () => assert.rejects(understandAudio(input, assert.fail), NotSubmitted), {
    localOnly: true,
  });
  assert.throws(() => scopedInput(hub, { audioFiles: ["relative.wav"] }, true), /absolute audio/);
  const outside = path.join(dir, "outside.wav");
  await fs.writeFile(outside, wave(1));
  assert.throws(() => scopedInput(hub, { audioFiles: [first, { path: outside }] }, true), /exchange/);
  const link = path.join(hub.exchange, "linked.wav");
  await fs.link(outside, link);
  await assert.rejects(audioInputs([link]), /without links/);
  await assert.rejects(
    execute({ audioFiles: [{ path: first, startSeconds: 2, endSeconds: 1 }] }, assert.fail),
    /later/,
  );
  assert.equal(
    (await execute({ audioFiles: [{ path: first, endSeconds: 10 }] }, assert.fail)).status,
    "failed",
  );
  const touched = await execute(
    { audioFiles: [second] },
    codexWorker(["A1"], { after: () => fs.utimes(second, 1, 1) }),
  );
  assert.equal(touched.status, "completed");
  const b = await execute(input, codexWorker(["A1"], { after: () => fs.writeFile(second, wave(1, 1)) }));
  assert.equal(b.status, "failed");
  assert.match(b.error, /changed/);
  assert.deepEqual(await fs.readdir(path.join(hub.state, "native")), []);
  await fs.writeFile(second, Buffer.from("#EXTM3U\nhttps://example.invalid/test.wav"));
  assert.equal((await execute({ audioFiles: [second] }, assert.fail)).status, "failed");
});

test("Codex and Gemini have independent login-only routes and bounded model defaults", async (t) => {
  const { hub, account } = await setup(t);
  const agy = hub.add({ provider: "antigravity", id: "other" });
  for (const a of [account, agy]) {
    assert.equal(supports(a, "audio"), true);
    assert.equal(supports({ ...a, mode: "key" }, "audio"), false);
    assert.deepEqual(
      hub.candidates(a.provider, "audio").map((i) => i.id),
      [a.id],
    );
    const row = readSettings(hub, a.provider).features.find((f) => f.purpose === "audio");
    assert.equal(row.inherited.effort, "medium");
    assert.ok(row.efforts.includes("high"));
    assert.ok(!row.efforts.includes("minimal"));
    const save = (audio) =>
      saveDefaults(hub, { provider: a.provider, defaults: { audio }, expectedRevision: 0 });
    assert.throws(() => save({ model: "unverified" }));
    assert.throws(() => save({ effort: "minimal" }));
    assert.equal(save({ effort: "high" }).defaults.audio.effort, "high");
  }
});

test("private reader exposes only immutable assigned audio, including when a path is supplied as an ID", async (t) => {
  const { second, dir } = await setup(t);
  const buffer = await fs.readFile(second);
  await fs.writeFile(path.join(dir, "A1-1.wav"), buffer);
  await fs.writeFile(
    path.join(dir, "parts.json"),
    JSON.stringify([{ part: "A1-1", hash: digest(buffer), mimeType: "audio/wav" }]),
  );
  const client = new Client({ name: "test", version: "1" });
  const entry = fileURLToPath(new URL("../src/hub/audio-reader.js", import.meta.url));
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry, dir], stderr: "pipe" }),
  );
  try {
    assert.deepEqual(
      (await client.listTools()).tools.map((x) => x.name),
      ["listen"],
    );
    await fs.writeFile(path.join(dir, "A1-1.wav"), "changed");
    const call = (args) => client.callTool({ name: "listen", arguments: args });
    assert.equal((await call({ part: second })).isError, true);
    assert.equal((await call({ part: "A1-1", path: second })).isError, true);
    const clip = (await call({ part: "A1-1" })).content[1];
    assert.equal(clip.type, "audio");
    assert.equal(clip.data, buffer.toString("base64"));
  } finally {
    await client.close();
  }
});

test("Gemini requires a matching completed step and binary media from the same conversation", async (t) => {
  const { dir, second } = await setup(t);
  const id = randomUUID();
  const base = path.join(dir, "brain", id),
    logs = path.join(base, ".system_generated", "logs");
  const media = path.join(base, ".tempmediaStorage");
  await fs.mkdir(logs, { recursive: true });
  await fs.mkdir(media);
  const uri = path.join(media, "media_123.wav");
  const rows = [
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(second) } }],
    },
    { type: "GENERIC", status: "DONE", media: [{ mime_type: "audio/wav", uri }] },
  ];
  await fs.writeFile(path.join(logs, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
  const parts = [
    { file: second, mimeType: "audio/wav", part: "A1-1", hash: digest(await fs.readFile(second)) },
  ];
  const check = async (done = ["A1-1"]) => {
    const receipts = new Set();
    await agyEvidence({ ANTIGRAVITY_APP_DATA_DIR: dir }, id, 0, parts, new Set(done), receipts);
    return [...receipts];
  };
  await fs.copyFile(second, uri);
  assert.deepEqual(await check(), ["A1-1"]);
  assert.deepEqual(await check([]), []);
  await fs.writeFile(uri, wave(1, 2000));
  assert.deepEqual(await check(), []);
});

test("a disconnect keeps confirmed parts, withholds an incomplete verdict and supports explicit recovery", async (t) => {
  const { hub, first, execute } = await setup(t);
  const controller = new AbortController();
  const args = { audioFiles: [first], idempotencyKey: "interrupted" };
  const interrupted = await execute(
    { ...args, signal: controller.signal },
    codexWorker(["A1"], {
      mutate: (e, i) => {
        if (i === 1) e.result.content = [];
      },
      after: () => controller.abort(),
    }),
  );
  assert.equal(interrupted.status, "failed");
  assert.deepEqual(interrupted.clips[0].delivered, [[0, 3]]);
  assert.deepEqual(interrupted.clips[0].missing, [[3, 6]]);
  assert.equal(interrupted.answer, undefined);
  assert.equal((await audioReplay(hub, args)).nonce, interrupted.nonce);
  const retried = await execute({ ...args, retryFailed: true }, codexWorker(["A1"]));
  assert.equal(retried.status, "completed");
  assert.notEqual(retried.nonce, interrupted.nonce);
  assert.equal((await execute({ ...args, retryFailed: true }, assert.fail)).nonce, retried.nonce);
});

test("the Gemini pre-tool hook allows only assigned audio paths and refuses malformed inputs", async (t) => {
  const { dir, first, second } = await setup(t);
  const guard = path.join(dir, "guard.cjs");
  await fs.copyFile(new URL("../src/hub/audio-guard.cjs", import.meta.url), guard);
  await fs.writeFile(path.join(dir, "allowed.json"), JSON.stringify([first]));
  const verdict = (name, args) => {
    const r = spawnSync(process.execPath, [guard], {
      input: JSON.stringify({ toolCall: { name, args } }),
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    return JSON.parse(r.stdout).decision;
  };
  assert.equal(verdict("read_file", { Path: first }), "allow");
  assert.equal(verdict("read_file", { Path: second }), "deny");
  assert.equal(verdict("read_file", { Path: first, StartTime: 500 }), "deny");
  assert.equal(verdict("read_file", null), "deny");
  assert.equal(verdict("run_command", { Path: first }), "deny");
  assert.equal((await fs.readFile(path.join(dir, "reads.log"), "utf8")).trim(), path.basename(first));
});

test(
  "compressed fractional windows keep the file clock across formats",
  { skip: !findExecutable("ffmpeg") },
  async (t) => {
    const { first, dir } = await setup(t);
    for (const format of ["mp3", "ogg", "opus", "flac", "m4a", "aac", "wav"]) {
      const sub = path.join(dir, format);
      await fs.mkdir(sub);
      const name = path.join(sub, "clip." + format);
      const extra = format === "wav" ? ["-c:a", "pcm_s24le"] : [];
      const r = spawnSync(
        "ffmpeg",
        [
          "-nostdin",
          "-loglevel",
          "error",
          "-i",
          first,
          "-ar",
          format === "opus" ? "48000" : "44100",
          ...extra,
          name,
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const inputs = await audioInputs([{ path: name, startSeconds: 0.1, endSeconds: 0.3 }]);
      const { clips, parts } = await stageAudio(
        { inputs, options: { transport: "auto" }, provider: "codex" },
        sub,
      );
      assert.equal(clips[0].seconds, 0.2);
      assert.equal(parts[0].startSeconds, 0.1);
      assert.equal(parts[0].endSeconds, 0.3);
    }
  },
);

test("PCM slices are gapless and reconstruct the full stereo waveform", async (t) => {
  const { dir, first } = await setup(t);
  const original = await fs.readFile(first);
  for (let i = 44; i < original.length; i += 2) original.writeInt16LE(i % 31001, i);
  await fs.writeFile(first, original);
  const inputs = await audioInputs([first]);
  const { parts } = await stageAudio({ inputs, options: { transport: "pcm" }, provider: "codex" }, dir);
  assert.equal(parts.length, 2);
  const raw = await Promise.all(parts.map(async (p) => layout(await fs.readFile(p.file)).data));
  assert.ok(Buffer.concat(raw).equals(layout(original).data));
});

test(
  "long music uses bounded previews, explicit PCM stays uncompressed",
  { skip: !findExecutable("ffmpeg") },
  async (t) => {
    const { dir, first } = await setup(t);
    await fs.writeFile(first, wave(25, 1000, 2, 48000));
    const other = path.join(dir, "short.wav");
    await fs.writeFile(other, wave(3, 1500));
    for (const transport of ["auto", "pcm"]) {
      const sub = path.join(dir, transport);
      await fs.mkdir(sub);
      const inputs = await audioInputs([first, other]);
      const { parts, clips } = await stageAudio({ inputs, options: { transport }, provider: "codex" }, sub);
      assert.equal(parts.length, transport === "auto" ? 3 : 10);
      assert.equal(clips[0].encoding, clips[1].encoding);
      assert.equal(clips[0].encoding, transport === "auto" ? "mp3-192k" : "pcm16");
      for (const p of parts) assert.ok((await fs.stat(p.file)).size < 590000);
    }
  },
);
