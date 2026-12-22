import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { IS_WINDOWS, readJson, writeJson } from "../src/runtime.js";
import { tempDir } from "./helpers.js";

test("a busy Windows journal reader cannot strand a finished render in running state", async (t) => {
  const dir = await tempDir(t, "hub-busy-journal-");
  const file = path.join(dir, "job.json");
  const before = { status: "running" };
  const after = { status: "completed", videoPath: "clip.mp4" };
  await writeJson(file, before);
  const real = fs.rename;
  const staged = new Set();
  const failures = ["EPERM", "EBUSY", "EACCES"];
  const replacement = t.mock.method(fs, "rename", async (src, dest) => {
    if (dest !== file) return real(src, dest);
    staged.add(src);
    assert.deepEqual(await readJson(file), before);
    assert.deepEqual(await readJson(src), after);
    const code = failures.shift();
    if (code) throw Object.assign(Error("test sharing violation"), { code });
    await real(src, dest);
  });
  if (IS_WINDOWS) {
    await writeJson(file, after);
    assert.equal(replacement.mock.callCount(), 4);
    assert.deepEqual(await readJson(file), after);
  } else {
    await assert.rejects(writeJson(file, after), { code: "EPERM" });
    assert.equal(replacement.mock.callCount(), 1);
    assert.deepEqual(await readJson(file), before);
  }
  assert.equal(staged.size, 1);
  await assert.rejects(writeJson(file, before, { exclusive: true }), { code: "EEXIST" });
  assert.deepEqual(await fs.readdir(dir), ["job.json"]);
});

test("permanent journal replacement errors preserve the old record and remove staging files", async (t) => {
  const dir = await tempDir(t, "hub-journal-error-");
  const file = path.join(dir, "job.json");
  await writeJson(file, { state: "old" });
  const rename = t.mock.method(fs, "rename", async () => {
    throw Object.assign(Error("storage failure"), { code: "EIO" });
  });
  await assert.rejects(writeJson(file, { state: "new" }), { code: "EIO" });
  assert.equal(rename.mock.callCount(), 1);
  assert.equal((await readJson(file)).state, "old");
  assert.deepEqual(await fs.readdir(dir), ["job.json"]);
});
