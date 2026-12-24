import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runSoundBridge } from "../src/hub/sound-bridge-cli.js";

const nonce = randomUUID();
const hub = { callId: (id) => (id === "registered-account" ? "public-name" : id) };
const sourceTask = "ag_" + "a".repeat(32);
const privatePath = "/private/test-only.dat";
const handoff = { sourceTask, arguments: { source_state: privatePath, seconds: 2 } };
const raw = { content: [{ type: "text", text: "private-detail" }] };
const failure = /^Error: Sound bridge operation failed\.$/;

function streams(chunks = [], service = {}) {
  const input = Readable.from(chunks);
  const output = new PassThrough();
  let stdout = "";
  output.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  return { input, output, service, stdout: () => stdout };
}

test("prepare is a one-way private pipe and only returns the two handoff fields", async () => {
  let prepares = 0;
  const io = streams([], {
    prepareExtension: async (h, id) => {
      prepares++;
      assert.equal(h, hub);
      assert.equal(id, nonce);
      return { ...handoff, raw, login: "hidden" };
    },
  });
  await runSoundBridge(hub, ["prepare", nonce], io);
  assert.equal(prepares, 1);
  assert.deepEqual(JSON.parse(io.stdout()), handoff);
  assert.equal(io.stdout().split("\n").length, 2);
});

test("finish consumes exactly one bounded UTF-8 receipt and publishes only the job and public account ID", async () => {
  const data = Buffer.from(JSON.stringify(raw));
  const bytes = Buffer.concat([data, Buffer.alloc(1024 * 1024 - data.length, 0x20)]);
  const job = {
    kind: "sound",
    status: "completed",
    ok: true,
    nonce,
    seconds: 5,
    wavPath: "/media/audio.wav",
    warnings: [],
  };
  const io = streams([bytes.subarray(0, 10), bytes.subarray(10)], {
    async finishExtension(h, id, receipt) {
      assert.equal(h, hub);
      assert.equal(id, nonce);
      assert.deepEqual(receipt, raw);
      return { ...job, accountId: "registered-account", sourceTask, raw: receipt, privatePath };
    },
  });
  await runSoundBridge(hub, ["finish", nonce], io);
  assert.deepEqual(JSON.parse(io.stdout()), { ...job, accountId: "public-name" });
});

test("interactive streams, invalid operation, extra arguments, malformed or oversized receipts never reach the bridge", async () => {
  let count = 0;
  const service = {
    prepareExtension: () => {
      count++;
    },
    finishExtension: () => {
      count++;
    },
  };
  for (const operation of ["prepare", "finish"]) {
    for (const side of ["input", "output"]) {
      const io = streams([JSON.stringify(raw)], service);
      io[side].isTTY = true;
      await assert.rejects(runSoundBridge(hub, [operation, nonce], io), failure);
      assert.equal(io.stdout(), "");
    }
  }
  for (const args of [
    ["show", nonce],
    ["finish", "../input"],
    ["prepare", nonce, "more"],
    ["finish", nonce, JSON.stringify(raw)],
  ]) {
    const io = streams([JSON.stringify(raw)], service);
    await assert.rejects(runSoundBridge(hub, args, io), failure);
    assert.equal(io.stdout(), "");
  }
  const oversized = JSON.stringify({ content: [{ type: "text", text: "음".repeat(400_000) }] });
  assert.ok(oversized.length < 1024 * 1024 && Buffer.byteLength(oversized) > 1024 * 1024);
  for (const chunks of [
    [],
    ["["],
    ["[]"],
    ["{}"],
    ["null"],
    [JSON.stringify(raw), "{}"],
    [oversized],
    [Buffer.from([0xff])],
  ]) {
    const io = streams(chunks, service);
    await assert.rejects(runSoundBridge(hub, ["finish", nonce], io), failure);
    assert.equal(io.stdout(), "");
  }
  assert.equal(count, 0);
});

test("service and broken pipe errors never include private details", async () => {
  const abort = () => {
    throw Error(sourceTask + " " + privatePath + " " + JSON.stringify(raw));
  };
  for (const operation of ["prepare", "finish"]) {
    const io = streams([JSON.stringify(raw)], { prepareExtension: abort, finishExtension: abort });
    await assert.rejects(runSoundBridge(hub, [operation, nonce], io), failure);
    assert.equal(io.stdout(), "");
  }
  const io = streams([], { prepareExtension: () => handoff });
  io.output = new Writable({
    write(_chunk, _encoding, done) {
      done(Error(sourceTask));
    },
  });
  await assert.rejects(runSoundBridge(hub, ["prepare", nonce], io), failure);
});

test("the local CLI suppresses bridge parse and private handoff errors", (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "hub-bridge-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const bin = fileURLToPath(new URL("../bin/ai-account-hub.js", import.meta.url));
  for (const args of [
    ["finish", nonce],
    ["prepare", nonce, "--unrecognized-private-option"],
  ]) {
    const result = spawnSync(
      process.execPath,
      ["--no-warnings", bin, "--home", home, "sound-bridge", ...args],
      {
        input: '{"private-detail":',
        encoding: "utf8",
        timeout: 60000,
        windowsHide: true,
      },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "Sound bridge operation failed.");
  }
});
