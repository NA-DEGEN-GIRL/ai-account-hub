import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Hub } from "../src/hub/store.js";
import { withAccount } from "../src/hub/context.js";
import { NotSubmitted } from "../src/hub/accounts.js";
import { MediaError, ProviderRefusal } from "../src/hub/jobs.js";
import { apiAnalysis, ApiSubmissionUncertain } from "../src/hub/analysis-api.js";

const token = "test-video-token-only";
const api = "https://api.openai.com/v1";
async function fixture(t, options = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "hub-read-"));
  const h = new Hub(home);
  const ref = "HUB_KEY_VIDEO_TEST";
  process.env[ref] = token;
  t.after(async () => {
    h.close();
    delete process.env[ref];
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = h.add({ id: "api", provider: "codex", mode: "key", keyRef: ref });
  const files = [path.join(home, "local-private-title.mp4")];
  if (options.mode === "compare") files.push(path.join(home, "another-private-title.webm"));
  const metadata = await Promise.all(
    files.map(async (file, i) => {
      await writeFile(file, "video " + (i + 1));
      const s = await stat(file);
      return [file, s.size, s.mtimeMs, s.ino];
    }),
  );
  const prepared = {
    files,
    metadata,
    model: "gpt-6.3-astra",
    effort: "xhigh",
    options: { mode: "summary", audio: false, timeoutMs: 60000, ...options },
  };
  const run = (send, signal) => withAccount(h, a, () => apiAnalysis(prepared, signal, send));
  return { run, prepared };
}
const upload = (id) => Response.json({ object: "file", purpose: "user_data", id, bytes: 7 });
const deleted = (id) => Response.json({ object: "file", id, deleted: true });
function read(file_id = "file-1", call_id = "call-1", output = { frames: [{ timestamp_seconds: 1 }] }) {
  const common = { call_id, status: "completed", execution: "server" };
  return [
    {
      ...common,
      type: "video_read_call",
      file_id,
      start_seconds: 0,
      end_seconds: 20,
      modalities: ["frames", "audio"],
    },
    { ...common, type: "video_read_call_output", output },
  ];
}
const answer = (text) => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});
function completed(items = read(), text = "A blue cup.") {
  return Response.json({
    status: "completed",
    output: [{ ...answer("private commentary"), phase: "commentary" }, ...items, answer(text)],
    usage: {
      input_tokens: 100,
      output_tokens: 13,
      total_tokens: 113,
      details: "sensitive",
    },
  });
}
function mock(respond, overrides = {}) {
  const calls = [];
  let count = 0;
  const send = async (url, init) => {
    calls.push({ url, ...init });
    if (init.method === "DELETE") {
      const id = url.split("/").at(-1);
      return overrides.remove ? overrides.remove(id, init) : deleted(id);
    }
    if (url === api + "/files") {
      count++;
      return overrides.upload ? overrides.upload(count, init) : upload("file-" + count);
    }
    return respond(init);
  };
  return { send, calls };
}

function metadataRead() {
  const common = {
    call_id: "metadata-call",
    status: "completed",
    execution: "server",
  };
  return [
    { ...common, type: "video_metadata_call", file_id: "file-1" },
    {
      ...common,
      type: "video_metadata_call_output",
      output: {
        duration_seconds: 15.75,
        width: 1920,
        height: 1080,
        source_fps: 29.97,
        has_audio: true,
        source_ref: "private-reference",
        description: "untrusted caption",
      },
    },
  ];
}

test("hosted metadata uses only the matched tool fields and stops before sampling", async (t) => {
  const { run } = await fixture(t, { mode: "metadata" });
  const { send, calls } = mock(() => completed(metadataRead(), "Invented 900 seconds and a loud doorbell."));
  const report = await run(send);
  const body = JSON.parse(calls[1].body);
  assert.equal(JSON.parse(body.input[0].content.at(-1).text).mode, "metadata");
  assert.equal(body.tool_choice, "required");
  assert.match(body.instructions, /Stop after metadata/i);
  assert.match(body.instructions, /Do not sample frames or audio/i);
  assert.doesNotMatch(body.instructions, /Inspect real frames|raise fps|Request both frames/i);
  assert.deepEqual(report.clips, [
    {
      clip: 1,
      durationSeconds: 15.75,
      width: 1920,
      height: 1080,
      sourceFps: 29.97,
      hasAudio: true,
      frames: 0,
      pages: 0,
      audioObserved: false,
      timestamps: [],
      firstObserved: null,
      lastObserved: null,
    },
  ]);
  assert.match(report.answer, /15\.75.*1920.*1080.*29\.97/);
  assert.doesNotMatch(JSON.stringify(report), /private-reference|untrusted caption|Invented|doorbell|file-1/);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "POST", "DELETE"],
  );

  const [call, result] = metadataRead();
  const partial = {
    duration_seconds: 3,
    width: 0,
    height: 1.1,
    source_fps: "24",
    has_audio: "true",
  };
  const unknown = await run(mock(() => completed([call, { ...result, output: partial }])).send);
  const [clip] = unknown.clips;
  assert.deepEqual([clip.width, clip.height, clip.sourceFps, clip.hasAudio], [null, null, null, null]);
  assert.doesNotMatch(unknown.answer, /24|No audio track|Audio track present/i);
});

test("metadata refuses invented, invalid, failed and foreign evidence or a media read, then deletes uploads", async (t) => {
  const { run } = await fixture(t, { mode: "metadata" });
  const [call, result] = metadataRead();
  for (const items of [
    [],
    [call],
    [result],
    [call, { ...result, output: { duration_seconds: 0 } }],
    [call, { ...result, output: { duration_seconds: "15" } }],
    [{ ...call, status: "failed" }, result],
    [call, { ...result, status: "incomplete" }],
    [{ ...call, file_id: "file-elsewhere" }, result],
    [call, { ...result, file_id: "file-elsewhere" }],
    [call, { ...result, call_id: "wrong-call" }],
    [call, { ...result, execution: "client" }],
    [call, result, ...read()],
  ]) {
    const { send, calls } = mock(() => completed(items, JSON.stringify(result)));
    await assert.rejects(
      run(send),
      (e) => e instanceof MediaError && /metadata|mismatched|Unmatched/.test(e.message),
    );
    assert.deepEqual(
      calls.map((c) => c.method),
      ["POST", "POST", "DELETE"],
    );
  }
});

test("uploads that exhaust the inference budget are deleted before a paid request", async (t) => {
  const { run } = await fixture(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const { send, calls } = mock(() => completed(), {
    upload: () => {
      elapsed = 59000;
      return upload("file-1");
    },
  });
  await assert.rejects(run(send), /Insufficient time after upload/);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "DELETE"],
  );
  assert.ok(!calls.some((c) => c.url.endsWith("/responses")));
});

test("a large gap including the end of the requested range warns even with multiple samples", async (t) => {
  const { run } = await fixture(t, {
    mode: "interval",
    startSeconds: 30,
    endSeconds: 3630,
  });
  for (const times of [
    [30, 1830],
    [30, 36, 3600],
    [1830, 3610],
  ]) {
    const { send } = mock(() =>
      completed(
        read("file-1", "c", {
          frames: times.map((timestamp_seconds) => ({ timestamp_seconds })),
        }),
      ),
    );
    assert.match((await run(send)).clips[0].warning, /Sparse sampling/);
  }
});

test("hosted compare streams ordered anonymous uploads and records only matched timestamp evidence", async (t) => {
  const { run, prepared } = await fixture(t, {
    mode: "compare",
    audio: true,
    question: "무엇이 달라졌나요?",
  });
  const [call1, result1] = read("file-1", "c1", {
    frames: [{ timestamp_seconds: 0 }, { timestamp_seconds: 2, image_url: "data:image/jpeg;base64,PRIVATE" }],
  });
  const [call2, result2] = read("file-2", "c2", {
    frames: [{ timestamp_seconds: 4 }],
    audio: { start_seconds: 2, audio_url: "data:audio/wav;base64,PRIVATE" },
  });
  const { send, calls } = mock(() =>
    completed(
      [
        {
          type: "video_metadata_call",
          execution: "server",
          call_id: "meta",
          file_id: "file-1",
        },
        {
          type: "video_metadata_call_output",
          execution: "server",
          call_id: "meta",
          output: { duration_seconds: 20 },
        },
        call1,
        call2,
        result2,
        result1,
      ],
      "The cup in file-2 turned blue.",
    ),
  );
  const report = await run(send);
  assert.deepEqual(
    calls.map((c) => [c.method, c.url]),
    [
      ["POST", api + "/files"],
      ["POST", api + "/files"],
      ["POST", api + "/responses"],
      ["DELETE", api + "/files/file-1"],
      ["DELETE", api + "/files/file-2"],
    ],
  );
  for (const { headers, redirect, signal } of calls) {
    assert.equal(headers.Authorization, "Bearer " + token);
    assert.equal(redirect, "error");
    assert.ok(signal instanceof AbortSignal);
  }
  for (const [i, { body }] of calls.slice(0, 2).entries()) {
    assert.ok(body instanceof FormData);
    assert.equal(body.get("purpose"), "user_data");
    assert.equal(body.get("expires_after[anchor]"), "created_at");
    assert.equal(body.get("expires_after[seconds]"), "7200");
    // Exercise the actual multipart serializer without any network requests.
    const request = new Request(calls[i].url, calls[i]);
    const file = (await request.formData()).get("file");
    assert.equal(file.name, i ? "clip-2.webm" : "clip-1.mp4");
    assert.equal(file.type, i ? "video/webm" : "video/mp4");
    assert.equal(await file.text(), "video " + (i + 1));
  }
  const body = JSON.parse(calls[2].body);
  assert.equal(body.store, false);
  assert.equal(body.tool_choice, "required");
  assert.equal(body.model, prepared.model);
  assert.deepEqual(body.reasoning, { effort: "xhigh" });
  assert.deepEqual(body.tools, [{ type: "video_read", execution: "server" }]);
  assert.deepEqual(
    body.input[0].content.slice(0, 2),
    ["file-1", "file-2"].map((file_id) => ({
      type: "input_video_reference",
      file_id,
      execution: "server",
    })),
  );
  assert.equal(JSON.parse(body.input[0].content[2].text).question, prepared.options.question);
  assert.match(body.instructions, /both frames and audio/);
  assert.match(body.instructions, /timing uncertainty/);
  assert.match(body.instructions, /both clips independently/i);
  assert.match(body.instructions, /8[–-]12 frames.*0\.2 fps.*5 minutes/);
  assert.match(body.instructions, /raise fps.*higher-resolution frame/);
  assert.match(body.instructions, /request audio alone/);
  assert.match(body.instructions, /missing audio track.*unobserved audio.*silence/);
  assert.doesNotMatch(body.instructions, /next_cursor|source_ref|video_view/);
  assert.doesNotMatch(calls[2].body, /private-title|test-video-token/);
  assert.equal(report.source, "openai.responses.video_read");
  assert.equal(report.answer, "The cup in clip 2 turned blue.");
  assert.deepEqual(
    report.clips.map((c) => c.timestamps),
    [[0, 2], [4]],
  );
  assert.deepEqual(
    report.clips.map((c) => c.audioStartSeconds),
    [[], [2]],
  );
  assert.deepEqual(
    report.clips.map((c) => c.audioObserved),
    [false, true],
  );
  assert.equal(report.clips[0].durationSeconds, 20);
  assert.equal(report.clips[1].durationSeconds, null);
  assert.match(report.clips[1].warning, /Duration unknown/);
  assert.match(report.clips[0].warning, /Sparse/);
  assert.match(report.warning, /Audio was not confirmed/);
  assert.deepEqual(report.usage, {
    input_tokens: 100,
    output_tokens: 13,
    total_tokens: 113,
  });
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|private|sensitive|file-|test-video-token/);
});

test("interval counts actual frame and audio timestamps in range, never the requested sampling span", async (t) => {
  const { run, prepared } = await fixture(t, {
    mode: "interval",
    startSeconds: 3,
    endSeconds: 5,
    audio: true,
  });
  prepared.effort = undefined;
  const { send, calls } = mock(() =>
    completed([
      ...read("file-1", "a", { audio: { start_seconds: 3.4 } }),
      ...read("file-1", "b", {
        frames: [0, 3, 4.75, 5].map((timestamp_seconds) => ({
          timestamp_seconds,
        })),
      }),
      ...read("file-1", "c", "diagnostic"),
      read("file-1", "d")[0],
    ]),
  );
  const result = await run(send);
  assert.equal(JSON.parse(calls[1].body).reasoning, undefined);
  const [clip] = result.clips;
  assert.deepEqual(clip.timestamps, [3, 4.75]);
  assert.equal(clip.audioObserved, true);
  assert.deepEqual(clip.audioStartSeconds, [3.4]);
  assert.match(result.warning, /not sound onsets/);
  assert.equal(clip.pages, 2);
  assert.equal(clip.unverifiedReads, 2);
  assert.match(clip.warning, /unknown/);
  await assert.rejects(run(mock(() => completed()).send), /interval/);
});

test("missing, diagnostic, incomplete, audio-only and fabricated results cannot prove frames", async (t) => {
  const { run } = await fixture(t);
  const [call, result] = read();
  for (const items of [
    [],
    [call],
    [call, { ...result, output: undefined }],
    [call, { ...result, output: "diagnostic" }],
    [call, { ...result, status: "incomplete" }],
    [{ ...call, status: "in_progress" }, result],
    read("file-1", "c", { audio: { start_seconds: 0 } }),
    read("file-1", "c", {
      frames: [{}, { timestamp_seconds: null }, { timestamp_seconds: -1 }],
    }),
    [{ ...call, file_id: "file-unknown" }, result],
    [{ ...call, execution: "client" }, result],
    [call, { ...result, execution: "client" }],
    [call, { ...result, call_id: "foreign" }],
    [call, result, result],
    [call, call, result],
    [call, result, { type: "web_search_call" }],
  ]) {
    const { send, calls } = mock(() => completed(items, JSON.stringify(result)));
    await assert.rejects(
      run(send),
      (e) => e instanceof MediaError && /verified|mismatched|Unmatched/.test(e.message),
    );
    assert.equal(calls.at(-1).method, "DELETE");
  }
});

test("both clips must have independent read evidence", async (t) => {
  const { run } = await fixture(t, { mode: "compare" });
  const { send, calls } = mock(() => completed([...read(), ...read("file-1", "extra")]));
  await assert.rejects(run(send), /clip 2/);
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 2);
});

test("an answer requires a completed response and message, and cannot return embedded media or credentials", async (t) => {
  const { run } = await fixture(t, { mode: "query", question: "What color?" });
  for (const respond of [
    () => completed(read(), ""),
    () => completed(read(), "VIDEO_TOOL_UNAVAILABLE"),
    () => completed(read(), "data:audio/wav;base64,FAKE"),
    () => completed(read(), token),
    () =>
      Response.json({
        status: "incomplete",
        output: [...read(), answer("incomplete")],
      }),
    () =>
      Response.json({
        status: "completed",
        output: [...read(), { ...answer("bad"), status: "incomplete" }],
      }),
  ]) {
    await assert.rejects(
      run(mock(respond).send),
      (e) => e instanceof MediaError && !e.message.includes(token),
    );
  }
});

test("unsupported options, oversized and changed files stop before upload", async (t) => {
  const { run, prepared } = await fixture(t);
  const { send, calls } = mock(() => completed());
  prepared.effort = "ultra";
  await assert.rejects(run(send), { safeCode: "VIDEO_API_EFFORT_UNSUPPORTED" });
  prepared.effort = "max";
  prepared.model = "other";
  await assert.rejects(run(send), { safeCode: "VIDEO_API_MODEL_UNSUPPORTED" });
  prepared.model = "gpt-6.3-astra";
  prepared.metadata[0][1] = 512 * 1024 * 1024 + 1;
  await assert.rejects(run(send), { safeCode: "VIDEO_API_TOO_LARGE" });
  prepared.metadata[0][1] = 7;
  await writeFile(prepared.files[0], "changed clip");
  await assert.rejects(run(send), /original video/);
  assert.equal(calls.length, 0);
});

test("a change during the second upload cleans up both files before billing", async (t) => {
  const { run, prepared } = await fixture(t, { mode: "compare" });
  const { send, calls } = mock(() => assert.fail("unexpected billing"), {
    upload: async (i) => {
      if (i === 2) await writeFile(prepared.files[0], "a new file");
      return upload("file-" + i);
    },
  });
  await assert.rejects(run(send), /changed during upload/);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "POST", "DELETE", "DELETE"],
  );
  assert.equal(
    calls.some((c) => c.url.endsWith("/responses")),
    false,
  );
});

test("only clear account rejection or connect failure is eligible for automatic fallback", async (t) => {
  const { run } = await fixture(t);
  for (const [status, code, safeCode] of [
    [401, null, "VIDEO_API_AUTH"],
    [429, null, "VIDEO_API_RATE_LIMIT"],
    [403, "insufficient_permissions", "VIDEO_API_ACCESS"],
    [404, "model_not_found", "VIDEO_API_ACCESS"],
    [400, "billing_hard_limit_reached", "VIDEO_API_BILLING"],
  ]) {
    const { send, calls } = mock(() =>
      Response.json({ error: { code, message: token } }, { status, headers: { "retry-after": "12" } }),
    );
    await assert.rejects(
      run(send),
      (e) =>
        e instanceof NotSubmitted &&
        e.safeCode === safeCode &&
        e.cooldown === (safeCode === "VIDEO_API_ACCESS" ? 0 : 12000) &&
        !e.message.includes(token),
    );
    assert.equal(calls.at(-1).method, "DELETE");
  }
  await assert.rejects(
    run(
      mock(() => {
        throw Object.assign(Error(token), { code: "ENOTFOUND" });
      }).send,
    ),
    { safeCode: "VIDEO_API_CONNECT" },
  );
  await assert.rejects(
    run(mock(() => Response.json({ error: { message: token } }, { status: 400 })).send),
    ProviderRefusal,
  );
});

test("ambiguous submissions are terminal, sanitized and followed by deletion", async (t) => {
  const { run } = await fixture(t);
  for (const respond of [
    () => {
      throw Error(token);
    },
    () => new Response(token, { status: 503 }),
    () => new Response(token, { status: 408 }),
    () => new Response(token, { status: 200 }),
    () => Response.json({}),
  ]) {
    const { send, calls } = mock(respond);
    await assert.rejects(
      run(send),
      (e) => e instanceof ApiSubmissionUncertain && e.submissionUncertain && !e.message.includes(token),
    );
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1).method, "DELETE");
  }
});

test("cancelled requests delete all known IDs on independent deadlines, even after partial uploads", async (t) => {
  const { run } = await fixture(t, { mode: "compare" });
  for (const cancelAt of [0, 1, 2, 3]) {
    const controller = new AbortController();
    if (!cancelAt) controller.abort();
    const { send, calls } = mock(
      () => {
        controller.abort();
        throw Error(token);
      },
      {
        upload: (n) => {
          if (n === cancelAt) controller.abort();
          return upload("file-" + n);
        },
      },
    );
    await assert.rejects(
      run(send, controller.signal),
      (e) => e instanceof MediaError && !!e.submissionUncertain === (cancelAt === 3),
    );
    const cleanup = calls.filter((c) => c.method === "DELETE");
    assert.equal(cleanup.length, Math.min(cancelAt, 2));
    assert.ok(cleanup.every((c) => !c.signal.aborted && c.signal !== calls[0].signal));
    assert.equal(calls.filter((c) => c.url === api + "/responses").length, cancelAt === 3 ? 1 : 0);
  }
});

test("untrusted file IDs are never interpolated, and second upload failures clean up the first", async (t) => {
  const { run } = await fixture(t, { mode: "compare" });
  for (const bad of [
    "file-../other",
    "file-evil?other",
    "file-1",
    "file-1/../../evil",
    "https://other.invalid",
    "",
  ]) {
    const { send, calls } = mock(() => completed(), {
      upload: (n) => upload(n === 1 ? "file-1" : bad),
    });
    await assert.rejects(run(send), (e) => e instanceof MediaError && /expiry/.test(e.cleanupWarning));
    assert.deepEqual(
      calls.map((c) => c.url),
      [api + "/files", api + "/files", api + "/files/file-1"],
    );
  }
  const { send, calls } = mock(() => completed(), {
    upload: (n) => (n === 1 ? upload("file-1") : new Response(token, { status: 401 })),
  });
  await assert.rejects(run(send), NotSubmitted);
  assert.equal(calls.at(-1).url, api + "/files/file-1");
});

test("cleanup failure reports safe expiry fallback without discarding an answer or masking a rejection", async (t) => {
  const { run } = await fixture(t, { audio: true });
  const remove = () => {
    throw Error(token);
  };
  const result = await run(mock(() => completed(), { remove }).send);
  assert.match(result.warning, /Audio.*two-hour expiry/);
  assert.ok(!result.warning.includes(token));
  await assert.rejects(
    run(mock(() => new Response(token, { status: 429 }), { remove }).send),
    (e) =>
      e instanceof NotSubmitted &&
      /two-hour expiry/.test(e.cleanupWarning) &&
      !e.cleanupWarning.includes(token),
  );
  const missing = await run(
    mock(() => completed(), { remove: () => new Response("", { status: 404 }) }).send,
  );
  assert.doesNotMatch(missing.warning, /expiry/);
});
