import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hub, supports } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";
import { acquire, BusyError, withCliUse } from "../src/hub/locks.js";
import { readSettings, saveDefaults } from "../src/hub/model-defaults.js";
import { dispatch } from "../src/hub/dispatch.js";

const provider = "codex";
const check = { provider, latest: true };
const request = { provider, confirm: true, expectedVersion: "1.0.0" };

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "hub-settings-"));
  const hub = new Hub(home),
    peer = new Hub(home);
  const calls = [];
  const waiting = [];
  const gate = () => {
    const hold = Promise.withResolvers();
    waiting.push(hold);
    return hold;
  };
  const mock = {
    installed: "1.0.0",
    latest: "1.1.0",
    canUpdate: true,
    async check(id, { latest }) {
      calls.push(["check", id, latest]);
      mock.checkStarted?.resolve();
      await mock.checkWait?.promise;
      return {
        installed: mock.installed,
        latest: latest ? mock.latest : null,
        updateAvailable: latest ? mock.latest !== mock.installed : null,
        canUpdate: mock.canUpdate,
        checkedAt: mock.checkedAt ?? Date.now(),
      };
    },
    async update(id, version) {
      calls.push(["update", id, version]);
      await mock.updateWait?.promise;
      if (mock.fail) throw Error("private-fixture");
      return {
        outcome: "updated",
        installed: mock.latest,
        latest: mock.latest,
        updateAvailable: false,
        checkedAt: Date.now(),
      };
    },
  };
  const server = await listen(hub, 0, {
    cliManager: mock,
    async loadCatalog(target, id, { refresh = false } = {}) {
      assert.equal(target, hub);
      calls.push(["catalog", id, refresh]);
      if (refresh) {
        mock.catalogStarted?.resolve();
        await mock.catalogWait?.promise;
      }
      return { source: refresh ? "fresh" : "cached", models: [{ id: "gpt-6.3-astra" }] };
    },
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    for (const hold of waiting) hold.resolve();
    await Promise.allSettled([...hub.activeRequests]);
    await new Promise((done) => server.close(done));
    peer.close();
    hub.close();
    await rm(home, { recursive: true, force: true });
  });
  async function call(route, data = { provider }, expected = 200, options = {}) {
    const response = await fetch(origin + "/api/" + route, {
      method: options.method ?? "POST",
      headers: { origin, "X-AI-Hub": "local-ui", "Content-Type": "application/json", ...options.headers },
      body: options.method === "GET" ? undefined : (options.raw ?? JSON.stringify(data)),
    });
    const result = await response.json();
    assert.equal(response.status, expected, route + " " + JSON.stringify(result));
    return result;
  }
  return { hub, peer, calls, mock, call, gate };
}

test("settings are feature- and provider-specific, durable across handles and revision-checked on reset", async (t) => {
  const { hub, peer, call, calls } = await fixture(t);
  const initial = await call("settings");
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.defaults, {});
  assert.equal(initial.catalog.source, "cached");
  assert.deepEqual(initial.features.map((x) => x.purpose).sort(), ["analysis", "audio", "chat", "image", "imageApi"]);
  assert.deepEqual(initial.features.find((x) => x.purpose === "imageApi").efforts, []);
  assert.ok(initial.features.find((x) => x.purpose === "analysis").efforts.includes("persistent"));
  const defaults = {
    chat: { model: "gpt-6.2-sol", effort: "high" },
    analysis: { model: "gpt-6.3-astra", effort: "persistent" },
    image: { effort: "medium" },
    imageApi: { model: "gpt-image-3.0-test" },
  };
  const first = saveDefaults(peer, { provider, expectedRevision: 0, defaults });
  assert.deepEqual(readSettings(hub, provider), first);
  assert.deepEqual(first.defaults, defaults);
  assert.deepEqual(readSettings(hub, "claude").defaults, {});
  await call("settings/save", { provider, defaults: {}, expectedRevision: 0 }, 409);
  assert.deepEqual((await call("settings")).defaults, defaults);
  const reset = await call("settings/save", { provider, defaults: { chat: {} }, expectedRevision: 1 });
  assert.equal(reset.revision, 2);
  assert.deepEqual(readSettings(peer, provider).defaults, {});
  assert.throws(() => saveDefaults(peer, { provider, expectedRevision: 1, defaults }), { status: 409 });
  assert.deepEqual(calls, [
    ["catalog", provider, false],
    ["catalog", provider, false],
  ]);
  assert.equal((await call("settings/models")).source, "fresh");
  assert.deepEqual(calls.at(-1), ["catalog", provider, true]);
});

test("each provider can persist independent supported features and effort-only choices", async (t) => {
  const { call, peer } = await fixture(t);
  for (const [id, defaults] of Object.entries({
    claude: { chat: { model: "claude-opus-5-6", effort: "max" } },
    antigravity: { chat: { model: "gemini-4-carbon-high", effort: "high" }, image: { effort: "xhigh" }, audio: { effort: "medium" } },
    grok: {
      chat: { model: "grok-4.7" },
      search: { effort: "high" },
      video: { model: "grok-4.6", effort: "xhigh" },
    },
    muse: { chat: { model: "muse-spark-1.2" }, video: { effort: "ultra" } },
  })) {
    const result = await call("settings/save", { provider: id, defaults, expectedRevision: 0 });
    assert.deepEqual(result.features.map((x) => x.purpose).sort(), Object.keys(defaults).sort());
    assert.deepEqual(readSettings(peer, id).defaults, defaults);
  }
});

test("Nano Banana uses its own Gemini coordinator and validates the agy catalog independently of chat", async (t) => {
  const { call, hub } = await fixture(t);
  const provider = "antigravity";
  for (const mode of ["system", "profile"]) assert.equal(supports({ provider, mode }, "image"), true);
  for (const mode of ["key", "archived"]) assert.equal(supports({ provider, mode }, "image"), false);
  const settings = await call("settings", { provider });
  assert.deepEqual(settings.features.find((f) => f.purpose === "image").inherited, {
    model: "gemini-4-neon",
  });
  for (const image of [
    { model: "claude-opus-5-5-high" },
    { model: "gemini-2.5-flash-image" },
    { model: "gemini-3-pro-image-preview" },
    { model: "gemini-4-carbon-xhigh" },
    { model: "gemini-4-neon-low", effort: "high" },
    { effort: "max" },
  ])
    await call("settings/save", { provider, defaults: { image }, expectedRevision: 0 }, 400);
  await call("settings/save", { provider, defaults: { imageApi: {} }, expectedRevision: 0 }, 400);
  hub.db
    .prepare("INSERT INTO model_catalog VALUES (?,?)")
    .run(
      provider,
      JSON.stringify({ checkedAt: Date.now(), models: [{ id: "gemini-4-neon-low", efforts: ["low"] }] }),
    );
  await call(
    "settings/save",
    { provider, defaults: { image: { effort: "high" } }, expectedRevision: 0 },
    400,
  );
  const defaults = { chat: { model: "claude-opus-5-5-high" }, image: { effort: "low" } };
  const saved = await call("settings/save", { provider, defaults, expectedRevision: 0 });
  assert.deepEqual(saved.defaults, defaults);
  assert.deepEqual(readSettings(hub, "codex").defaults, {});
});

test("audio choices use the refreshed catalog and exclude minimal reasoning", async (t) => {
  const { hub } = await fixture(t);
  for (const [provider, model, efforts] of [
    ["antigravity", "gemini-4-neon-high", ["high"]],
    ["codex", "gpt-6.3-astra", ["minimal", "high"]],
  ]) {
    hub.db.prepare("INSERT INTO model_catalog VALUES (?,?)").run(
      provider, JSON.stringify({ checkedAt: Date.now(), models: [{ id: model, efforts }] }),
    );
    const { features, revision } = readSettings(hub, provider);
    const choices = features.find((f) => f.purpose === "audio").efforts;
    assert.deepEqual(choices, ["high"]);
    saveDefaults(hub, { provider, defaults: { audio: { effort: choices[0] } }, expectedRevision: revision });
  }
});

test("saved choices follow the CLI's refreshed effort set across processes", async (t) => {
  const { call, peer } = await fixture(t);
  peer.db.prepare("INSERT INTO model_catalog VALUES (?,?)").run(
    "codex",
    JSON.stringify({
      checkedAt: Date.now(),
      models: [{ id: "gpt-5.5", efforts: ["medium", "max"] }],
    }),
  );
  const defaults = { chat: { model: "gpt-5.5", effort: "max" } };
  await call("settings/save", { provider, defaults, expectedRevision: 0 });
  await call(
    "settings/save",
    { provider, defaults: { chat: { model: "gpt-5.5", effort: "high" } }, expectedRevision: 1 },
    400,
  );
  assert.deepEqual(readSettings(peer, provider).defaults, defaults);
});

test("a partial default must be compatible with the inherited model or effort", async (t) => {
  const { call } = await fixture(t);
  const settings = {
    LLM_ROUTER_MCP_ANTIGRAVITY_MODEL: "gemini-future-high",
    LLM_ROUTER_MCP_CODEX_EFFORT: "ultra",
  };
  for (const [k, v] of Object.entries(settings)) {
    const previous = process.env[k];
    t.after(() => {
      if (previous === undefined) delete process.env[k];
      else process.env[k] = previous;
    });
    process.env[k] = v;
  }
  await call(
    "settings/save",
    { provider: "antigravity", defaults: { chat: { effort: "low" } }, expectedRevision: 0 },
    400,
  );
  await call(
    "settings/save",
    { provider, defaults: { chat: { model: "gpt-5.5" } }, expectedRevision: 0 },
    400,
  );
  await call("settings/save", {
    provider,
    defaults: { chat: { model: "gpt-5.5", effort: "high" } },
    expectedRevision: 0,
  });
  await call("settings/save", {
    provider: "antigravity",
    defaults: { chat: { model: "gemini-4-carbon-low" } },
    expectedRevision: 0,
  });
});

test("invalid model, effort, provider and feature combinations cannot partially replace existing defaults", async (t) => {
  const { hub, call } = await fixture(t);
  const initial = { chat: { effort: "high" } };
  saveDefaults(hub, { provider, expectedRevision: 0, defaults: initial });
  for (const defaults of [
    { chat: { model: "--flag" } },
    { chat: { model: "gpt-6.3-astra", effort: "minimal" } },
    { chat: { model: "gpt-6.2-sol", effort: "persistent" } },
    { chat: { model: "gpt-image-2" } },
    { image: { model: "gpt-image-2.6-flare" } },
    { imageApi: { model: "chatgpt-image-latest" } },
    { imageApi: { model: "gpt-image-2", effort: "high" } },
    { imageApi: { model: "gpt-6.3-astra" } },
    { analysis: { model: "gpt-6.2-sol" } },
    { analysis: { effort: "minimal" } },
    { analysis: { effort: "wrong" } },
    { chat: { model: "ok" }, video: { model: "grok-4.7" } },
    { search: {} },
    { chat: { command: "invalid" } },
    { unknown: {} },
    { chat: null },
    [],
  ]) {
    await call("settings/save", { provider, defaults, expectedRevision: 1 }, 400);
  }
  for (const [id, defaults] of [
    ["antigravity", { chat: { model: "gemini-4-carbon-high", effort: "low" } }],
    ["antigravity", { chat: { model: "gemini-4-carbon-xhigh" } }],
    ["grok", { chat: { model: "grok-4.5", effort: "xhigh" } }],
    ["claude", { imageApi: { model: "gpt-image-2" } }],
    ["muse", { search: { model: "grok-4.7" } }],
  ])
    await call("settings/save", { provider: id, defaults, expectedRevision: 0 }, 400);
  const saved = readSettings(hub, provider);
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.defaults, initial);
});

test("maintenance is POST-only with local UI request guards, strict inputs and no arbitrary commands", async (t) => {
  const { call, calls, hub } = await fixture(t);
  for (const route of [
    "settings",
    "settings/save",
    "settings/models",
    "cli/check",
    "cli/status",
    "cli/update",
  ]) {
    await call(route, request, 405, { method: "GET" });
    await call(route, request, 403, { headers: { origin: "https://elsewhere.invalid" } });
    await call(route, request, 401, { headers: { "X-AI-Hub": "" } });
    await call(route, request, 403, { headers: { "Sec-Fetch-Site": "cross-site" } });
    await call(route, request, 400, { raw: "{" });
    await call(route, { ...request, command: "internal-only" }, 400);
  }
  for (const id of ["constructor", "__proto__", "codex --version", ["codex"], null])
    await call("cli/check", { provider: id }, 400);
  await call("cli/check", { provider, latest: "true" }, 400);
  await call("cli/unknown", {}, 404);
  hub.draining = true;
  await call("cli/check", check, 409);
  await call("settings/models", { provider }, 409);
  assert.deepEqual(calls, []);
});

test("a local rescan keeps the last release check until the installed version changes", async (t) => {
  const { call, mock, calls } = await fixture(t);
  mock.checkedAt = Date.now() - 120000;
  const original = await call("cli/check", check);
  assert.equal(original.info.updateAvailable, true);
  assert.deepEqual(await call("cli/check"), original);
  assert.equal(calls.length, 2);
  mock.installed = "1.1.0";
  const changed = await call("cli/check");
  assert.equal(changed.info.latest, null);
  assert.equal(changed.info.installed, "1.1.0");
  await call("cli/update", request, 409);
});

test("CLI updates require consent and an exact currently upgradable version", async (t) => {
  const { call, calls, mock } = await fixture(t);
  assert.equal((await call("cli/status")).state, "idle");
  await call("cli/update", request, 409);
  await call("cli/check");
  await call("cli/update", request, 409);
  mock.latest = mock.installed;
  await call("cli/check", check);
  await call("cli/update", request, 409);
  mock.latest = "1.1.0";
  mock.canUpdate = false;
  await call("cli/check", check);
  await call("cli/update", request, 409);
  mock.canUpdate = true;
  const info = (await call("cli/check", check)).info;
  assert.equal(info.updateAvailable, true);
  await call("cli/update", { ...request, expectedVersion: "0.9.0" }, 409);
  for (const invalid of [
    { ...request, confirm: false },
    { ...request, confirm: undefined },
    { ...request, command: "custom" },
    { provider, confirm: true },
  ])
    await call("cli/update", invalid, 400);
  assert.equal(calls.filter(([op]) => op === "update").length, 0);
  assert.equal((await call("cli/update", request)).state, "updating");
  assert.deepEqual(calls.at(-1), ["update", provider, info.installed]);
  const status = await call("cli/status");
  assert.equal(status.state, "finished");
  assert.equal(status.previous, info.installed);
  assert.equal(status.info.installed, mock.latest);
  await call("cli/update", request, 409);
});

test("an outstanding CLI recheck invalidates the previously displayed update action", async (t) => {
  const { call, calls, gate, mock, peer } = await fixture(t);
  await call("cli/check", check);
  mock.checkStarted = gate();
  mock.checkWait = gate();
  mock.installed = mock.latest;
  const pending = call("cli/check", check);
  await Promise.race([mock.checkStarted.promise, pending]);
  try {
    assert.equal(acquire(peer, "cli-update:codex"), null);
    await call("cli/update", request, 409);
  } finally {
    mock.checkWait.resolve();
  }
  assert.equal((await pending).info.updateAvailable, false);
  await call("cli/update", request, 409);
  assert.equal(calls.filter(([op]) => op === "update").length, 0);
});

test("updates defer to concurrent authentication, account use, session, and model lookup across database handles", async (t) => {
  const { call, calls, peer, mock, gate } = await fixture(t);
  peer.add({ id: "primary", provider });
  await call("cli/check", check);
  for (const key of [
    "use:primary:other",
    "auth:primary",
    "session:codex:terminal",
    "probe:primary",
    "media:primary",
  ]) {
    const release = acquire(peer, key);
    assert.ok(release);
    try {
      await call("cli/update", request, 409);
    } finally {
      release();
    }
  }
  await withCliUse(peer, provider, () => call("cli/update", request, 409));
  mock.catalogWait = gate();
  mock.catalogStarted = gate();
  const refresh = call("settings/models");
  await Promise.race([mock.catalogStarted.promise, refresh]);
  try {
    await call("cli/update", request, 409);
  } finally {
    mock.catalogWait.resolve();
  }
  await refresh;
  assert.ok(!calls.some(([op]) => op === "update"));
  await withCliUse(peer, "claude", () => call("cli/update", request));
  assert.equal((await call("cli/status")).state, "finished");
});

test("a server-owned update survives the closed request and blocks paid fallback before routing", async (t) => {
  const { call, hub, peer, mock, calls, gate } = await fixture(t);
  peer.add({ id: "login", provider });
  peer.add({ id: "paid", provider, mode: "key", keyRef: "HUB_KEY_SETTINGS_TEST" });
  peer.setRoute({ provider, purpose: "image", order: ["login", "paid"] });
  await call("cli/check", check);
  mock.updateWait = gate();
  await call("cli/update", request, 200, { headers: { connection: "close" } });
  assert.equal((await call("cli/status")).state, "updating");
  assert.equal((await call("cli/check", check)).state, "updating");
  await call("cli/update", request, 409);
  await call("settings/models", { provider }, 409);
  assert.equal(calls.filter(([op]) => op === "update").length, 1);
  assert.equal(hub.activeRequests.size, 1);
  assert.ok(peer.snapshot().running > 0);
  assert.equal(acquire(peer, "auth:login"), null);
  assert.equal(acquire(peer, "cli-update:codex"), null);
  const candidates = t.mock.method(peer, "candidates", () => {
    throw Error("must not route");
  });
  const submit = t.mock.fn();
  await assert.rejects(
    dispatch(
      peer,
      "image_generate",
      {
        prompt: "test only",
        idempotencyKey: "blocked-before-routing",
      },
      {},
      submit,
    ),
    BusyError,
  );
  assert.equal(candidates.mock.callCount(), 0);
  assert.equal(submit.mock.callCount(), 0);
  await assert.rejects(
    withCliUse(peer, provider, async () => {}),
    BusyError,
  );
  await withCliUse(peer, "claude", async () => {});
  mock.updateWait.resolve();
  await Promise.all([...hub.activeRequests]);
  assert.equal((await call("cli/status")).state, "finished");
  assert.equal(peer.snapshot().running, 0);
  await withCliUse(peer, provider, async () => {});
});

test("updater failure releases the shared lease, hides raw errors, and requires a new check", async (t) => {
  const { call, calls, peer, mock } = await fixture(t);
  mock.fail = true;
  await call("cli/check", check);
  await call("cli/update", request);
  const failure = await call("cli/status");
  assert.equal(failure.state, "failed");
  assert.doesNotMatch(JSON.stringify(failure), /private-fixture/);
  await call("cli/update", request, 409);
  await withCliUse(peer, provider, async () => {});
  mock.fail = false;
  await call("cli/check", check);
  await call("cli/update", request);
  assert.equal((await call("cli/status")).state, "finished");
  assert.equal(calls.filter(([op]) => op === "update").length, 2);
});
