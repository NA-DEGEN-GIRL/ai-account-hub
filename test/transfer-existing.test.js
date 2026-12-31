import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { Hub } from "../src/hub/store.js";
import { managePrivateKey, resolveApiKey } from "../src/hub/private-keys.js";
import { readDefaults, saveDefaults } from "../src/hub/model-defaults.js";
import {
  inventory,
  preview,
  prepareSettings,
  receiveSettings,
  requestSchema,
  finishPull,
} from "../src/hub/transfer.js";
import { exchange, serveTransfer } from "../src/hub/transfer-ssh.js";
import { acquire } from "../src/hub/locks.js";
import { exportSettings, importSettings, summarizeSettings } from "../src/hub/transfer-existing.js";

const destination = { host: "hub-test", port: 4766 },
  provider = "codex";
const key = "fake-settings-only-video-key";
const choices = {
  chat: { model: "gpt-6.3-astra", effort: "high" },
  imageApi: { model: "gpt-image-2" },
  analysis: { model: "gpt-6.3-astra", effort: "low" },
};
const settings = (stamp, overrides = {}) => ({
  action: "settings",
  direction: "push",
  providers: [provider],
  routes: true,
  defaults: true,
  stamp,
  ...overrides,
});
function login(hub, id, subject, mail = subject) {
  hub.add({ id, provider, alias: "Private label " + id });
  const dir = path.join(hub.profiles, id, ".codex");
  mkdirSync(dir);
  const payload = Buffer.from(JSON.stringify({ email: mail + "@example.test", sub: subject })).toString(
    "base64url",
  );
  const file = path.join(dir, "auth.json");
  writeFileSync(
    file,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        account_id: "identity-" + subject,
        id_token: "a." + payload + ".b",
        access_token: "fake-access-token",
        refresh_token: "fake-refresh-token",
      },
    }),
  );
  return file;
}
async function pair(t, withAccounts = true) {
  const root = mkdtempSync(path.join(tmpdir(), "hub-existing-"));
  const pc = new Hub(path.join(root, "pc")),
    server = new Hub(path.join(root, "server"));
  t.after(() => {
    pc.close();
    server.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 4 });
  });
  if (withAccounts) {
    login(pc, "a", "one");
    login(pc, "b", "two");
    login(server, "aa", "two");
    login(server, "bb", "one");
    pc.setNames("a", { callId: "local-display" });
    server.setNames("bb", { callId: "server-display" });
    for (const [hub, id] of [
      [pc, "local-key"],
      [server, "remote-key"],
    ])
      await managePrivateKey(hub, "add", {
        id,
        provider,
        mode: "key",
        key,
        priority: 700,
      });
    server.update("remote-key", { enabled: false });
  }
  const run = async (request, modern = true) => {
    const input = new PassThrough(),
      output = new PassThrough();
    try {
      const [result] = await Promise.all([
        exchange(pc, { ...destination, request }, output, input),
        serveTransfer(server, input, output, process.env, modern),
      ]);
      return result;
    } finally {
      input.destroy();
      output.destroy();
    }
  };
  const plan = async (overrides = {}) => {
    const source = await inventory(pc, true),
      target = await inventory(server);
    const view = preview(source, target, destination),
      request = settings(view.stamp, overrides);
    return {
      source,
      target,
      view,
      request,
      packet: () => prepareSettings(pc, source, target, destination, request),
    };
  };
  return { pc, server, run, plan };
}
function noSecrets(value) {
  assert.doesNotMatch(
    JSON.stringify(value),
    /fake-|@example|Private label|HUB_KEY_|identity-|local-display|server-display|remote-key|local-key|credentials|apiKeys|access_token/,
  );
}
function upgradeAnalysisRoute(hub, order) {
  hub.db
    .prepare("INSERT OR REPLACE INTO route VALUES(?,?,?)")
    .run(provider, "analysis", JSON.stringify(order));
  new Hub(hub.home).close();
}
test("matched agy logins transfer a distinct Nano Banana order and Gemini defaults", async (t) => {
  const { pc, server } = await pair(t, false);
  const provider = "antigravity";
  const inv = (hub, prefix) => ({
    accounts: ["profile", "system"].map((mode, i) => ({
      ...hub.add({ provider, id: prefix + i, mode }),
      settingsId: String(i).repeat(64),
      key: String(i + 2).repeat(64),
    })),
  });
  const source = inv(pc, "win");
  const target = inv(server, "linux");
  const image = { model: "gemini-4-carbon-high", effort: "high" };
  const selection = settings("a".repeat(64), { providers: [provider] });
  pc.setRoute({ provider, purpose: "image", order: ["win1", "win0"] });
  saveDefaults(pc, { provider, defaults: { image }, expectedRevision: 0 });
  const wire = exportSettings(pc, source, selection);
  const counts = importSettings(server, target, selection, wire, summarizeSettings(pc));
  assert.deepEqual(counts, { results: [], routes: 3, defaults: 1, skipped: 0 });
  assert.deepEqual(readDefaults(server, provider), { image });
  const order = (purpose) => server.candidates(provider, purpose).map((a) => a.id);
  assert.deepEqual(order("chat"), ["linux0", "linux1"]);
  assert.deepEqual(order("image"), ["linux1", "linux0"]);
  server.update("linux1", { enabled: false });
  assert.deepEqual(order("image"), ["linux0"]);
  server.add({ provider: "codex", id: "openai" });
  assert.throws(() => server.setRoute({ provider, purpose: "image", order: ["openai"] }), /Incompatible/);
  server.setRoute({ provider, purpose: "image", order: [], excludeAll: true });
  assert.throws(() => order("image"), /excluded/);
});

test("matched settings remap login and key IDs, upgraded analysis routes, exclusions and defaults without copying accounts", async (t) => {
  const { pc, server, plan, run } = await pair(t);
  upgradeAnalysisRoute(pc, ["b", "local-key", "a"]);
  pc.setRoute({ provider, purpose: "chat", order: ["a", "local-key", "b"] });
  pc.setRoute({ provider, purpose: "image", order: [], excludeAll: true });
  saveDefaults(pc, { provider, defaults: choices, expectedRevision: 0 });
  const before = server.list();
  const p = await run({ action: "preview" });
  assert.ok(p.rows.every((row) => row.status === "duplicate"));
  assert.deepEqual(p.settings, [
    {
      provider,
      accounts: 3,
      matched: true,
      local: { routes: 5, defaults: 3, paid: true },
      remote: { routes: 5, defaults: 0, paid: false },
    },
  ]);
  const report = await run(settings(p.stamp));
  assert.deepEqual(report, { results: [], routes: 5, defaults: 3, skipped: 0 });
  assert.deepEqual(server.routes(), [
    { provider, purpose: "analysis", order: ["aa", "bb"] },
    { provider, purpose: "audio", order: ["bb", "aa"] },
    { provider, purpose: "chat", order: ["bb", "remote-key", "aa"] },
    { provider, purpose: "image", order: [] },
    { provider, purpose: "sound", order: ["bb", "aa"] },
  ]);
  assert.deepEqual(server.list(), before);
  assert.deepEqual(
    server.candidates(provider, "analysis").map((a) => a.id),
    ["aa", "bb"],
  );
  assert.equal(resolveApiKey(server, server.get("remote-key")), key);
  assert.deepEqual(readDefaults(server, provider), choices);
  noSecrets([await (await plan()).packet(), report, p.settings]);
});
test("automatic paid routes cannot strand a working destination on disabled keys", async (t) => {
  const { pc, server, run } = await pair(t);
  pc.update("local-key", { priority: 1 });
  assert.equal(pc.candidates(provider, "chat")[0].id, "local-key");
  const before = server.candidates(provider, "chat").map((a) => a.id);
  const p = await run({ action: "preview" });
  const report = await run(settings(p.stamp, { defaults: false }));
  assert.equal(report.skipped, 2);
  for (const purpose of ["chat", "image"]) {
    assert.deepEqual(server.candidates(provider, purpose).map((a) => a.id), before);
    assert.equal(server.routes().some((r) => r.purpose === purpose), false);
  }
  assert.equal(server.get("remote-key").enabled, false);
});

test("a disabled source login does not exclude the matching enabled destination login", async (t) => {
  const { pc, server, run } = await pair(t);
  pc.update("a", { enabled: false });
  pc.update("b", { enabled: false });
  const p = await run({ action: "preview" });
  await run(settings(p.stamp, { defaults: false }));
  assert.deepEqual(
    server.candidates(provider, "analysis").map((a) => a.id),
    ["bb", "aa"],
  );
  assert.equal(pc.get("a").enabled, false);
  assert.equal(server.get("bb").enabled, true);
});
test("disabled key-only source preserves key order but never adds keys to automatic analysis", async (t) => {
  const { pc, server, run } = await pair(t, false);
  for (const hub of [pc, server])
    await managePrivateKey(hub, "add", {
      provider,
      id: "api",
      mode: "key",
      key,
    });
  pc.update("api", { enabled: false });
  const p = await run({ action: "preview" });
  assert.equal(p.settings[0].local.paid, true);
  await run(settings(p.stamp, { defaults: false }));
  assert.deepEqual(server.routes(), []);
  assert.equal(server.candidates(provider, "chat")[0].id, "api");
  assert.throws(() => server.candidates(provider, "analysis"), /requires a Codex login/);
});
for (const direction of ["push", "pull"]) {
  test(direction + " preserves Grok video fallback consent when automatic key priorities differ", async (t) => {
    const { pc, server, run } = await pair(t, false);
    const [source, dest] = direction === "push" ? [pc, server] : [server, pc];
    const provider = "grok";
    const order = ["first", "second"];
    for (const hub of [source, dest])
      for (const [index, id] of order.entries())
        await managePrivateKey(hub, "add", {
          id,
          provider,
          mode: "key",
          key: key + "-" + id,
          priority: hub === source ? index : 1 - index,
        });
    const copy = async () => {
      const { stamp } = await run({ action: "preview" });
      return run(settings(stamp, { direction, providers: [provider], defaults: false }));
    };
    const fallback = () => dest.candidates(provider, "video", undefined, { grokFallback: true });
    assert.throws(fallback, /explicit Grok/);
    assert.deepEqual(await copy(), { results: [], routes: 2, defaults: 0, skipped: 1 });
    assert.throws(fallback, /explicit Grok/);
    assert.deepEqual(dest.routes(), ["chat", "search"].map((purpose) => ({ provider, purpose, order })));
    assert.deepEqual(dest.candidates(provider, "video").map((a) => a.id), [...order].reverse());

    source.setRoute({ provider, purpose: "video", order });
    assert.equal((await copy()).skipped, 0);
    assert.deepEqual(fallback().map((a) => a.id), order);

    source.setRoute({ provider, purpose: "video", order: [] });
    dest.update("second", { priority: 2 });
    assert.equal((await copy()).skipped, 0);
    assert.throws(fallback, /explicit Grok/);
  });
}
test("a long automatic order never hides paid routes and only skips oversized manual conversions", async (t) => {
  const { pc } = await pair(t, false);
  for (let i = 0; i < 129; i++) pc.add({ id: "user" + i, provider });
  pc.add({
    id: "api",
    provider,
    mode: "key",
    keyRef: "HUB_KEY_TEST",
    priority: 999,
  });
  pc.setRoute({ provider, purpose: "chat", order: ["api"] });
  const accounts = pc.list().map((a, i) => ({
    ...a,
    key: "identity-" + i,
    settingsId: String(i).padStart(64, "0"),
  }));
  const inv = { accounts };
  const choice = { providers: [provider], routes: true, defaults: false };
  const [summary] = summarizeSettings(pc);
  assert.equal(summary.routes, 5);
  assert.equal(summary.paid, true);
  const data = exportSettings(pc, inv, choice);
  data[0].routes.find((r) => r.purpose === "image").order.reverse();
  const result = importSettings(pc, inv, choice, data);
  assert.equal(result.routes, 4);
  assert.equal(result.skipped, 1);
  assert.deepEqual(pc.routes(), [{ provider, purpose: "chat", order: ["api"] }]);
});
test("empty automatic analysis order removes an existing paid route without enabling keys in either direction", async (t) => {
  const { pc, server, run } = await pair(t, false);
  for (const hub of [pc, server])
    await managePrivateKey(hub, "add", {
      provider,
      id: "api",
      mode: "key",
      key,
    });
  for (const direction of ["push", "pull"]) {
    const dest = direction === "push" ? server : pc;
    upgradeAnalysisRoute(dest, ["api"]);
    assert.deepEqual(dest.routes(), [{ provider, purpose: "analysis", order: [] }]);
    const p = await run({ action: "preview" });
    assert.equal((await run(settings(p.stamp, { direction }))).routes, 5);
    assert.deepEqual(dest.routes(), []);
    assert.throws(() => dest.candidates(provider, "analysis"), /requires a Codex login/);
  }
});
test("a legacy key-only analysis order transfers as an exclusion even with other logins available", async (t) => {
  const { pc, server, run } = await pair(t);
  upgradeAnalysisRoute(pc, ["local-key"]);
  const p = await run({ action: "preview" });
  assert.equal(p.settings[0].local.paid, false);
  await run(settings(p.stamp, { defaults: false }));
  assert.deepEqual(server.routes().find((r) => r.purpose === "analysis").order, []);
  assert.throws(() => server.candidates(provider, "analysis"), /excluded/);
});
for (const direction of ["push", "pull"])
  test(
    "an older sender's manual analysis order migrates alongside other settings on " + direction,
    async (t) => {
      const { pc, server, run } = await pair(t);
      const [from, to, keyId, first, last, expected] =
        direction === "push"
          ? [pc, server, "local-key", "b", "a", ["aa", "bb"]]
          : [server, pc, "remote-key", "bb", "aa", ["a", "b"]];
      from.setRoute({ provider, purpose: "chat", order: [last, first] });
      saveDefaults(from, { provider, defaults: choices, expectedRevision: 0 });
      for (const order of [[first, keyId, last], [keyId]]) {
        // Emulate an already running 0.9.3 peer, before its local DB upgrade.
        from.db
          .prepare("INSERT OR REPLACE INTO route VALUES(?,?,?)")
          .run(provider, "analysis", JSON.stringify(order));
        const preview = await run({ action: "preview" });
        const report = await run(settings(preview.stamp, { direction }));
        assert.equal(report.skipped, 0);
        const route = (purpose) => to.routes().find((r) => r.purpose === purpose).order;
        assert.deepEqual(route("analysis"), order.length === 1 ? [] : expected);
        assert.deepEqual(route("chat"), [...expected].reverse());
        assert.deepEqual(readDefaults(to, provider), choices);
      }
    },
  );

test("an invalid automatic key route cannot partially change settings", async (t) => {
  const { server, plan } = await pair(t);
  server.setRoute({ provider, purpose: "chat", order: ["aa"] });
  const p = await plan();
  const wire = await p.packet();
  const keyId = p.source.accounts.find((a) => a.mode === "key").settingsId;
  wire.data[0].routes.find((r) => r.purpose === "analysis").order.push(keyId);
  await assert.rejects(receiveSettings(server, p.target, wire), /changed/);
  assert.deepEqual(server.routes(), [{ provider, purpose: "chat", order: ["aa"] }]);
});
test("pull selects routes and defaults independently, merges saved purposes, and leaves source unchanged", async (t) => {
  const { pc, server, run } = await pair(t);
  server.setRoute({ provider, purpose: "image", order: ["remote-key", "bb"] });
  saveDefaults(server, {
    provider,
    defaults: { analysis: choices.analysis },
    expectedRevision: 0,
  });
  saveDefaults(pc, {
    provider,
    defaults: { chat: choices.chat },
    expectedRevision: 0,
  });
  const before = server.routes();
  const pull = async (options) =>
    run(
      settings((await run({ action: "preview" })).stamp, {
        direction: "pull",
        ...options,
      }),
    );
  assert.deepEqual(await pull({ routes: false }), {
    results: [],
    routes: 0,
    defaults: 1,
    skipped: 0,
  });
  assert.deepEqual(pc.routes(), []);
  assert.deepEqual(readDefaults(pc, provider), {
    chat: choices.chat,
    analysis: choices.analysis,
  });
  assert.equal((await pull({ defaults: false })).routes, 5);
  assert.deepEqual(pc.routes().find((r) => r.purpose === "image").order, ["local-key", "a"]);
  assert.deepEqual(server.routes(), before);
  assert.equal(server.get("remote-key").enabled, false);
  assert.equal(pc.get("local-key").enabled, true);
});
test("wrong subject despite matching email, extra accounts, repeated keys, and pending logins cannot authorize settings", async (t) => {
  const { pc, server, plan } = await pair(t, false);
  login(pc, "one", "one");
  login(server, "one", "another", "one");
  const p = await plan();
  assert.equal(p.view.rows[0].status, "duplicate");
  assert.equal(p.view.settings[0].matched, false);
  await assert.rejects(p.packet, /changed/);
  login(server, "extra", "one");
  await assert.rejects((await plan()).packet, /changed/);
  for (const hub of [pc, server]) {
    for (const id of ["k1", "k2"])
      await managePrivateKey(hub, "add", {
        id,
        provider: "grok",
        mode: "key",
        key,
      });
    hub.add({ provider: "muse", id: "pending" });
  }
  const g = await plan({ providers: ["grok"] });
  assert.ok(g.view.settings.every((s) => !s.matched));
  await assert.rejects(g.packet, /changed/);
});
test("providers without a stable subject require both verified active email and same call ID", async (t) => {
  const { pc, server, plan } = await pair(t, false);
  for (const hub of [pc, server]) {
    hub.add({ id: "named", provider: "muse" });
    const folder = path.join(hub.profiles, "named", ".config", "muse");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      path.join(folder, "auth.json"),
      JSON.stringify({
        providers: {
          meta: { access_token: "fake-login", user_email: "only@example.test" },
        },
      }),
    );
  }
  const p = await plan({ providers: ["muse"] });
  assert.equal(p.view.settings[0].matched, true);
  const packet = await p.packet();
  const file = path.join(server.profiles, "named", ".config", "muse", "auth.json");
  const old = readFileSync(file, "utf8");
  writeFileSync(file, old.replace("only@example", "changed@example"));
  await assert.rejects(receiveSettings(server, p.target, packet), /changed/);
  writeFileSync(file, old);
  server.setNames("named", { callId: "other" });
  assert.equal((await plan()).view.settings[0].matched, false);
});
test("settings only accepts a non-empty explicit selection, old receivers still preview accounts", async (t) => {
  const { run } = await pair(t);
  const p = await run({ action: "preview" }, false);
  assert.equal(p.settings, undefined);
  assert.equal(p.rows.length, 3);
  for (const patch of [
    { routes: false, defaults: false },
    { providers: [] },
    { providers: [provider, provider] },
    { credentials: true },
    { ids: ["a"] },
    { direction: "other" },
  ])
    assert.equal(requestSchema.safeParse(settings(p.stamp, patch)).success, false);
  await assert.rejects(run(settings(p.stamp), false), /update/);
});
test("stale settings, changed credentials, disabled switches and active auth block writes", async (t) => {
  const { pc, server, plan } = await pair(t);
  let p = await plan();
  const request = await p.packet();
  server.setRoute({ provider, purpose: "chat", order: ["aa"] });
  await assert.rejects(receiveSettings(server, p.target, request), /changed/);
  p = await plan();
  pc.update("a", { enabled: false });
  await assert.rejects(p.packet, /changed/);
  p = await plan();
  const unlock = acquire(server, "auth:bb");
  try {
    await assert.rejects(receiveSettings(server, p.target, await p.packet()), /busy/);
  } finally {
    unlock();
  }
  const file = path.join(server.profiles, "bb", ".codex", "auth.json");
  writeFileSync(file, readFileSync(file, "utf8").replace("identity-one", "changed"));
  await assert.rejects(receiveSettings(server, p.target, await p.packet()), /changed/);
  assert.deepEqual(server.routes(), [{ provider, purpose: "chat", order: ["aa"] }]);
  assert.equal(server.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});
test("unmapped identities, extra data and stale pull results roll back every write", async (t) => {
  const { pc, server, plan } = await pair(t);
  server.setRoute({ provider, purpose: "chat", order: [], excludeAll: true });
  const p = await plan({ defaults: false });
  const wire = await p.packet();
  wire.data[0].routes.at(-1).order[0] = "0".repeat(64);
  await assert.rejects(receiveSettings(server, p.target, wire), /changed/);
  assert.deepEqual(server.routes(), [{ provider, purpose: "chat", order: [] }]);
  const bad = await p.packet();
  bad.data[0].defaults = choices;
  await assert.rejects(receiveSettings(server, p.target, bad), /changed/);
  const q = await plan({ direction: "pull" });
  const data = await receiveSettings(server, q.target, await q.packet());
  noSecrets(data);
  saveDefaults(pc, { provider, defaults: choices, expectedRevision: 0 });
  await assert.rejects(() => finishPull(pc, q.source, q.target, q.request, data), /changed/);
  assert.deepEqual(pc.routes(), []);
});
