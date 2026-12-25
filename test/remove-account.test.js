import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { AuthError, changeLogin } from "../src/hub/auth.js";
import { withAccount, withHub } from "../src/hub/context.js";
import { lookupJob, performJob, replayJob } from "../src/hub/jobs.js";
import { acquire, pin, pinned } from "../src/hub/locks.js";
import { managePrivateKey, resolveApiKey } from "../src/hub/private-keys.js";
import { removeAccount } from "../src/hub/remove-account.js";
import { listen } from "../src/hub/web.js";
import { videoStatus } from "../src/video-jobs.js";
import { listRequests } from "../src/history.js";
import { IS_WINDOWS, tempDir } from "./helpers.js";

async function fixture(t) {
  let h;
  t.after(() => h?.close());
  h = new Hub(await tempDir(t, "hub-remove-"));
  return h;
}
const request = (id) => ({ id, expectedCallId: id, confirm: true });
const remove = (h, id) => removeAccount(h, request(id));

test("stale deletion cannot remove a newly registered account with the same ID", async (t) => {
  const h = await fixture(t);
  const data = { provider: "codex", id: "reuse" };
  h.add(data);
  const registration = () =>
    h.db.prepare("SELECT registration FROM account_registration WHERE accountId=?").get(data.id).registration;
  const previous = registration();
  await remove(h, data.id);
  h.add(data);
  assert.notEqual(registration(), previous);
  await assert.rejects(removeAccount(h, { ...request(data.id), expectedRegistration: previous }), AuthError);
  assert.equal(h.get(data.id).provider, "codex");
});

test("dashboard edits reject a reused ID, including empty automatic and exclusion orders", async (t) => {
  const h = await fixture(t);
  const id = "desk";
  const data = { id, provider: "local", mode: "local", baseUrl: "http://127.0.0.1:8010/v1", model: "fake" };
  h.add(data);
  const server = await listen(h, 0);
  const origin = "http://127.0.0.1:" + server.address().port;
  const send = async (route, data, status = 200) => {
    const r = await fetch(origin + "/api/" + route, {
      method: data ? "POST" : "GET",
      headers: { Origin: origin, "Content-Type": "application/json", "X-AI-Hub": "local-ui" },
      body: data && JSON.stringify(data),
    });
    const result = await r.json();
    assert.equal(r.status, status, route + " " + JSON.stringify(result));
    if (status === 409) assert.match(result.error, /새로고침/);
    return result;
  };
  try {
    const old = await send("summary");
    for (const op of [
      "alias",
      "names",
      "update",
      "auth",
      "auth/cancel",
      "routes",
      "remove",
      "private-key/convert",
      "private-key/replace",
      "private-key/delete",
    ])
      await send(op, { id }, 409);
    const target = { id, expectedRegistration: old.accounts[0].registration };
    const route = { provider: "local", purpose: "chat", expectedRouteRevision: old.routeRevisions.local };
    await remove(h, id);
    const current = h.add(data);
    for (const patch of [{ enabled: false }, { priority: 1 }, { model: "other", effort: "high" }])
      await send("update", { ...target, patch }, 409);
    await send("alias", { ...target, alias: "old" }, 409);
    await send("remove", { ...request(id), ...target }, 409);
    const oldNames = { ...target, alias: "old", callId: "other", expectedAlias: "", expectedCallId: id };
    await send("names", oldNames, 409);
    await send("auth", { ...target, action: "logout", confirm: true }, 409);
    for (const op of ["auth/status", "auth/cancel", "identity", "limits", "probe"])
      await send(op, target, 409);
    for (const edit of [{ order: [id] }, { order: [] }, { order: [], excludeAll: true }])
      await send("routes", { ...route, ...edit }, 409);
    assert.deepEqual(h.get(id), current);
    assert.equal(h.callId(id), id);
    assert.deepEqual(h.routes(), []);
    const fresh = await send("summary");
    assert.equal(fresh.accounts[0].alias, "");
    const expectedRegistration = fresh.accounts[0].registration;
    await send("update", { id, expectedRegistration, patch: { priority: 1 } });
    await send("names", { id, expectedRegistration, alias: "current" });
    h.add({ provider: "codex", id: "another-provider" });
    await send("routes", { ...route, order: [id], expectedRouteRevision: fresh.routeRevisions.local });
    assert.deepEqual(h.routes(), [{ provider: "local", purpose: "chat", order: [id] }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("login rechecks registration after taking its lease and before running any CLI", async (t) => {
  const h = await fixture(t);
  const account = h.add({ id: "profile", provider: "codex" });
  const { registration } = h.db.prepare("SELECT registration FROM account_registration").get();
  await remove(h, account.id);
  h.add({ id: account.id, provider: account.provider });
  const calls = [];
  await assert.rejects(
    changeLogin(h, account, "relogin", {
      expectedRegistration: registration,
      start: async () => calls.push("login"),
      end: async () => calls.push("logout"),
      check: async () => calls.push("check"),
    }),
    /새로고침/,
  );
  assert.deepEqual(calls, []);
  assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});

test("account removal requires explicit confirmation and the current call ID", async (t) => {
  const h = await fixture(t);
  h.add({ id: "primary", provider: "codex", alias: "Test" });
  h.setNames("primary", { callId: "old" });
  h.setNames("primary", { callId: "latest" });
  for (const data of [
    { id: "primary", expectedCallId: "latest" },
    request("primary"),
    request("old"),
    request("../primary"),
    { ...request("primary"), expectedCallId: "latest", folder: "ignore" },
  ])
    await assert.rejects(removeAccount(h, data), AuthError);
  const server = await listen(h, 0);
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    const post = (data) =>
      fetch(origin + "/api/remove", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json", "X-AI-Hub": "local-ui" },
        body: JSON.stringify(data),
      });
    const summary = await fetch(origin + "/api/summary", { headers: { "X-AI-Hub": "local-ui" } });
    const current = {
      ...request("primary"),
      expectedCallId: "latest",
      expectedRegistration: (await summary.json()).accounts[0].registration,
    };
    assert.equal((await post({ ...current, confirm: false })).status, 400);
    assert.equal(h.callId(h.get("primary").id), "latest");
    assert.deepEqual(await (await post(current)).json(), { ok: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.deepEqual(h.list(), []);
  for (const id of ["primary", "old", "latest"]) h.add({ id, provider: "codex" });
  assert.equal(h.db.prepare("SELECT count(*) n FROM account_alias").get().n, 0);
});

test("remove a profile, its state and pending transfer without following links or touching system logins", async (t) => {
  const h = await fixture(t);
  h.add({ id: "personal", provider: "codex" });
  h.add({ id: "external", provider: "codex", mode: "system" });
  const original = path.join(h.profiles, "personal");
  const protectedDir = path.join(h.profiles, "external");
  await fs.mkdir(protectedDir);
  await fs.writeFile(path.join(protectedDir, "sentinel"), "unchanged");
  await fs.symlink(protectedDir, path.join(original, "link"), IS_WINDOWS ? "junction" : "dir");
  await fs.writeFile(path.join(original, "test.json"), "test-only");
  h.markLoginChange("personal");
  h.cool("personal", 5000);
  h.db.exec(`INSERT INTO limits VALUES('personal','{}');
    INSERT INTO limit_backoff VALUES('personal',1);
    CREATE TABLE transfer_pending(accountId TEXT PRIMARY KEY REFERENCES account(id), identityHash TEXT NOT NULL) STRICT;
    INSERT INTO transfer_pending VALUES('personal','fake');`);
  await remove(h, "personal");
  await remove(h, "external");
  await assert.rejects(fs.stat(original), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(protectedDir, "sentinel"), "utf8"), "unchanged");
  assert.deepEqual(await fs.readdir(h.profiles), ["external"]);
  for (const table of ["limits", "limit_backoff", "login_revision", "cooldown", "transfer_pending"])
    assert.equal(h.db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  assert.deepEqual(h.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("reject a redirected profile root without removing a target outside the profile", async (t) => {
  const h = await fixture(t);
  h.add({ id: "user", provider: "codex" });
  const target = path.join(h.home, "other");
  const profile = path.join(h.profiles, "user");
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "important"), "keep");
  await fs.rmdir(profile);
  await fs.symlink(target, profile, IS_WINDOWS ? "junction" : "dir");
  await assert.rejects(remove(h, "user"), AuthError);
  assert.equal(h.get("user").id, "user");
  assert.equal(await fs.readFile(path.join(target, "important"), "utf8"), "keep");
});

test("rollback restores the private key, profile, aliases and routes on journal failure", async (t) => {
  const h = await fixture(t);
  const key = "dummy-private-key-451";
  await managePrivateKey(h, "add", { id: "api", provider: "codex", mode: "key", alias: "Testing", key });
  const a = h.get("api");
  const marker = path.join(h.profiles, "api", "marker");
  await fs.writeFile(marker, "kept");
  h.setRoute({ provider: "codex", purpose: "image", order: ["api"] });
  h.db.exec(
    "CREATE TRIGGER fail_delete BEFORE DELETE ON account BEGIN SELECT RAISE(ABORT,'sensitive detail'); END;",
  );
  await assert.rejects(
    remove(h, "api"),
    (e) => e instanceof AuthError && !e.message.includes("sensitive detail"),
  );
  assert.equal(resolveApiKey(h, a), key);
  assert.equal(await fs.readFile(marker, "utf8"), "kept");
  assert.deepEqual(h.routes()[0].order, ["api"]);
  assert.equal(h.db.prepare("SELECT alias FROM account_alias").get().alias, "Testing");
  h.db.exec("DROP TRIGGER fail_delete");
  await remove(h, "api");
  assert.deepEqual(await fs.readdir(path.join(h.home, ".private")), []);
  assert.deepEqual(await fs.readdir(h.profiles), []);
  assert.deepEqual(h.routes()[0].order, []);
  assert.equal(resolveApiKey(h, a), undefined);
});

test("removal preserves explicit exclusions and prevents an automatic switch to paid API billing", async (t) => {
  const h = await fixture(t);
  h.add({ id: "first", provider: "codex", enabled: false, priority: 10 });
  h.add({ id: "paid", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST", priority: 20 });
  h.add({ id: "last", provider: "codex", priority: 30 });
  h.setRoute({ provider: "codex", purpose: "analysis", order: [], excludeAll: true });
  h.setRoute({ provider: "codex", purpose: "image", order: ["first", "last", "paid"] });
  await remove(h, "first");
  assert.deepEqual(
    h.candidates("codex", "chat").map((a) => a.id),
    ["last"],
  );
  assert.deepEqual(
    h.candidates("codex", "image").map((a) => a.id),
    ["last", "paid"],
  );
  await remove(h, "last");
  assert.throws(() => h.candidates("codex", "chat"), /excluded/);
  assert.throws(() => h.candidates("codex", "analysis"), /excluded/);
  assert.deepEqual(
    h.candidates("codex", "image").map((a) => a.id),
    ["paid"],
  );
  await remove(h, "paid");
  assert.ok(h.routes().every((r) => !r.order.length));
  h.add({ id: "only", provider: "claude" });
  h.add({ id: "key", provider: "claude", mode: "key", keyRef: "HUB_KEY_TEST", priority: 200 });
  await remove(h, "only");
  assert.throws(() => h.candidates("claude", "chat"), /excluded/);
});

test("live leases, pinned sessions, active jobs and cancellation prevent deletion", async (t) => {
  const h = await fixture(t);
  h.add({ id: "user", provider: "codex" });
  const other = new Hub(h.home);
  try {
    for (const name of [
      "auth:user",
      "use:user:active",
      "probe:user",
      "media:user",
      "cli-update:codex",
      "cli-use:codex:background",
    ]) {
      const release = acquire(other, name);
      assert.ok(release);
      try {
        await assert.rejects(remove(h, "user"), AuthError);
      } finally {
        release();
      }
    }
    pin(other, "codex", "session", "user");
    const release = acquire(other, "session:codex:session");
    try {
      await assert.rejects(remove(h, "user"), /tmux/);
    } finally {
      release();
    }
    assert.equal(pinned(other, "codex", "session"), "user");
    other.db.exec("DELETE FROM pin");
    await assert.rejects(removeAccount(h, request("user"), AbortSignal.abort()), AuthError);
    const job = await withAccount(other, other.get("user"), () =>
      performJob("image", "guard", "hash", 10000, async () => {
        await assert.rejects(remove(h, "user"), AuthError);
        return {};
      }),
    );
    const stop = acquire(other, "recovery:" + job.nonce);
    try {
      await assert.rejects(remove(h, "user"), AuthError);
    } finally {
      stop();
    }
    assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
    await remove(h, "user");
  } finally {
    other.close();
  }
});

test("a reused ID cannot recover jobs or activity from the archived account", async (t) => {
  const h = await fixture(t);
  const a = h.add({ id: "original", provider: "codex", mode: "system" });
  const job = await withAccount(h, a, () =>
    performJob("image", "one", "hash", 10000, async () => ({ note: "retained" })),
  );
  h.event(a.id, "image", "ok");
  await remove(h, a.id);
  h.add({ id: a.id, provider: a.provider, mode: a.mode });
  const saved = lookupJob(h, "image", { nonce: job.nonce });
  assert.equal(saved.note, "retained");
  assert.match(saved.accountId, /^removed-/);
  assert.equal(h.snapshot().recent[0].accountId, saved.accountId);
  assert.equal(h.list().length, 1);
  assert.throws(() => h.get(saved.accountId), /Unknown/);
  assert.throws(() => h.update(saved.accountId, { enabled: true }), /Unknown/);
  assert.throws(() => h.candidates("codex", "chat", saved.accountId), /Unknown/);
  assert.throws(() => replayJob(h, "image", "one", "hash", { account: a.id }), /different account/);
  assert.equal(replayJob(h, "image", "one", "hash").nonce, job.nonce);
  assert.deepEqual(h.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("file-backed video receipts stay addressable without consulting a replacement account", async (t) => {
  const h = await fixture(t);
  h.add({ id: "one", provider: "muse" });
  const nonce = "mock-video-001";
  const dir = path.join(h.state, "video-jobs");
  await fs.mkdir(dir);
  const file = path.join(dir, nonce + ".json");
  const data = {
    nonce,
    accountId: "one",
    sessionId: "session",
    provider: "muse",
    mode: "video",
    startedAt: new Date().toISOString(),
    status: "running",
    pid: process.pid,
    deadline: Date.now() + 60000,
    cwd: path.join(h.state, "media", nonce),
  };
  await fs.writeFile(file, JSON.stringify(data));
  await assert.rejects(remove(h, "one"), AuthError);
  data.status = "unknown";
  await fs.writeFile(file, JSON.stringify(data));
  await remove(h, "one");
  h.add({ id: "one", provider: "muse" });
  let consulted = 0;
  const check = (account) =>
    withHub(h, () =>
      videoStatus({ stateDir: h.state, nonce, account }, () => {
        consulted++;
      }),
    );
  const saved = await check();
  assert.match(saved.accountId, /^removed-/);
  assert.equal(saved.status, "unknown");
  const history = await withHub(h, () => listRequests({ stateDir: h.state, nonce }));
  assert.equal(history.requests[0].accountId, saved.accountId);
  assert.equal(consulted, 0);
  await assert.rejects(check("one"), /different account/);
  assert.equal(await fs.readFile(file, "utf8"), JSON.stringify(data));
});
