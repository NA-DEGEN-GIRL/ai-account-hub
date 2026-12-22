import test from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub/store.js";
import { tempDir } from "./helpers.js";
import { PROVIDERS } from "../src/providers.js";
import { dispatch } from "../src/hub/dispatch.js";
import { generateMuseVideo } from "../src/muse-video.js";
import { generateGrokVideo } from "../src/grok-video.js";

for (const [provider, generate] of [
  ["muse", generateMuseVideo],
  ["grok", generateGrokVideo],
]) {
  test(provider + " keyless managed retries reuse the job across both accounts and transports", async (t) => {
    let h;
    const old = PROVIDERS[provider].executable;
    PROVIDERS[provider].executable = process.execPath;
    t.after(() => {
      PROVIDERS[provider].executable = old;
      delete process.env.HUB_KEY_MOCK_A;
      delete process.env.HUB_KEY_MOCK_B;
      h?.close();
    });
    h = new Hub(await tempDir(t, "hub-keyless-video-"));
    for (const id of ["a1", "b2"]) {
      const keyRef = "HUB_KEY_MOCK_" + id[0].toUpperCase();
      process.env[keyRef] = "fixture";
      h.add({ id, provider, mode: "key", keyRef });
    }
    let calls = 0;
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const submit = async () => {
      calls++;
      entered.resolve();
      await finish.promise;
      throw Error("interrupted after submission");
    };
    const invoke = (opts = {}, http = false) =>
      dispatch(
        h,
        "llm_" + provider + "_video",
        { prompt: "quiet river", ...opts },
        {},
        (args) => generate(args, submit),
        http,
      );
    const first = assert.rejects(invoke({}, true), /interrupted after submission/);
    await Promise.race([entered.promise, first.then(() => assert.fail("never submitted"))]);
    try {
      const replay = await invoke({ timeoutMs: 10000, durationSeconds: provider === "muse" ? 4 : 6 });
      assert.equal(replay.reused, true);
      assert.equal(replay.status, "running");
      assert.equal(replay.accountId, "a1");
      await assert.rejects(invoke({ account: "b2" }), /different account/);
    } finally {
      finish.resolve();
      await first;
    }
    h.update("a1", { enabled: false });
    const uncertain = await invoke();
    assert.equal(uncertain.status, "unknown");
    assert.equal(uncertain.reused, true);
    assert.equal(uncertain.accountId, "a1");
    assert.equal(calls, 1);
    await assert.rejects(invoke({ idempotencyKey: "intended-new-render" }), /interrupted after submission/);
    assert.equal(calls, 2);
    await assert.rejects(invoke({ prompt: "a different clip" }), /interrupted after submission/);
    assert.equal(calls, 3);
  });
}
