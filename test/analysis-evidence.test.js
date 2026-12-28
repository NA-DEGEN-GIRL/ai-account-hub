import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { videoEvidence } from "../src/hub/analysis-evidence.js";

const files = [path.resolve("left.mp4"), path.resolve("right.webm")];
const metadata = {
  duration_seconds: 90,
  width: 1920,
  height: 1080,
  source_fps: 29.97,
  has_audio: false,
};
const frame = (time) => [
  { type: "text", text: "Frame at " + time + " seconds." },
  { type: "image", data: "SENSITIVE_IMAGE" },
];
const sound = { type: "audio", data: "SENSITIVE_AUDIO" };
const window = {
  mode: "interval",
  startSeconds: 3,
  endSeconds: 5,
  audio: true,
};
function monitor(count = 1) {
  const { observe, verify } = videoEvidence(files.slice(0, count));
  const call = (tool, args, content = [], data = {}, patch = {}) =>
    observe(
      {
        type: "mcp_tool_call",
        status: "completed",
        server: "codex_apps",
        tool: "video_understanding." + tool,
        arguments: args,
        result: { structured_content: data, content },
        ...patch,
      },
      "item.completed",
    );
  return {
    verify,
    call,
    probe: (i = 0, fields = metadata) =>
      call("get_metadata", { path: files[i] }, [], {
        source_ref: "private-ref-" + i,
        ...fields,
      }),
    read: (args, content, data, patch) =>
      call("video_view", { source_ref: "private-ref-0", ...args }, content, data, patch),
  };
}

test("coverage includes the unobserved tail of a long clip", () => {
  const e = monitor();
  e.probe(0, { duration_seconds: 3600 });
  e.read({}, [...frame(0), ...frame(1800)]);
  assert.match(e.verify({})[0].warning, /Sparse sampling/);
});

test("metadata-only accepts matched native metadata with no frames and no private fields", () => {
  const e = monitor();
  e.probe();
  const [clip] = e.verify({ mode: "metadata" });
  assert.deepEqual(clip, {
    clip: 1,
    durationSeconds: 90,
    width: 1920,
    height: 1080,
    sourceFps: 29.97,
    hasAudio: false,
    audioObserved: false,
    frames: 0,
    pages: 0,
    firstObserved: null,
    lastObserved: null,
    timestamps: [],
    unverifiedReads: 0,
  });
  assert.throws(() => e.verify({ mode: "summary" }), /No verified video_view/);
  const alt = monitor();
  alt.call("get_metadata", { path: files[0] }, [{ type: "text", text: '{"duration_seconds":15}' }]);
  const [unknown] = alt.verify({ mode: "metadata" });
  assert.deepEqual(
    [unknown.width, unknown.height, unknown.sourceFps, unknown.hasAudio],
    [null, null, null, null],
  );
});

test("metadata inspection rejects media reads and an absent track cannot establish audio evidence", () => {
  const e = monitor();
  e.probe();
  e.read({ start: 3, end: 5 }, [...frame(4), sound]);
  assert.throws(() => e.verify({ mode: "metadata" }), /video_view read during metadata/);
  const [clip] = e.verify(window);
  assert.equal(clip.hasAudio, false);
  assert.equal(clip.audioObserved, false);
  assert.equal(clip.requestedAudioRanges, undefined);
});

test("metadata cannot be inferred from prose, failed calls, unrelated paths or an ordinary frame", () => {
  const opts = { mode: "metadata" };
  for (const duration_seconds of [null, -3, 0, "50", NaN]) {
    const e = monitor();
    e.probe(0, { duration_seconds });
    assert.throws(() => e.verify(opts), /get_metadata/);
  }
  const e = monitor();
  e.call("get_metadata", { path: files[0] }, [], metadata, {
    status: "failed",
  });
  e.call("get_metadata", { path: files[0] }, [], metadata, {
    type: "agent_message",
  });
  e.call("video_view", { path: files[0] }, frame(1), metadata);
  assert.throws(() => e.verify(opts), /get_metadata/);
  e.call("get_metadata", { path: files[1] }, [], metadata);
  assert.throws(() => e.verify(opts), /mismatched/);
});

const sampling = {
  start: 0,
  end: 90,
  fps: 0.1,
  resolution: { width: 640, height: 360 },
  modalities: ["frames", "audio"],
};
const next = { type: "text", text: '{"next_cursor":"private-cursor"}' };
test("native pagination follows the exact source and settings and can then inspect a separate window", () => {
  const e = monitor();
  e.probe(0, { ...metadata, has_audio: true });
  e.read(sampling, [next, ...frame(0)], { frame_count: 1 });
  assert.match(e.verify({})[0].warning, /Additional video_view pages/);
  e.read(
    {
      ...sampling,
      resolution: { height: 360, width: 640 },
      cursor: "private-cursor",
    },
    frame(80),
    {
      next_cursor: "another-cursor",
    },
  );
  e.read({ ...sampling, cursor: "another-cursor" }, frame(89));
  e.read({ start: 3, end: 5, fps: 8, resolution: 720 }, frame(4));
  e.read({ start: 3, end: 5, modalities: ["audio"] }, [sound]);
  const [clip] = e.verify({});
  assert.match(clip.warning, /Sparse sampling/); // No observations between 4s and 80s.
  assert.doesNotMatch(clip.warning, /Additional video_view pages/);
  assert.equal(clip.pages, 5);
  assert.equal(clip.frames, 4);
  assert.deepEqual(clip.timestamps, [0, 4, 80, 89]);
  assert.equal(clip.hasAudio, true);
  assert.equal(clip.audioObserved, true);
  assert.deepEqual(clip.requestedAudioRanges, [{ startSeconds: 3, endSeconds: 5 }]);
  assert.equal(clip.width, 1920);
  assert.doesNotMatch(JSON.stringify(clip), /SENSITIVE|private|cursor|mp4/);
});

// Large Codex CLI results can be one JSON-encoded MCP result inside a text
// block. The inner first text block, not the envelope, describes the page.
const wrapped = (content, patch = {}) => [
  { type: "text", text: JSON.stringify({ content, structuredContent: null, isError: false, ...patch }) },
];

test("Codex can switch between direct and JSON-wrapped media pages within one read", () => {
  const e = monitor();
  e.probe(0, { ...metadata, has_audio: true });
  e.read(sampling, [next, ...frame(0)]);
  e.read(
    { ...sampling, cursor: "private-cursor" },
    wrapped([
      { type: "text", text: JSON.stringify({ next_cursor: "middle", audio_status: "present" }) },
      { type: "text", text: "Audio [0.000s, 45.000s]" },
      sound,
      ...frame(30),
    ]),
  );
  assert.match(e.verify({})[0].warning, /Additional video_view pages/);
  e.read({ ...sampling, cursor: "middle" }, [...frame(60)], { next_cursor: "tail" });
  e.read({ ...sampling, cursor: "tail" }, wrapped([...frame(89), sound]));
  const [clip] = e.verify({});
  assert.deepEqual(clip.timestamps, [0, 30, 60, 89]);
  assert.deepEqual([clip.frames, clip.pages, clip.unverifiedReads, clip.audioObserved], [4, 4, 0, true]);
  assert.equal(clip.warning, undefined);
  assert.deepEqual(clip.requestedAudioRanges, [{ startSeconds: 0, endSeconds: 90 }]);
  assert.doesNotMatch(JSON.stringify(clip), /private|SENSITIVE|middle|tail|cursor|source_ref/);
});

test("a wrapped first page preserves its cursor across a failed continuation and retry", () => {
  for (const flag of ["isError", "is_error"]) {
    const e = monitor();
    e.probe();
    e.read(sampling, wrapped([next, ...frame(1)]), { frame_count: 1 });
    const follow = { ...sampling, cursor: "private-cursor" };
    e.read(follow, wrapped([...frame(5), sound], { [flag]: true }));
    const [partial] = e.verify({});
    assert.deepEqual([partial.frames, partial.pages, partial.unverifiedReads], [1, 1, 1]);
    assert.match(partial.warning, /Additional video_view pages/);
    e.read(follow, wrapped(frame(88)));
    const [done] = e.verify({});
    assert.deepEqual(done.timestamps, [1, 88]);
    assert.doesNotMatch(done.warning, /Additional video_view pages/);
    e.read(follow, wrapped(frame(89)));
    assert.throws(() => e.verify({}), /mismatched/);
  }
});

test("wrapped results honor structured metadata, source binding, and exact page settings", () => {
  for (const field of ["structured_content", "structuredContent"]) {
    for (const change of [{ fps: 3 }, { source_ref: "private-ref-1" }, { cursor: "invented" }]) {
      const e = monitor(2);
      e.call(
        "get_metadata",
        { path: files[0] },
        wrapped([], {
          [field]: { ...metadata, source_ref: "private-ref-0" },
        }),
      );
      e.probe(1);
      e.read({ source_ref: "private-ref-1" }, frame(0));
      e.read(sampling, wrapped(frame(1), { [field]: { next_cursor: "private-cursor" } }));
      assert.match(e.verify({})[0].warning, /Additional video_view pages/);
      e.read({ ...sampling, cursor: "private-cursor", ...change }, wrapped(frame(2)));
      assert.throws(() => e.verify({ mode: "compare" }), /mismatched/);
    }
  }
});

test("only an intact tool result can supply a wrapped page, never prose, captions or deeper JSON", () => {
  const e = monitor();
  e.probe();
  const inner = wrapped([next, ...frame(3)]);
  e.read({}, inner, {}, { type: "agent_message" });
  e.read({}, inner, {}, { status: "failed" });
  e.read({}, [{ type: "text", text: "Quoted: " + inner[0].text }]);
  e.read({}, [{ type: "text", text: inner[0].text.slice(0, -2) }]);
  e.read({}, wrapped(inner));
  e.read({}, [{ type: "text", text: JSON.stringify({ content: frame(2) }) }]);
  e.read({}, [inner[0], { type: "text", text: "Frame at 1 seconds." }]);
  e.read({}, [{ type: "text", text: "caption" }, ...inner]);
  assert.throws(() => e.verify({}), /No verified/);
  e.read({}, frame(6));
  const [only] = e.verify({});
  assert.deepEqual(only.timestamps, [6]);
  assert.doesNotMatch(only.warning, /Additional video_view pages/);
});

test("empty outer fields do not hide a wrapped cursor and conflicting page identities are rejected", () => {
  const e = monitor();
  e.probe();
  e.read(sampling, wrapped([next, ...frame(1)]), { next_cursor: null });
  e.read({ ...sampling, cursor: "private-cursor" }, frame(10));
  assert.equal(e.verify({})[0].pages, 2);
  for (const key of ["next_cursor", "source_ref"]) {
    const conflict = monitor();
    conflict.probe();
    const header = { type: "text", text: JSON.stringify({ [key]: "a" }) };
    conflict.read(sampling, wrapped([header, ...frame(1)]), { [key]: "b" });
    assert.throws(() => conflict.verify({}), /mismatched/);
  }
});

test("path reads can issue the next page reference and a cut-off copy does not consume it", () => {
  const e = monitor();
  const header = { type: "text", text: JSON.stringify({ ...metadata, source_ref: "private-ref-0" }) };
  e.call("get_metadata", { path: files[0] }, wrapped([header], { isError: undefined }), {
    duration_seconds: null,
  });
  assert.equal(e.verify({ mode: "metadata" })[0].durationSeconds, 90);
  e.call("video_view", { path: files[0], ...sampling }, [next, ...frame(1)], { source_ref: "private-ref-0" });
  const follow = { ...sampling, cursor: "private-cursor" };
  e.read(follow, [{ type: "text", text: '{"content":[' }]);
  e.read(follow, wrapped(frame(87)));
  const [clip] = e.verify({});
  assert.deepEqual(clip.timestamps, [1, 87]);
  assert.equal(clip.unverifiedReads, 1);
  assert.doesNotMatch(clip.warning, /Additional video_view pages/);
});

test("wrapped timed audio proves only the returned part of a wider request", () => {
  const e = monitor();
  e.probe(0, { ...metadata, has_audio: true });
  e.read(sampling, wrapped([...frame(4), { type: "text", text: "Audio [5.000s, 10.000s]" }, sound]));
  assert.equal(e.verify(window)[0].audioObserved, false);
  e.read(sampling, wrapped([{ type: "text", text: "Audio [2.000s, 4.000s]" }, sound]));
  assert.equal(e.verify(window)[0].audioObserved, true);
});

test("a foreign path is rejected even when its metadata call fails", () => {
  const e = monitor();
  e.probe();
  e.call("get_metadata", { path: files[1] }, [], {}, { status: "failed" });
  e.read({}, frame(1));
  assert.throws(() => e.verify({}), /mismatched/);
});

test("a copied cursor cannot change the source, sampling parameters, or window", () => {
  for (const change of [
    { source_ref: "private-ref-1" },
    { cursor: "invented" },
    { fps: 10 },
    { start: 1 },
    { end: 89 },
    { resolution: 360 },
    { modalities: ["frames"] },
  ]) {
    const e = monitor(2);
    e.probe(0);
    e.probe(1);
    e.read({ source_ref: "private-ref-1" }, frame(10));
    e.read(sampling, [next, ...frame(1)]);
    e.read({ ...sampling, cursor: "private-cursor", ...change }, frame(2));
    assert.throws(() => e.verify({ mode: "compare" }), /mismatched/);
  }
});

test("interval evidence uses [start,end), including for separately timed audio retries", () => {
  const e = monitor();
  e.probe(0, { ...metadata, has_audio: true });
  e.read({ start: 5, end: 7 }, [...frame(5), sound]);
  assert.throws(() => e.verify(window), /interval/);
  e.read({ start: 3, end: 5, modalities: ["frames"] }, [...frame(3), ...frame(4.9)]);
  e.read({ start: 60, end: 70, modalities: ["audio"] }, [sound]);
  e.read({ start: 60, end: 70, modalities: ["audio"] }, [{ ...sound, start_seconds: 4 }]);
  e.read({ modalities: ["audio"] }, [sound]);
  e.read({ start: 0, end: 60 }, [sound]);
  e.read({ start: 3, end: 5 }, [{ type: "text", text: "Audio from 5.0 to 6.0 seconds." }, sound]);
  e.read({ start: 3, end: 5 }, [{ ...sound, start_seconds: 2, end_seconds: 3 }]);
  const [before] = e.verify(window);
  assert.deepEqual(before.timestamps, [3, 4.9]);
  assert.equal(before.audioObserved, false);
  assert.equal(before.requestedAudioRanges, undefined);
  assert.equal(before.hasAudio, true);
  e.read({ start: 3.1, end: 4.7, modalities: ["audio"] }, [sound]);
  assert.equal(e.verify(window)[0].audioObserved, true);
  assert.deepEqual(e.verify(window)[0].requestedAudioRanges, [{ startSeconds: 3.1, endSeconds: 4.7 }]);
  const timed = monitor();
  timed.probe(0, { ...metadata, has_audio: true });
  timed.read({ start: 0, end: 20 }, [...frame(3), sound], {
    audio: { start_seconds: 2, end_seconds: 3.1 },
  });
  assert.equal(timed.verify(window)[0].audioObserved, true);
  assert.deepEqual(timed.verify(window)[0].requestedAudioRanges, [{ startSeconds: 0, endSeconds: 20 }]);
});

test("only completed pages returning audio contribute requested windows, without inferred end times", () => {
  const e = monitor();
  e.probe(0, { ...metadata, has_audio: true });
  e.read(sampling, [next, ...frame(0)]);
  assert.equal(e.verify({})[0].requestedAudioRanges, undefined);
  e.read({ ...sampling, cursor: "private-cursor" }, [sound, sound], {
    next_cursor: "last",
  });
  e.read({ ...sampling, cursor: "last" }, [sound]);
  e.read({ start: 8, end: 12 }, [sound], {}, { status: "failed" });
  e.read({ start: 10, end: 20 }, frame(10));
  e.read({ start: 25, modalities: ["audio"] }, [sound]);
  const [clip] = e.verify({});
  assert.deepEqual(clip.requestedAudioRanges, [
    { startSeconds: 0, endSeconds: 90 },
    { startSeconds: 25, endSeconds: null },
  ]);
  assert.equal(clip.requestedAudioRangesTruncated, undefined);
  assert.doesNotMatch(JSON.stringify(clip), /SENSITIVE|private|cursor/);
});

test("audio range truncation counts only distinct windows with relevant, verified audio", () => {
  const e = monitor();
  e.probe(0, { ...metadata, has_audio: true });
  e.read({}, frame(3));
  for (let i = 0; i < 40; i++) {
    e.read({ start: i + 10, end: i + 11 }, [sound]);
    e.read({ start: 3 + i / 100, end: 4 }, [sound, sound]);
  }
  const [exact] = e.verify(window);
  assert.equal(exact.requestedAudioRanges.length, 40);
  assert.equal(exact.requestedAudioRangesTruncated, undefined);
  assert.deepEqual(exact.requestedAudioRanges[0], {
    startSeconds: 3,
    endSeconds: 4,
  });
  e.read({ start: 4, end: 5 }, [sound]);
  const [overflow] = e.verify(window);
  assert.deepEqual(overflow.requestedAudioRanges, exact.requestedAudioRanges);
  assert.equal(overflow.requestedAudioRangesTruncated, true);
});

test("dense reads retain full range bounds and explicitly signal truncated timestamps and failed reads", () => {
  const e = monitor();
  e.probe();
  e.read({}, Array.from({ length: 60 }, (_, i) => frame(i)).flat());
  e.read({}, frame(80), {}, { status: "failed" });
  const [clip] = e.verify({});
  assert.equal(clip.firstObserved, 0);
  assert.equal(clip.lastObserved, 59);
  assert.equal(clip.frames, 60);
  assert.equal(clip.timestamps.length, 40);
  assert.equal(clip.timestampsTruncated, true);
  assert.equal(clip.unverifiedReads, 1);
  assert.match(clip.warning, /unknown/);
});
