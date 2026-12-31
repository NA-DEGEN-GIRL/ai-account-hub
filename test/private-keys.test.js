import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { probe } from "../src/hub/accounts.js";
import { environment, keyNames } from "../src/hub/context.js";
import { acquire } from "../src/hub/locks.js";
import { modelCatalog } from "../src/hub/model-catalog.js";
import {
  hasPrivateKey,
  managePrivateKey,
  resolveApiKey,
  stagePrivateKeyRemoval,
} from "../src/hub/private-keys.js";
import { Hub } from "../src/hub/store.js";

const original = "fake-example-first-key";
const rotated = "fake-example-replacement";
const account = { id: "api", provider: "codex", mode: "key", key: original };
const change = { id: account.id, confirm: true };
const replacement = { ...change, key: rotated };
const win = process.platform === "win32";

test("Windows removes unrelated explicit grants on a dedicated Hub home", { skip: !win }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "hub-acl-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(root, "team's [test] & hub");
  mkdirSync(home);
  execFileSync("icacls.exe", [home, "/grant", "*S-1-1-0:(OI)(CI)R"], { windowsHide: true });
  const hub = new Hub(home);
  try {
    const file = path.join(home, "service.env");
    writeFileSync(file, "TEST=example\n");
    for (const target of [home, file, path.join(home, "hub.sqlite")]) {
      const rules = path.join(root, "acl.txt");
      execFileSync("icacls.exe", [target, "/save", rules, "/q"], { windowsHide: true });
      const sddl = readFileSync(rules, "utf16le");
      assert.match(sddl, /;;;SY\)/);
      assert.doesNotMatch(sddl, /;;;WD\)|;;;S-1-1-0\)/);
    }
  } finally {
    hub.close();
  }
});

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "hub-private-keys-"));
  const hub = new Hub(path.join(root, "hub"));
  const dir = path.join(hub.home, ".private");
  t.after(() => {
    hub.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return { hub, root, dir };
}

async function dashboard(t) {
  const { listen } = await import("../src/hub/web.js");
  const ctx = fixture(t);
  const server = await listen(ctx.hub, 0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  async function call(route, body, expected = 200, headers = {}) {
    const response = await fetch(origin + "/api/" + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin, "Content-Type": "application/json", "X-AI-Hub": "local-ui", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(
      text.includes(original) || text.includes(rotated) || /HUB_KEY_PRIVATE_[A-F0-9]{32}/.test(text),
      false,
    );
    assert.equal(response.status, expected, route);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return JSON.parse(text);
  }
  return { ...ctx, call };
}

test("pasted keys are write-only, survive reopening and rotate without changing billing, IDs or routes", async (t) => {
  const { hub, dir, call } = await dashboard(t);
  hub.add({ id: "login", provider: "codex" });
  const added = await call("private-key/add", { ...account, alias: "Example" });
  const entry = added.accounts.find((a) => a.id === "api");
  assert.equal(entry.keyStorage, "private");
  assert.equal(entry.hasPrivateKey, true);
  assert.equal(entry.keyRef, undefined);
  assert.equal(entry.status, "key-present");
  assert.equal(added.defaultBilling.codex.image, "login");
  const a = hub.get("api");
  assert.match(a.keyRef, /^HUB_KEY_PRIVATE_[0-9A-F]{32}$/);
  const file = path.join(dir, a.keyRef + ".key");
  assert.deepEqual(readdirSync(dir), [a.keyRef + ".key"]);
  if (!win) {
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
  }
  const peer = new Hub(hub.home);
  try {
    const vars = { [a.keyRef]: "unrelated" };
    assert.equal(environment(peer, a, vars).CODEX_API_KEY, original);
    assert.equal(environment(peer, a, vars, { localOnly: true }).CODEX_API_KEY, undefined);
    assert.equal(await probe(peer, a, "image"), "key-present");
    peer.setRoute({ provider: "codex", purpose: "image", order: ["login", a.id] });
    peer.update(a.id, { enabled: false });
    peer.cool(a.id, 10000);
    const expectedRegistration = entry.registration;
    const result = await call("private-key/replace", {
      ...replacement,
      expectedRegistration,
      expectedRevision: entry.loginRevision,
    });
    const changed = result.accounts.find((row) => row.id === a.id);
    assert.equal(changed.loginRevision, entry.loginRevision + 1);
    assert.equal(changed.enabled, false);
    assert.equal(peer.cooling(a.id), false);
    assert.equal(peer.get(a.id).keyRef, a.keyRef);
    assert.equal(resolveApiKey(peer, a, vars), rotated);
    const target = { ...change, expectedRegistration };
    await call("private-key/delete", { ...target, expectedRevision: entry.loginRevision }, 409);
    assert.equal(resolveApiKey(peer, a, vars), rotated);
    const deleted = await call("private-key/delete", { ...target, expectedRevision: changed.loginRevision });
    const row = deleted.accounts.find((x) => x.id === a.id);
    assert.equal(row.keyStorage, "private");
    assert.equal(row.hasPrivateKey, false);
    assert.equal(row.status, "key-missing");
    assert.deepEqual(deleted.routes[0].order, ["login", a.id]);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(resolveApiKey(peer, a, vars), undefined);
    assert.throws(() => environment(peer, a, vars), /Missing API key/);
    assert.equal(await probe(peer, a, "image"), "key-missing");
    await call("private-key/replace", { ...replacement, expectedRegistration });
    assert.equal(resolveApiKey(peer, a), rotated);
    await call("summary");
    assert.equal(peer.get(a.id).enabled, false);
    for (const name of readdirSync(hub.home).filter((file) => file.startsWith("hub.sqlite"))) {
      const bytes = readFileSync(path.join(hub.home, name));
      assert.equal(bytes.includes(original) || bytes.includes(rotated), false);
    }
  } finally {
    peer.close();
  }
});

test("local request guards and strict key management reject unsafe updates without echoing input", async (t) => {
  const { call, hub, dir } = await dashboard(t);
  for (const op of ["add", "replace", "delete", "convert"]) {
    const route = "private-key/" + op;
    await call(route, undefined, 405);
    await call(route, account, 403, { origin: "https://elsewhere.invalid" });
    await call(route, account, 401, { "X-AI-Hub": "" });
    await call(route, account, 403, { "Sec-Fetch-Site": "cross-site" });
    await call(route, account, 400, { "Content-Type": "text/plain" });
    await call(route, '{"key":"' + original, 400);
  }
  for (const patch of [
    { provider: "antigravity" },
    { key: "" },
    { key: original + " invalid" },
    { key: rotated + "\nmore" },
    { key: "x".repeat(8193) },
    { keyRef: "HUB_KEY_TEST" },
    { alias: original },
    { mode: "profile" },
    { other: original },
  ])
    await call("private-key/add", { ...account, ...patch }, 400);
  assert.deepEqual(hub.list(), []);
  const added = await call("private-key/add", account);
  const expectedRegistration = added.accounts[0].registration;
  const a = hub.get("api");
  await call("private-key/add", { ...account, key: rotated }, 400);
  await call("private-key/replace", { ...replacement, expectedRegistration, confirm: false }, 400);
  await call("private-key/delete", { ...replacement, expectedRegistration }, 400);
  await call("private-key/delete", { id: a.id, expectedRegistration }, 400);
  const ref = "HUB_KEY_PRIVATE_" + "F".repeat(32);
  await call("accounts", { id: "other", provider: "codex", mode: "key", keyRef: ref }, 400);
  assert.throws(() => hub.add({ id: "other", provider: "codex", mode: "key", keyRef: ref }));
  for (const name of ["auth:api", "probe:api", "media:api", "use:api:other", "cli-update:codex"]) {
    const release = acquire(hub, name);
    assert.ok(release);
    try {
      await call("private-key/replace", { ...replacement, expectedRegistration }, 409);
      await call("private-key/delete", { ...change, expectedRegistration }, 409);
    } finally {
      release();
    }
  }
  assert.equal(resolveApiKey(hub, a), original);
  assert.equal(readdirSync(dir).length, 1);
  assert.deepEqual(hub.db.prepare("SELECT name FROM lease").all(), []);
});

test("failed SQLite commit restores the exact key and metadata after replacement or deletion", async (t) => {
  const { hub, dir } = fixture(t);
  const act = (action, data) => managePrivateKey(hub, action, data, async () => {});
  await act("add", account);
  const before = hub.get(account.id);
  const revision = () =>
    hub.db.prepare("SELECT revision FROM login_revision WHERE accountId=?").get(before.id).revision;
  const originalRevision = revision();
  const file = path.join(dir, before.keyRef + ".key");
  const ino = lstatSync(file).ino;
  hub.cool(before.id, 60000);
  // The trigger succeeds. SQLite rejects COMMIT only after the file operation.
  hub.db.exec(`
    CREATE TABLE reject_change(id TEXT REFERENCES account(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER UPDATE OF status ON account
    BEGIN INSERT INTO reject_change VALUES('unregistered'); END;
  `);
  for (const [action, input] of [
    ["replace", replacement],
    ["delete", change],
  ]) {
    await assert.rejects(act(action, input), /FOREIGN KEY constraint failed/);
    assert.equal(resolveApiKey(hub, before), original);
    assert.equal(lstatSync(file).ino, ino);
    assert.deepEqual(readdirSync(dir), [before.keyRef + ".key"]);
    assert.deepEqual(hub.get(before.id), before);
    assert.equal(revision(), originalRevision);
    assert.equal(hub.cooling(before.id), true);
    assert.deepEqual(hub.db.prepare("SELECT name FROM lease").all(), []);
  }
  unlinkSync(file);
  await assert.rejects(act("replace", replacement), /FOREIGN KEY constraint failed/);
  assert.deepEqual(readdirSync(dir), []);
  hub.db.exec("DROP TRIGGER fail_commit");
  await act("replace", replacement);
  assert.equal(resolveApiKey(hub, before), rotated);
});

test("existing environment accounts remain independent of private storage and cannot be overwritten", async (t) => {
  const { call, hub } = await dashboard(t);
  const env = hub.add({ id: "env", provider: "codex", mode: "key", keyRef: "HUB_KEY_EXAMPLE" });
  const login = hub.add({ id: "login", provider: "codex" });
  const { accounts } = await call("summary");
  for (const a of [env, login]) {
    const target = { id: a.id, expectedRegistration: accounts.find((row) => row.id === a.id).registration };
    await call("private-key/replace", { ...replacement, ...target }, 400);
    await call("private-key/delete", { ...change, ...target }, 400);
    assert.equal(stagePrivateKeyRemoval(hub, a), null);
  }
  const row = (await call("summary")).accounts.find((a) => a.id === env.id);
  assert.equal(row.keyStorage, "env");
  assert.equal(row.keyRef, env.keyRef);
  assert.equal(row.hasPrivateKey, false);
  assert.equal(resolveApiKey(hub, env, { HUB_KEY_EXAMPLE: "  example  " }), "example");
  for (const [provider, variable] of Object.entries(keyNames)) {
    await call("private-key/add", { ...account, provider, id: provider });
    const a = hub.get(provider);
    const vars = environment(hub, a, { HUB_KEY_EXAMPLE: "other" });
    assert.equal(vars[variable], original);
    assert.equal(vars.HUB_KEY_EXAMPLE, undefined);
    assert.equal(resolveApiKey(hub, { ...a, id: env.id }), undefined);
  }
});

test("explicit conversion uses only the pasted key, keeping existing IDs, routes and environment", async (t) => {
  const { call, hub, dir } = await dashboard(t);
  const id = "existing";
  const keyRef = "HUB_KEY_PRIVATE_EXAMPLE";
  const before = hub.add({ id, provider: "codex", mode: "key", keyRef, alias: "Example" });
  const source = { [keyRef]: "older-example" };
  assert.equal(resolveApiKey(hub, before, source), source[keyRef]);
  hub.setNames(id, { callId: "daily" });
  hub.setRoute({ provider: "codex", purpose: "image", order: [id] });
  const routes = hub.routes();
  const row = (await call("summary")).accounts[0];
  assert.equal(row.keyStorage, "env");
  const data = {
    ...replacement,
    id,
    expectedRevision: row.loginRevision,
    expectedRegistration: row.registration,
  };
  const url = "private-key/convert";
  await call(url, { ...data, expectedRegistration: undefined }, 409);
  await call(url, { ...data, expectedRegistration: "a".repeat(32) }, 409);
  await call(url, { ...data, expectedRevision: 19 }, 409);
  await call(url, { ...data, confirm: false }, 400);
  const release = acquire(hub, "use:existing:chat");
  try {
    await call(url, data, 409);
  } finally {
    release();
  }
  assert.deepEqual(hub.get(id), before);
  const result = (await call(url, data)).accounts[0];
  assert.equal(result.keyStorage, "private");
  assert.equal(result.callId, "daily");
  assert.equal(result.alias, "Example");
  assert.equal(result.registration, row.registration);
  assert.deepEqual(hub.routes(), routes);
  assert.equal(resolveApiKey(hub, hub.get(id), source), rotated);
  assert.equal(readdirSync(dir).length, 1);
  await call(url, data, 400);
  await call("private-key/delete", { ...change, id, expectedRegistration: "b".repeat(32) }, 409);
  await call("private-key/delete", { ...change, id, expectedRegistration: row.registration });
  assert.equal(resolveApiKey(hub, hub.get(id), source), undefined);
  assert.equal(source[keyRef], "older-example");
  assert.deepEqual(readdirSync(dir), []);
});

test("image model discovery uses only the current stored key and makes no request after deletion", async (t) => {
  const { hub } = fixture(t);
  const act = (action, data) => managePrivateKey(hub, action, data, async () => {});
  await act("add", account);
  const { keyRef } = hub.get(account.id);
  process.env[keyRef] = "unrelated";
  t.after(() => {
    delete process.env[keyRef];
  });
  const seen = [];
  t.mock.method(globalThis, "fetch", async (_url, { headers }) => {
    seen.push(headers.Authorization);
    return Response.json({ data: [{ id: "gpt-image-3" }, { id: original }] });
  });
  const refresh = () => modelCatalog(hub, "codex", { refresh: true });
  const first = await refresh();
  assert.equal(first.imageModels.includes("gpt-image-3"), true);
  assert.equal(JSON.stringify(first).includes(original), false);
  await act("replace", replacement);
  await refresh();
  await act("delete", change);
  await refresh();
  assert.deepEqual(seen, ["Bearer " + original, "Bearer " + rotated]);
});

test("a stale account window cannot replace a new registration's key after ID reuse", async (t) => {
  const { hub, call } = await dashboard(t);
  const first = await call("private-key/add", account);
  const expectedRegistration = first.accounts[0].registration;
  await call("remove", { id: account.id, expectedCallId: account.id, expectedRegistration, confirm: true });
  await call("private-key/add", { ...account, key: rotated });
  const stale = { ...change, expectedRegistration, expectedRevision: first.accounts[0].loginRevision };
  await call("private-key/delete", stale, 409);
  assert.equal(resolveApiKey(hub, hub.get(account.id)), rotated);
});

test("unsafe file, directory and link targets fail closed for reads, replacements and removal", async (t) => {
  const { root, hub, dir } = fixture(t);
  const act = (action, data) => managePrivateKey(hub, action, data, async () => {});
  await act("add", account);
  const a = hub.get(account.id);
  const name = a.keyRef + ".key";
  const file = path.join(dir, name);
  const outside = path.join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const victim = path.join(outside, name);
  writeFileSync(victim, "unrelated", { mode: 0o600 });
  async function blocked() {
    assert.equal(hasPrivateKey(hub, a), false);
    assert.equal(resolveApiKey(hub, a, { [a.keyRef]: original }), undefined);
    await assert.rejects(act("replace", replacement));
    await assert.rejects(act("delete", change));
    assert.throws(() => stagePrivateKeyRemoval(hub, a));
    assert.equal(readFileSync(victim, "utf8"), "unrelated");
  }
  if (!win) {
    chmodSync(file, 0o644);
    await blocked();
    chmodSync(file, 0o600);
    chmodSync(dir, 0o755);
    await blocked();
    chmodSync(dir, 0o700);
  }
  unlinkSync(file);
  linkSync(victim, file);
  await blocked();
  unlinkSync(file);
  if (!win) {
    symlinkSync(victim, file);
    await blocked();
    unlinkSync(file);
  }
  renameSync(dir, dir + ".original");
  symlinkSync(outside, dir, win ? "junction" : "dir");
  await blocked();
  await assert.rejects(act("add", { ...account, id: "another" }));
  assert.throws(() => hub.get("another"), /Unknown account/);
});

test("failed registration cleans up its key and staged account removal supports rollback without clobbering", async (t) => {
  const { hub, dir } = fixture(t);
  writeFileSync(path.join(hub.profiles, "broken"), "conflict");
  await assert.rejects(managePrivateKey(hub, "add", { ...account, id: "broken" }));
  assert.deepEqual(hub.list(), []);
  assert.deepEqual(readdirSync(dir), []);
  await managePrivateKey(hub, "add", account);
  const a = hub.get(account.id);
  const staged = stagePrivateKeyRemoval(hub, a);
  assert.equal(resolveApiKey(hub, a), undefined);
  staged.rollback();
  assert.equal(resolveApiKey(hub, a), original);
  const next = stagePrivateKeyRemoval(hub, a);
  const file = path.join(dir, a.keyRef + ".key");
  writeFileSync(file, rotated, { mode: 0o600 });
  assert.throws(() => next.rollback());
  assert.equal(readFileSync(file, "utf8"), rotated);
  next.commit();
  assert.deepEqual(readdirSync(dir), [a.keyRef + ".key"]);
  stagePrivateKeyRemoval(hub, a).commit();
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(stagePrivateKeyRemoval(hub, a), null);
});
