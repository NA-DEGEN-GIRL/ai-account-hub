import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { probeUnderLock, route } from "../src/hub/accounts.js";
import { withAccount } from "../src/hub/context.js";
import { fingerprint, lookupJob, performJob } from "../src/hub/jobs.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";

const provider = "codex";
const purpose = "analysis";
const model = "gpt-6.3-astra";
async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "hub-analysis-routing-"));
  const hub = new Hub(home);
  t.after(async () => {
    hub.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  hub.add({ provider, id: "api", mode: "key", keyRef: "HUB_KEY_TEST", priority: 1 });
  return hub;
}

function upgrade(hub, order) {
  hub.db.prepare("INSERT OR REPLACE INTO route VALUES(?,?,?)").run(provider, purpose, JSON.stringify(order));
  new Hub(hub.home).close();
}

test("analysis cannot probe or route to keys, including on a key-only host", async (t) => {
  const hub = await fixture(t);
  assert.equal(hub.defaultBilling(provider).analysis, null);
  assert.throws(() => hub.candidates(provider, purpose), /requires a Codex login/);
  assert.throws(() => hub.candidates(provider, purpose, "api"), /requires a Codex login/);
  assert.throws(() => hub.setRoute({ provider, purpose, order: ["api"] }), /Incompatible/);
  assert.equal(await probeUnderLock(hub, hub.get("api"), purpose), "login-required");
  assert.equal(hub.get("api").status, "unchecked");
  assert.equal(hub.candidates(provider, "image")[0].id, "api");
  hub.add({ provider, id: "login", enabled: false });
  assert.throws(() => hub.candidates(provider, purpose), /No enabled/);
});

test("upgrading mixed analysis routes preserves login order, disabled entries and fallback boundaries", async (t) => {
  const hub = await fixture(t);
  hub.add({ provider, id: "outside" });
  hub.add({ provider, id: "first", mode: "system" });
  hub.add({ provider, id: "second" });
  hub.add({ provider, id: "disabled", enabled: false });
  const image = { provider, purpose: "image", order: ["api", "outside"] };
  hub.setRoute(image);
  upgrade(hub, ["second", "api", "disabled", "first"]);
  assert.deepEqual(hub.snapshot().routes, [
    { provider, purpose, order: ["second", "disabled", "first"] },
    image,
  ]);
  const checked = [];
  const check = async (_, a) => {
    checked.push(a.id);
    return a.id === "second" ? "plugin-missing" : "ready";
  };
  assert.equal(await route(hub, { provider, purpose, check }, (a) => a.id), "first");
  assert.deepEqual(checked, ["second", "first"]);
  hub.update("first", { enabled: false });
  await assert.rejects(
    route(hub, { provider, purpose, check }, () => assert.fail()),
    /plugin-missing/,
  );
  assert.deepEqual(checked, ["second", "first", "second"]);
});

test("a key-only manual order stays excluded after upgrade and new registrations until explicitly reset", async (t) => {
  const hub = await fixture(t);
  hub.add({ provider, id: "outside" });
  upgrade(hub, ["api"]);
  hub.add({ provider, id: "new" });
  new Hub(hub.home).close();
  assert.deepEqual(hub.routes(), [{ provider, purpose, order: [] }]);
  assert.throws(() => hub.candidates(provider, purpose), /excluded.*Add a Codex login.*automatic/);
  assert.throws(() => hub.candidates(provider, purpose, "api"), /requires a Codex login/);
  assert.equal(hub.candidates(provider, purpose, "outside")[0].id, "outside");
  hub.setRoute({ provider, purpose, order: [] });
  assert.deepEqual(
    hub.candidates(provider, purpose).map((a) => a.id),
    ["new", "outside"],
  );
});

test("analysis_status and matching replays still return historical API reports without a new submission", async (t) => {
  const hub = await fixture(t);
  hub.setNames("api", { callId: "old-name" });
  const videoPath = path.join(hub.exchange, "clip.mp4");
  await writeFile(videoPath, "fake clip");
  const { size, mtimeMs, ino } = await stat(videoPath);
  const idempotencyKey = "previous-job";
  const hash = fingerprint({
    metadata: [[videoPath, size, mtimeMs, ino]],
    mode: "summary",
    audio: false,
    model,
  });
  const result = {
    provider,
    model,
    mode: "summary",
    source: "openai.responses.video_read",
    answer: "Saved.",
  };
  const first = await withAccount(
    hub,
    hub.get("api"),
    () => performJob(purpose, idempotencyKey, hash, 1000, async () => result),
    { localOnly: true },
  );
  upgrade(hub, ["api"]);
  hub.update("api", { enabled: false });
  const server = createServer(hub);
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "video-test", version: "1" });
  await server.connect(right);
  await client.connect(left);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const expected = { ...first, accountId: "old-name" };
  assert.deepEqual(lookupJob(hub, purpose, { idempotencyKey }), first);
  assert.deepEqual(await call("analysis_status", { nonce: first.nonce }), expected);
  assert.deepEqual(await call("analysis_status", { idempotencyKey }), expected);
  const replay = await call("video_understand", { videoPath, model, idempotencyKey, account: "old-name" });
  assert.deepEqual(replay, { ...expected, reused: true });
  assert.equal(hub.db.prepare("SELECT count(*) n FROM job").get().n, 1);
});
