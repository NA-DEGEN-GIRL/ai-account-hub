import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readSettings, saveDefaults } from "../src/hub/model-defaults.js";
import { Hub } from "../src/hub/store.js";
import { applyTransferSettings, snapshotTransferSettings } from "../src/hub/transfer-settings.js";

function pair(t) {
  const root = mkdtempSync(path.join(tmpdir(), "transfer-settings-"));
  const source = new Hub(path.join(root, "source"));
  const target = new Hub(path.join(root, "target"));
  t.after(() => {
    source.close();
    target.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { source, target };
}

const provider = "codex";
const both = { routes: true, defaults: true };
const snapshot = (hub) => JSON.parse(JSON.stringify(snapshotTransferSettings(hub, [provider])));
const paid = {
  provider,
  id: "paid",
  mode: "key",
  keyRef: "HUB_KEY_TRANSFER",
  priority: 1,
};
const chat = { model: "gpt-6.3-astra", effort: "xhigh" };
test("empty automatic order never becomes an explicit exclusion on the destination", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "disabled", enabled: false });
  target.add({ provider, id: "enabled" });
  const report = applyTransferSettings(target, snapshot(source), new Map([["disabled", "enabled"]]), both);
  assert.equal(report.skipped, 5);
  assert.deepEqual(target.routes(), []);
});

test("manual order, explicit exclusions and resets use immutable mapped IDs for selected providers only", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "first", alias: "private label" });
  source.add({ provider, id: "second", mode: "system" });
  source.setNames("first", { callId: "nickname" });
  source.add({ provider: "claude", id: "other" });
  source.setRoute({ provider, purpose: "chat", order: ["second", "first"] });
  source.setRoute({ provider, purpose: "image", order: [], excludeAll: true });
  target.add({ provider, id: "one", mode: "system" });
  target.add({ provider, id: "two" });
  target.add({ provider: "claude", id: "third" });
  target.setRoute({ provider: "claude", purpose: "chat", order: ["third"] });
  target.setRoute({
    provider,
    purpose: "analysis",
    order: [],
    excludeAll: true,
  });
  const data = snapshot(source);
  assert.doesNotMatch(JSON.stringify(data), /nickname|private label|other|claude/);
  const ids = new Map([
    ["first", "one"],
    ["second", "two"],
  ]);
  assert.deepEqual(applyTransferSettings(target, data, ids, both), {
    routes: 5,
    defaults: 0,
    skipped: 0,
  });
  assert.deepEqual(target.routes(), [
    { provider: "claude", purpose: "chat", order: ["third"] },
    { provider, purpose: "chat", order: ["two", "one"] },
    { provider, purpose: "image", order: [] },
  ]);
  assert.throws(() => target.candidates(provider, "image"), /excluded/);
  assert.deepEqual(
    target.candidates(provider, "analysis").map((a) => a.id),
    ["one", "two"],
  );
});

test("automatic login order stays intact across different priorities and extra accounts", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "first", priority: 10 });
  source.add({ provider, id: "second", priority: 5 });
  source.add({ provider, id: "disabled", enabled: false });
  target.add({ provider, id: "first", priority: 5 });
  target.add({ provider, id: "second", priority: 10 });
  target.add({ provider, id: "unrelated", priority: 2 });
  target.add({ ...paid, priority: 50 });
  const ids = new Map([
    ["first", "first"],
    ["second", "second"],
  ]);
  assert.equal(target.defaultBilling(provider).image, "login");
  assert.equal(applyTransferSettings(target, snapshot(source), ids, both).routes, 5);
  for (const purpose of ["chat", "analysis", "audio", "image", "sound"])
    assert.deepEqual(
      target.candidates(provider, purpose).map((a) => a.id),
      ["second", "first"],
    );
  target.update("first", { enabled: false });
  target.update("second", { enabled: false });
  assert.throws(() => target.candidates(provider, "image"), /No enabled/);
});

test("existing paid, mixed and automatic API routes are preserved on the destination", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "login" });
  source.setRoute({ provider, purpose: "image", order: [], excludeAll: true });
  target.add({ provider, id: "login" });
  target.add(paid);
  const ids = new Map([["login", "login"]]);
  for (const order of [["paid"], ["login", "paid"], []]) {
    target.setRoute({ provider, purpose: "chat", order });
    const before = target.routes();
    assert.deepEqual(applyTransferSettings(target, snapshot(source), ids, both), {
      routes: 3,
      defaults: 0,
      skipped: 2,
    });
    assert.deepEqual(target.routes(), before);
    assert.deepEqual(
      target.candidates(provider, "image").map((a) => a.id),
      ["paid"],
    );
    assert.deepEqual(
      target.candidates(provider, "chat").map((a) => a.id),
      order.length ? order : ["paid"],
    );
  }
});

test("paid and mixed routes are skipped as a unit and key metadata never enters the snapshot", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "login" });
  source.add(paid);
  source.setRoute({ provider, purpose: "chat", order: ["login", "paid"] });
  target.add({ provider, id: "login" });
  target.setRoute({ provider, purpose: "chat", order: [], excludeAll: true });
  target.setRoute({ provider, purpose: "image", order: ["login"] });
  const before = target.routes();
  const data = snapshot(source);
  assert.doesNotMatch(JSON.stringify(data), /paid|HUB_KEY|keyRef/);
  const ids = new Map([
    ["login", "login"],
    ["paid", "login"],
  ]);
  assert.deepEqual(applyTransferSettings(target, data, ids, both), {
    routes: 3,
    defaults: 0,
    skipped: 2,
  });
  assert.deepEqual(target.routes(), before);
});

test("missing or ambiguous mappings cannot silently shorten a route or target an API key", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "a" });
  source.add({ provider, id: "b" });
  source.setRoute({ provider, purpose: "chat", order: ["a", "b"] });
  target.add({ provider, id: "one" });
  target.add({ provider: "claude", id: "other" });
  target.add(paid);
  target.setRoute({ provider, purpose: "chat", order: [], excludeAll: true });
  const before = target.routes();
  for (const wrong of [undefined, "missing", "one", "paid", "other"]) {
    const ids = new Map([
      ["a", "one"],
      ["b", wrong],
    ]);
    assert.deepEqual(applyTransferSettings(target, snapshot(source), ids, both), {
      routes: 0,
      defaults: 0,
      skipped: 5,
    });
    assert.deepEqual(target.routes(), before);
  }
  source.setRoute({ provider, purpose: "image", order: [], excludeAll: true });
  saveDefaults(source, { provider, defaults: { chat }, expectedRevision: 0 });
  const invalid = new Map([
    ["a", "other"],
    ["b", "paid"],
  ]);
  assert.deepEqual(applyTransferSettings(target, snapshot(source), invalid, both), {
    routes: 0,
    defaults: 0,
    skipped: 6,
  });
  assert.deepEqual(target.routes(), before);
  assert.equal(readSettings(target, provider).revision, 0);
});

test("settings are opt-in, preserve destination-only choices and never import inherited defaults", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "local" });
  target.add({ provider, id: "remote" });
  source.setRoute({ provider, purpose: "image", order: [], excludeAll: true });
  const imageApi = { model: "gpt-image-2" };
  const analysis = { model: "gpt-6.3-astra", effort: "high" };
  saveDefaults(source, {
    provider,
    defaults: { chat, imageApi },
    expectedRevision: 0,
  });
  saveDefaults(target, {
    provider,
    defaults: { analysis },
    expectedRevision: 0,
  });
  const ids = new Map([["local", "remote"]]);
  const data = snapshot(source);
  assert.deepEqual(data[0].defaults, { chat, imageApi });
  for (const options of [undefined, { routes: 1, defaults: "true" }, { routes: false, defaults: false }])
    assert.deepEqual(applyTransferSettings(target, data, ids, options), {
      routes: 0,
      defaults: 0,
      skipped: 0,
    });
  assert.equal(readSettings(target, provider).revision, 1);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(applyTransferSettings(target, data, ids, { defaults: true }), {
      routes: 0,
      defaults: 1,
      skipped: 0,
    });
  assert.equal(readSettings(target, provider).revision, 2);
  assert.deepEqual(readSettings(target, provider).defaults, {
    analysis,
    chat,
    imageApi,
  });
  assert.deepEqual(target.routes(), []);
  assert.equal(applyTransferSettings(target, data, ids, { routes: true }).routes, 5);
  assert.deepEqual(target.routes(), [{ provider, purpose: "image", order: [] }]);
});

test("destination validation rejects incompatible model choices and malformed routes without resetting settings", (t) => {
  const { source, target } = pair(t);
  source.add({ provider, id: "a" });
  target.add({ provider, id: "b" });
  const ids = new Map([["a", "b"]]);
  saveDefaults(source, { provider, defaults: { chat }, expectedRevision: 0 });
  saveDefaults(target, {
    provider,
    defaults: { image: { effort: "high" } },
    expectedRevision: 0,
  });
  target.db.prepare("INSERT INTO model_catalog VALUES(?,?)").run(
    provider,
    JSON.stringify({
      checkedAt: Date.now(),
      models: [{ id: chat.model, efforts: ["high"] }],
    }),
  );
  // Refreshing the catalog also refreshes offered efforts. Compare the
  // complete destination state immediately before and after the import.
  const original = readSettings(target, provider);
  const data = snapshot(source);
  for (const defaults of [{ chat }, { analysis: { model: "--flag" } }, { search: { effort: "high" } }]) {
    data[0].defaults = defaults;
    assert.equal(applyTransferSettings(target, data, ids, { defaults: true }).skipped, 1);
    assert.deepEqual(readSettings(target, provider), original);
  }
  data[0].routes = [{ mode: "manual", order: [], purpose: "video" }];
  assert.equal(applyTransferSettings(target, data, ids, { routes: true }).skipped, 1);
  data[0].routes[0].purpose = "__proto__";
  assert.equal(applyTransferSettings(target, data, ids, { routes: true }).skipped, 1);
  assert.deepEqual(target.routes(), []);
});
