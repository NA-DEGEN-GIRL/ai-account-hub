import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { acquire } from "../src/hub/locks.js";
import { readSettings, saveDefaults } from "../src/hub/model-defaults.js";
import { isPrivateKeyRef, managePrivateKey, resolveApiKey } from "../src/hub/private-keys.js";
import { Hub } from "../src/hub/store.js";
import { inventory, prepare, preview, receive } from "../src/hub/transfer.js";
import { exchange, frames, serveTransfer, serviceKeyEnvironment, sshArgs } from "../src/hub/transfer-ssh.js";

const destination = { host: "hub-test", port: 4766 };
const options = { names: true, credentials: true, apiKeys: true, routes: true, defaults: true };
const first = "fake-transfer-private-value";
const second = "fake-transfer-environment-value";
const third = "fake-transfer-existing-value";
const makeRef = () => "HUB_KEY_TRANSFER_" + randomUUID().replaceAll("-", "").toUpperCase();
const file = (hub, id) => path.join(hub.home, ".private", hub.get(id).keyRef + ".key");
const add = (hub, id, key, provider = "codex") =>
  managePrivateKey(hub, "add", { provider, id, mode: "key", alias: "Label " + id, key, priority: 1 });

function pair(t) {
  const root = mkdtempSync(path.join(tmpdir(), "hub-transfer-keys-"));
  const from = new Hub(path.join(root, "source"));
  const to = new Hub(path.join(root, "target"));
  t.after(() => {
    from.close();
    to.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { from, to };
}

function envAccount(t, hub, id, value, provider = "codex") {
  const keyRef = makeRef();
  if (value !== undefined) {
    process.env[keyRef] = value;
    t.after(() => {
      delete process.env[keyRef];
    });
  }
  hub.add({ provider, id, mode: "key", keyRef });
  return keyRef;
}

function noSecrets(...values) {
  const text = JSON.stringify(values);
  for (const secret of [first, second, third]) assert.equal(text.includes(secret), false);
}

function checkDatabase(hub) {
  // Check both the last checkpoint and any pending SQLite writes.
  for (const name of ["hub.sqlite", "hub.sqlite-wal"]) {
    const db = path.join(hub.home, name);
    if (existsSync(db)) noSecrets(readFileSync(db, "latin1"));
  }
}

async function roundtrip(from, to, request) {
  const outbound = new PassThrough(),
    inbound = new PassThrough();
  try {
    const [result] = await Promise.all([
      exchange(from, { ...destination, request }, inbound, outbound),
      serveTransfer(to, outbound, inbound),
    ]);
    return result;
  } finally {
    outbound.destroy();
    inbound.destroy();
  }
}

async function plan(from, to, ids, env = process.env) {
  const source = await inventory(from, true),
    target = await inventory(to, false, env);
  const p = preview(source, target, destination);
  noSecrets(source, target, p);
  const request = { action: "apply", stamp: p.stamp, ids, options };
  return {
    source,
    target,
    rows: p.rows,
    request,
    prepareWith: (opts = options) =>
      prepare(from, source, target, destination, { ...request, options: opts }),
  };
}

test("SSH copies selected private and environment keys into disabled, independent private files", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  from.setNames("one", { callId: "daily" });
  const keyRef = envAccount(t, from, "two", second, "claude");
  await add(from, "other", third, "grok");
  const p = await roundtrip(from, to, { action: "preview" });
  assert.ok(p.rows.every((a) => a.apiKey === true && a.portable && a.status === "new"));
  assert.deepEqual(to.list(), []);
  const request = { action: "apply", stamp: p.stamp, ids: ["daily", "two"], options };
  const args = sshArgs({ ...destination, request });
  const { prepareWith } = await plan(from, to, request.ids);
  const packet = await prepareWith();
  assert.doesNotMatch(JSON.stringify(packet), /fake-transfer-existing-value|HUB_KEY_/);
  const report = await roundtrip(from, to, request);
  assert.deepEqual(
    report.results.map((row) => row.status),
    ["copied", "copied"],
  );
  assert.equal(to.list().length, 2);
  assert.equal(readdirSync(path.join(to.home, ".private")).length, 2);
  for (const [id, provider, value] of [
    ["daily", "codex", first],
    ["two", "claude", second],
  ]) {
    const a = to.get(id);
    assert.equal(a.mode, "key");
    assert.equal(a.provider, provider);
    assert.equal(a.enabled, false);
    assert.equal(a.priority, 9999);
    assert.ok(isPrivateKeyRef(a.keyRef));
    assert.equal(resolveApiKey(to, a, {}), value);
    assert.equal(readFileSync(file(to, id), "utf8"), value);
    if (process.platform !== "win32") {
      assert.equal(statSync(file(to, id)).mode & 0o777, 0o600);
      assert.equal(statSync(path.dirname(file(to, id))).mode & 0o777, 0o700);
    }
    assert.throws(() => to.candidates(provider), /No enabled/);
  }
  assert.notEqual(to.get("daily").keyRef, from.get("one").keyRef);
  assert.equal(resolveApiKey(from, from.get("one")), first);
  assert.equal(process.env[keyRef], second);
  assert.equal(from.get("two").keyRef, keyRef);
  const repeated = await roundtrip(from, to, { action: "preview" });
  assert.equal(repeated.rows.filter((row) => row.status === "duplicate").length, 2);
  noSecrets(args, request, p, report, repeated, from.snapshot(), to.snapshot(), await inventory(to));
  assert.doesNotMatch(JSON.stringify([p, report, repeated, args]), /HUB_KEY_/);
  checkDatabase(from);
  checkDatabase(to);
});

test("a key pasted into an old label is never echoed in the preview or copied as metadata", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  from.setAlias("one", "Label " + first);
  const { rows, target, prepareWith } = await plan(from, to, ["one"]);
  assert.equal(rows[0].alias, "");
  const packet = await prepareWith();
  assert.equal(packet.items[0].alias, "");
  const result = await receive(to, target, packet);
  assert.equal(result.results[0].status, "copied");
  noSecrets(rows, result, to.snapshot());
  checkDatabase(to);
  from.setNames("one", { callId: first });
  await assert.rejects(inventory(from, true), /names/);
});

test("a key-only transfer preserves billing, defaults and explicit routes even when settings are selected", async (t) => {
  const { from, to } = pair(t);
  await add(from, "bill", first);
  from.setRoute({ provider: "codex", purpose: "image", order: ["bill"] });
  saveDefaults(from, {
    provider: "codex",
    defaults: { imageApi: { model: "gpt-image-2" } },
    expectedRevision: 0,
  });
  to.add({ provider: "codex", id: "login" });
  to.setRoute({ provider: "codex", purpose: "chat", order: ["login"] });
  const before = to.routes(),
    defaults = readSettings(to, "codex"),
    billing = to.defaultBilling("codex");
  const { target, prepareWith } = await plan(from, to, ["bill"]);
  const report = await receive(to, target, await prepareWith({ ...options, names: false }));
  assert.equal(report.results[0].status, "copied");
  assert.equal(report.routes, 0);
  assert.equal(report.defaults, 0);
  assert.deepEqual(readSettings(to, "codex"), defaults);
  assert.deepEqual(to.routes(), before);
  assert.deepEqual(to.defaultBilling("codex"), billing);
  assert.deepEqual(
    to.candidates("codex", "image").map((a) => a.id),
    ["login"],
  );
  assert.notEqual(report.results[0].targetId, "bill");
  assert.deepEqual(to.db.prepare("SELECT * FROM account_alias").all(), []);
});

test("duplicate detection uses provider and value, and a reused call ID never overwrites the target key", async (t) => {
  const { from, to } = pair(t);
  await add(from, "same", first);
  await add(from, "reused", second);
  await add(from, "different-provider", first, "muse");
  envAccount(t, to, "different-id", first);
  to.setNames("different-id", { callId: "existing" });
  await add(to, "reused", third);
  const original = to.get("reused");
  const { rows, target, prepareWith } = await plan(from, to, ["reused", "different-provider"]);
  const byId = Object.fromEntries(rows.map((a) => [a.id, a]));
  assert.equal(byId.same.status, "duplicate");
  assert.equal(byId.same.targetId, "existing");
  assert.equal(byId.same.portable, false);
  assert.equal(byId.reused.targetId, "reused-2");
  assert.equal(byId["different-provider"].status, "new");
  const report = await receive(to, target, await prepareWith());
  assert.deepEqual(
    report.results.map((r) => r.status),
    ["copied", "copied"],
  );
  assert.deepEqual(to.get("reused"), original);
  assert.equal(resolveApiKey(to, original), third);
  assert.equal(resolveApiKey(to, to.get("reused-2")), second);
  assert.equal(resolveApiKey(to, to.get("different-provider")), first);
  const retry = await plan(from, to, ["same"]);
  await assert.rejects(retry.prepareWith());
  assert.equal(to.list().length, 4);
});

test("both ends require explicit key and credential consent and an up-to-date receiver", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  const { source, target, request, prepareWith } = await plan(from, to, ["one"]);
  const legacy = { ...target, version: 1 };
  const { stamp, rows } = preview(source, legacy, destination);
  assert.equal(rows[0].status, "update");
  assert.equal(rows[0].portable, false);
  await assert.rejects(prepare(from, source, legacy, destination, { ...request, stamp }));
  const packet = await prepareWith();
  const { apiKeys, ...loginOnly } = options;
  for (const invalid of [
    loginOnly,
    { ...options, apiKeys: false },
    { ...options, credentials: false },
    { ...options, apiKeys: "true" },
  ]) {
    await assert.rejects(prepareWith(invalid));
    await assert.rejects(receive(to, target, { ...packet, options: invalid }));
  }
  assert.deepEqual(to.list(), []);
});

test("only one copy of a repeated source value is selectable, and missing or locked keys are unavailable", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  envAccount(t, from, "alias", first);
  envAccount(t, from, "missing");
  envAccount(t, to, "remote-missing");
  const { rows, prepareWith } = await plan(from, to, ["alias"]);
  const byId = Object.fromEntries(rows.map((a) => [a.id, a]));
  assert.equal(byId.one.status, "new");
  assert.equal(byId.alias.status, "repeated-key");
  assert.equal(byId.missing.status, "missing-key");
  await assert.rejects(prepareWith());
  const selected = await plan(from, to, ["one"]);
  const release = acquire(from, "auth:one");
  try {
    const locked = await plan(from, to, ["one"]);
    assert.equal(locked.rows.find((a) => a.id === "one").status, "busy");
    await assert.rejects(selected.prepareWith());
    await assert.rejects(locked.prepareWith());
  } finally {
    release();
  }
  const use = acquire(from, "use:one:request");
  try {
    await assert.rejects(selected.prepareWith(), /busy/);
  } finally {
    use();
  }
  assert.deepEqual(from.db.prepare("SELECT * FROM lease").all(), []);
});

test("an unavailable stored destination key cannot be bypassed by a new transfer", async (t) => {
  const { from, to } = pair(t);
  await add(from, "source", first);
  await add(to, "existing", second);
  const earlier = await plan(from, to, ["source"]);
  const packet = await earlier.prepareWith();
  rmSync(file(to, "existing"));
  const later = await plan(from, to, ["source"]);
  assert.equal(later.rows[0].status, "busy");
  await assert.rejects(later.prepareWith(), /changed/);
  await assert.rejects(receive(to, earlier.target, packet), /changed/);
  // Even an older preview with neither the digest nor a busy flag must fail.
  const unavailable = { ...later.target, accounts: later.target.accounts.map(a => ({ ...a, busy: false })) };
  await assert.rejects(receive(to, unavailable, packet), /changed/);
  assert.deepEqual(to.list().map(a => a.id), ["existing"]);
});

test("an occupied credential probe reports busy and releases the transfer lease", async (t) => {
  const { from, to } = pair(t);
  await add(from, "source", first);
  const selected = await plan(from, to, ["source"]);
  const release = acquire(from, "probe:source");
  try {
    await assert.rejects(selected.prepareWith(), { message: "busy" });
  } finally {
    release();
  }
  assert.deepEqual(from.db.prepare("SELECT * FROM lease").all(), []);
});

test("stale previews fail even when a file or environment value changes outside the Hub", async (t) => {
  const { from, to } = pair(t);
  await add(from, "stored", first);
  const keyRef = envAccount(t, from, "env", second);
  const local = await plan(from, to, ["stored"]);
  writeFileSync(file(from, "stored"), third);
  await assert.rejects(local.prepareWith(), /changed/);
  const env = await plan(from, to, ["env"]);
  process.env[keyRef] = first;
  await assert.rejects(env.prepareWith(), /changed/);
  const remoteRef = makeRef();
  to.add({ id: "old", provider: "codex", mode: "key", keyRef: remoteRef });
  const remote = await plan(from, to, ["env"], { [remoteRef]: second });
  const packet = await remote.prepareWith();
  await assert.rejects(receive(to, remote.target, packet, { [remoteRef]: first }), /changed/);
  assert.deepEqual(
    to.list().map((a) => a.id),
    ["old"],
  );
});

test("a service environment key registered during transfer blocks a duplicate private copy", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  const keyRef = makeRef();
  const env = serviceKeyEnvironment(to, [keyRef + "=" + first, "UNRELATED=" + second]);
  assert.equal(env[keyRef], undefined);
  assert.equal(env.UNRELATED, undefined);
  const { target, prepareWith } = await plan(from, to, ["one"], env);
  const pending = receive(to, target, await prepareWith(), env);
  // The packet has passed its revision check and is queued for installation.
  to.add({ id: "concurrent", provider: "codex", mode: "key", keyRef });
  const report = await pending;
  assert.equal(report.results[0].status, "failed");
  assert.deepEqual(
    to.list().map((a) => a.id),
    ["concurrent"],
  );
  assert.equal(existsSync(path.join(to.home, ".private")), false);
  assert.equal(existsSync(path.join(to.profiles, "one")), false);
  assert.equal(resolveApiKey(to, to.get("concurrent"), env), first);
  const retry = await plan(from, to, ["one"], env);
  assert.equal(retry.rows[0].status, "duplicate");
  noSecrets(env, report, retry.rows);
});

for (const late of [false, true]) test("SSH disconnect cancels queued key writes " + (late ? "after reading" : "with the final packet"), async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  await add(from, "two", second);
  const input = new PassThrough(),
    output = new PassThrough();
  try {
    const done = serveTransfer(to, input, output);
    const target = (await frames(output).next()).value;
    const source = await inventory(from, true);
    const { stamp } = preview(source, target, destination);
    const packet = await prepare(from, source, target, destination, {
      action: "apply",
      ids: ["one", "two"],
      stamp,
      options,
    });
    if (late) {
      input.once("resume", () => input.end());
      input.write(JSON.stringify(packet) + "\n");
    } else input.end(JSON.stringify(packet) + "\n");
    await assert.rejects(done, { name: "AbortError" });
    assert.deepEqual(to.list(), []);
    assert.equal(existsSync(path.join(to.home, ".private")), false);
    assert.equal(to.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
  } finally {
    input.destroy();
    output.destroy();
  }
});

test("malformed key payloads fail before any key can be registered or written", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  await add(from, "two", second);
  const { target, prepareWith } = await plan(from, to, ["one", "two"]);
  const packet = await prepareWith();
  const [one, two] = packet.items;
  for (const change of [
    { apiKey: undefined },
    { apiKey: third },
    { apiKey: "invalid\nkey" },
    { enabled: true },
    { targetId: one.targetId },
    { apiKey: one.apiKey, key: one.key },
    { login: {} },
    { provider: "antigravity" },
    { keyRef: makeRef() },
  ]) {
    await assert.rejects(receive(to, target, { ...packet, items: [one, { ...two, ...change }] }));
    assert.deepEqual(to.list(), []);
  }
  assert.equal(existsSync(path.join(to.home, ".private")), false);
  noSecrets(to.snapshot());
  checkDatabase(to);
});

test("failed destination commit rolls back a key, profile and registration, allowing a safe retry", async (t) => {
  const { from, to } = pair(t);
  await add(from, "one", first);
  const sourceBefore = from.get("one");
  const { target, prepareWith } = await plan(from, to, ["one"]);
  const packet = await prepareWith();
  // Defer the failure until both the key file and profile have been created.
  to.db.exec(`
    CREATE TABLE reject_import(id TEXT REFERENCES account(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_import AFTER INSERT ON account
    BEGIN INSERT INTO reject_import VALUES('unregistered'); END;
  `);
  const report = await receive(to, target, packet);
  assert.equal(report.results[0].status, "failed");
  assert.deepEqual(to.list(), []);
  assert.deepEqual(to.db.prepare("SELECT * FROM account_registration").all(), []);
  assert.deepEqual(to.db.prepare("SELECT * FROM lease").all(), []);
  assert.deepEqual(readdirSync(to.profiles), []);
  assert.deepEqual(readdirSync(path.join(to.home, ".private")), []);
  assert.deepEqual(from.get("one"), sourceBefore);
  assert.equal(resolveApiKey(from, sourceBefore), first);
  noSecrets(report, to.snapshot());
  to.db.exec("DROP TRIGGER fail_import");
  const retried = await receive(to, target, packet);
  assert.equal(retried.results[0].status, "copied");
  assert.equal(resolveApiKey(to, to.get("one")), first);
  await assert.rejects(receive(to, target, packet), /changed/);
  assert.equal(readdirSync(path.join(to.home, ".private")).length, 1);
});
