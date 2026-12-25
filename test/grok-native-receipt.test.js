import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readGrokNativeReceipt } from "../src/grok-native-receipt.js";
import { noteGrokCompletion, videoStatus } from "../src/video-jobs.js";

function uint(n) {
  const out = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...out, n]);
}
const integer = (field, n) => Buffer.concat([uint(field * 8), uint(n)]);
function bytes(field, ...parts) {
  const data = Buffer.concat(parts.map((v) => Buffer.from(v)));
  return Buffer.concat([uint(field * 8 + 2), uint(data.length), data]);
}
function stamp(time) {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(time);
  return Buffer.concat([uint(17), b]);
}

function fixture(t) {
  const grokHome = mkdtempSync(path.join(os.tmpdir(), "hub-grok-#-"));
  t.after(() => rmSync(grokHome, { recursive: true, force: true, maxRetries: 3 }));
  const sessionId = randomUUID();
  const folder = path.join(grokHome, "agent-host", "sessions", sessionId);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "session.sqlite");
  const asset = path.join(grokHome, "assets", "output.mp4");
  const media = { filename: path.basename(asset), path: asset };
  const params = { grokHome, sessionId, media };
  const first = path.join(grokHome, "first.png");
  const last = path.join(grokHome, "last.png");
  const key = path.join(grokHome, "key.png");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  db.close();
  function add(...rows) {
    const c = new DatabaseSync(file);
    try {
      for (const row of rows) {
        const value = row.data ?? row;
        const id = row.id || "agentKv:blob:" + createHash("sha256").update(value).digest("hex");
        c.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(id, value);
      }
    } finally {
      c.close();
    }
  }
  function receipt({
    output = asset,
    extra = [],
    time = stamp(1.5),
    call = randomUUID(),
    duration = 4,
  } = {}) {
    const args = bytes(
      1,
      bytes(1, "pan left"),
      bytes(3, first),
      integer(5, 4),
      bytes(6, "16:9"),
      bytes(7, "480p"),
      bytes(8, last),
      bytes(9, bytes(1, key), time),
      ...extra,
    );
    const success = bytes(2, bytes(1, bytes(1, output), integer(2, duration)));
    return bytes(
      2,
      bytes(57, "call-" + call),
      integer(59, 100),
      integer(60, 200),
      bytes(81, args, success),
      integer(1005, 100000),
      integer(1006, 200000),
    );
  }
  const expected = {
    prompt: "pan left",
    image_path: first,
    last_frame_path: last,
    reference_image_paths: [],
    keyframes: [{ image_path: key, timestamp_s: 1.5 }],
    duration: 4,
    aspect_ratio: "16:9",
    resolution: "480p",
  };
  return { params, expected, receipt, add, file, folder };
}

test("status rechecks an interrupted projection after the session has checkpointed", async (t) => {
  const { params, expected, receipt, add, file } = fixture(t);
  const stateDir = params.grokHome;
  const nonce = randomUUID();
  const cwd = path.join(stateDir, "media", nonce);
  const filename = path.join(stateDir, "video-jobs", nonce + ".json");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(path.dirname(filename));
  const record = {
    nonce,
    cwd,
    provider: "grok",
    status: "unknown",
    sessionId: params.sessionId,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(filename, JSON.stringify(record));
  const media = { filename: "asset.mp4", path: path.join(cwd, "asset.mp4") };
  writeFileSync(
    media.path,
    Buffer.from(
      "000000106674797069736F6D00000000000000106D6F6F760000000866726565000000106D6461740102030405060708",
      "hex",
    ),
  );
  add(receipt({ output: media.path }));
  const home = process.env.GROK_HOME;
  t.after(() => {
    if (home == null) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = home;
  });
  process.env.GROK_HOME = stateDir;
  noteGrokCompletion({ record, filename }, media, "image_to_video", {
    ...expected,
    aspect_ratio: undefined,
  });
  const proof = readFileSync(filename + ".receipt", "utf8");
  assert.ok(!proof.includes(expected.prompt));
  assert.equal(JSON.parse(proof).media, undefined);
  writeFileSync(file + "-wal", "pending");
  assert.equal((await videoStatus({ stateDir, nonce })).status, "unknown");
  rmSync(file + "-wal");
  const recovered = await videoStatus({ stateDir, nonce });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.grokReceipt.source, "grok.session");
  assert.equal(JSON.parse(readFileSync(filename, "utf8")).pendingGrok, undefined);
});

test("recovers only the exact success and does not create SQLite sidecars or alter the database", (t) => {
  const { params, expected, receipt, add, file, folder } = fixture(t);
  add(bytes(2, bytes(44, receipt())), Buffer.from("tool summary"), receipt());
  const before = statSync(file);
  assert.deepEqual(readGrokNativeReceipt(params), expected);
  assert.equal(readGrokNativeReceipt(null), null);
  assert.equal(readGrokNativeReceipt({ ...params, grokHome: "//unavailable/session" }), null);
  assert.deepEqual(readdirSync(folder), ["session.sqlite"]);
  assert.equal(statSync(file).mtimeMs, before.mtimeMs);
  assert.equal(readGrokNativeReceipt({ ...params, sessionId: randomUUID() }), null);
  assert.equal(readGrokNativeReceipt({ ...params, sessionId: "../" + params.sessionId }), null);
  assert.equal(
    readGrokNativeReceipt({
      ...params,
      media: { ...params.media, filename: "other.mp4" },
    }),
    null,
  );
  add(receipt());
  assert.equal(readGrokNativeReceipt(params), null, "two completions cannot establish a single render");
});

test("a checkpointed WAL database is readable without creating sidecars in the session", (t) => {
  const { params, expected, receipt, add, file, folder } = fixture(t);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL");
  } finally {
    db.close();
  }
  add(receipt());
  const files = readdirSync(folder);
  const original = readFileSync(file);
  assert.deepEqual(readGrokNativeReceipt(params), expected);
  assert.deepEqual(readdirSync(folder), files);
  assert.deepEqual(readFileSync(file), original);
});

test("rejects mismatched receipts, unrecognized fields, malformed frames and forged digests", (t) => {
  const { params, receipt, add, file } = fixture(t);
  for (const [reason, value] of [
    ["missing success", bytes(2, bytes(44, receipt()))],
    [
      "different asset",
      receipt({
        output: path.join(params.grokHome, "elsewhere", params.media.filename),
      }),
    ],
    ["bad duration", receipt({ duration: 3 })],
    ["duplicate image", receipt({ extra: [bytes(3, params.media.path)] })],
    ["unknown property", receipt({ extra: [bytes(4, "/additional.png")] })],
    ["wrong wire type", receipt({ time: integer(2, 1) })],
    ["invalid time", receipt({ time: stamp(NaN) })],
    ["time outside clip", receipt({ time: stamp(4) })],
    ["truncated", receipt().subarray(0, -1)],
    ["wrong digest", { data: receipt(), id: "agentKv:blob:" + "0".repeat(64) }],
  ]) {
    const db = new DatabaseSync(file);
    db.exec("DELETE FROM cursorDiskKV");
    db.close();
    add(value);
    assert.equal(readGrokNativeReceipt(params), null, reason);
  }
});

test("rejects uncheckpointed or linked databases, including a redirected session directory", (t) => {
  const { params, receipt, add, file, folder } = fixture(t);
  add(receipt());
  writeFileSync(file + "-wal", "pending");
  assert.equal(readGrokNativeReceipt(params), null);
  rmSync(file + "-wal");
  linkSync(file, file + ".alias");
  assert.equal(readGrokNativeReceipt(params), null);
  rmSync(file + ".alias");
  const target = folder + "-other";
  renameSync(folder, target);
  symlinkSync(target, folder, process.platform === "win32" ? "junction" : "dir");
  assert.equal(readGrokNativeReceipt(params), null);
});
