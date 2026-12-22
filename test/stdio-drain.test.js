import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { tempDir } from "./helpers.js";
import { Hub } from "../src/hub/store.js";
import { lookupJob } from "../src/hub/jobs.js";

const fixture = `
  import { main } from "./src/server.js";
  import { Hub } from "./src/hub/store.js";
  import { once } from "node:events";
  const hub = new Hub(process.env.TEST_HUB);
  hub.add({ id: "mock", mode: "key", provider: "codex", keyRef: "HUB_KEY_MOCK_PIPE" });
  globalThis.fetch = async () => {
    process.send("submitted");
    await once(process, "message");
    // Simulate a write that was already queued when both pipes broke.
    process.stdout.write("late progress\\n");
    await new Promise(resolve => setTimeout(resolve, 300));
    return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGElEQVR4nGNgYPj/nzI8asCoAaMGDBMDADKm/hDlteSrAAAAAElFTkSuQmCC" }] });
  };
  await main(hub);
`;

test(
  "stdio disconnect with a late write drains a submitted image into the journal",
  { timeout: 30000 },
  async (t) => {
    const home = await tempDir(t, "stdio-paid-pipe-");
    const child = spawn(process.execPath, ["--input-type=module", "-e", fixture], {
      env: { ...process.env, TEST_HUB: home, HUB_KEY_MOCK_PIPE: "mock-only" },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      windowsHide: true,
      timeout: 25000,
    });
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    child.stdout.resume();
    child.stderr.resume();
    const exited = once(child, "exit");
    const submitted = once(child, "message");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "image_generate",
          _meta: { progressToken: "paid" },
          arguments: { idempotencyKey: "stdio-pipe", prompt: "mock image" },
        },
      }) + "\n",
    );
    const [message] = await Promise.race([submitted, exited]);
    assert.equal(message, "submitted");
    child.stdout.destroy();
    child.stdin.end();
    child.send("finish");
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
    const h = new Hub(home);
    try {
      const record = lookupJob(h, "image", { idempotencyKey: "stdio-pipe" });
      assert.equal(record.status, "completed");
      assert.equal(record.accountId, "mock");
    } finally {
      h.close();
    }
  },
);
