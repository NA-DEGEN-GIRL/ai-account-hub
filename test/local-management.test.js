import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AuthError, authManager, changeLogin } from "../src/hub/auth.js";
import { current, withAccount } from "../src/hub/context.js";
import { readIdentity } from "../src/hub/identity.js";
import { normalizeLocalBaseUrl, normalizeLocalModel } from "../src/hub/local-config.js";
import { acquire, BusyError } from "../src/hub/locks.js";
import { removeAccount } from "../src/hub/remove-account.js";
import { Hub } from "../src/hub/store.js";
import { inventory, preview, requestSchema } from "../src/hub/transfer.js";
import { listen } from "../src/hub/web.js";

const local = {
  provider: "local",
  mode: "local",
  id: "desk",
  alias: "테스트",
  baseUrl: "http://localhost:12345/v1",
  model: "sample/model:latest",
};

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-local-"));
  const connections = [];
  function open() {
    const hub = new Hub(home);
    connections.push(hub);
    return hub;
  }
  t.after(() => {
    for (const hub of connections) hub.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { hub: open(), open };
}

test("local model addresses are canonical loopback /v1 endpoints only", () => {
  assert.equal(normalizeLocalBaseUrl(" http://LOCALHOST:12345/v1/ "), local.baseUrl);
  assert.equal(normalizeLocalBaseUrl("https://[::1]:443/v1"), "https://[::1]/v1");
  assert.equal(normalizeLocalBaseUrl("http://127.0.0.1/v1"), "http://127.0.0.1/v1");
  for (const host of [
    "user@localhost",
    "@localhost",
    "localhost@127.0.0.1",
    "localhost.",
    "localhost.example",
    "example.test",
    "0.0.0.0",
    "127.0.0.2",
    "127.1",
    "127.00.0.1",
    "2130706433",
    "0x7F000001",
    "%6Cocalhost",
    "192.168.1.1",
    "[::]",
    "[::ffff:127.0.0.1]",
    "localhost:0",
    "localhost:65536",
  ])
    assert.throws(() => normalizeLocalBaseUrl("http://" + host + "/v1"), host);
  for (const suffix of ["", "/", "/V1", "/v1?", "/v1#", "/v1?key=x", "/v1/a", "/a/../v1", "/v1//", "/v1\n#"])
    assert.throws(() => normalizeLocalBaseUrl("http://localhost" + suffix), suffix);
  assert.throws(() => normalizeLocalBaseUrl("file://localhost/v1"));
  assert.equal(normalizeLocalModel("  " + local.model + "  "), local.model);
  for (const bad of ["", " ", "bad\nid", "a\u0000b", "a\u200bb", "a".repeat(257), 3])
    assert.throws(() => normalizeLocalModel(bad));
});

test("local config is isolated, persists beside existing accounts and edits don't alter login or routing", (t) => {
  const { hub, open } = setup(t);
  const login = hub.add({ id: "other", provider: "codex" });
  hub.setRoute({ provider: "codex", purpose: "chat", order: ["other"] });
  // Simulate opening a database created before the local provider was added.
  hub.db.exec("DROP TABLE local_endpoint");
  const peer = open();
  assert.deepEqual(peer.get("other"), login);
  assert.deepEqual(peer.candidates("codex"), [login]);
  assert.equal(Object.hasOwn(login, "baseUrl"), false);
  const a = peer.add(local);
  assert.equal(a.keyRef, null);
  assert.deepEqual(hub.get(a.id), a);
  hub.add({ ...local, id: "backup", model: "backup" });
  hub.setNames(a.id, { callId: "main" });
  hub.setRoute({ provider: "local", purpose: "chat", order: ["backup", a.id] });
  hub.recordProbe(a.id, "ready");
  hub.cool(a.id, 30000);
  const edit = { baseUrl: "http://127.0.0.1:9999/v1/", model: "other/model", priority: 2 };
  const release = acquire(hub, "use:desk:chat");
  try {
    assert.throws(() => peer.update(a.id, edit), BusyError);
    assert.equal(hub.get(a.id).priority, a.priority);
  } finally {
    release();
  }
  const saved = peer.update(a.id, edit);
  assert.equal(saved.baseUrl, edit.baseUrl.slice(0, -1));
  assert.equal(saved.model, edit.model);
  assert.equal(saved.priority, 2);
  assert.equal(saved.status, "unchecked");
  assert.equal(saved.checkedAt, null);
  assert.equal(hub.cooling(a.id), false);
  assert.equal(hub.resolveId("main"), "desk");
  assert.deepEqual(
    hub.candidates("local").map((row) => row.id),
    ["backup", "desk"],
  );
  assert.equal(hub.defaultBilling("local").chat, "local");
  hub.update("backup", { enabled: false });
  assert.deepEqual(hub.candidates("local"), [saved]);
  assert.deepEqual(hub.candidates("codex"), [login]);
  for (const purpose of ["video", "image", "analysis", "search"])
    assert.throws(() => hub.setRoute({ provider: "local", purpose, order: ["desk"] }));
});

test("upgrading existing local accounts keeps server defaults and isolates optional effort", async (t) => {
  const { hub, open } = setup(t);
  hub.add(local);
  hub.db.exec("DROP TABLE local_effort");
  const peer = open();
  assert.equal(peer.get(local.id).effort, null);
  const second = peer.add({ ...local, id: "second", effort: "max" });
  assert.equal(hub.get(second.id).effort, "max");
  const saved = hub.update(local.id, { effort: "low" });
  assert.equal(peer.get(saved.id).effort, "low");
  const release = acquire(hub, "use:desk:chat");
  try {
    assert.throws(() => peer.update(local.id, { effort: null }), BusyError);
  } finally {
    release();
  }
  assert.equal(peer.update(local.id, { priority: 1 }).effort, "low");
  assert.equal(hub.update(local.id, { effort: null }).effort, null);
  assert.equal(peer.update(second.id, { model: "different" }).effort, null);
  assert.throws(() => hub.update(local.id, { effort: "unknown" }));
  assert.throws(() => hub.add({ provider: "codex", id: "other", effort: "low" }));
  hub.add({ provider: "codex", id: "other" });
  assert.throws(() => hub.update("other", { effort: "high" }));
  await removeAccount(hub, { id: second.id, expectedCallId: second.id, confirm: true });
  hub.update(local.id, { effort: "high" });
  await removeAccount(hub, { id: local.id, expectedCallId: local.id, confirm: true });
  assert.equal(hub.db.prepare("SELECT count(*) AS n FROM local_effort").get().n, 0);
});

test("model aliases migrate separately, collide only across models and clear on model changes or removal", async (t) => {
  const { hub, open } = setup(t);
  hub.add(local);
  hub.db.exec("DROP TABLE local_model_alias");
  const peer = open();
  assert.equal(peer.get(local.id).modelAlias, "");
  assert.equal(hub.update(local.id, { modelAlias: "  별명 " }).modelAlias, "별명");
  peer.add({ ...local, id: "second", modelAlias: "별명" });
  assert.throws(() => hub.add({ ...local, id: "third", model: "별명" }), /모델/);
  assert.throws(() => hub.add({ ...local, id: "third", model: "other", modelAlias: "별명" }), /모델/);
  peer.add({ ...local, id: "third", model: "other", enabled: false, modelAlias: "PrivateModel" });
  for (const modelAlias of ["OTHer", "privatemodel", "a\nb", "a".repeat(51)])
    assert.throws(() => hub.update(local.id, { modelAlias }));
  assert.equal(hub.update(local.id, { baseUrl: "http://localhost:2333/v1" }).modelAlias, "별명");
  assert.equal(hub.update(local.id, { model: "new" }).modelAlias, "");
  assert.equal(hub.update("second", { modelAlias: "" }).modelAlias, "");
  await removeAccount(peer, { id: "third", expectedCallId: "third", confirm: true });
  assert.equal(hub.db.prepare("SELECT count(*) AS n FROM local_model_alias").get().n, 0);
  assert.throws(() => hub.add({ id: "cloud", provider: "codex", modelAlias: "cloud" }));
});

test("local accounts never inherit login, private key, environment, profile or transfer state", async (t) => {
  const { hub } = setup(t);
  for (const patch of [
    { provider: "codex" },
    { mode: "profile" },
    { mode: "key", keyRef: "HUB_KEY_LOCAL" },
    { mode: "system" },
    { model: undefined },
    { baseUrl: undefined },
    { keyRef: "HUB_KEY_FAKE" },
    { key: "no" },
    { provider: "claude", mode: "profile" },
  ])
    assert.throws(() => hub.add({ ...local, ...patch }));
  const a = hub.add(local);
  assert.deepEqual(
    withAccount(hub, a, () => current().env),
    {},
  );
  assert.equal(await readIdentity(hub, a), null);
  for (const action of ["login", "logout", "relogin"]) {
    assert.throws(() => authManager(hub).begin({ id: a.id, action, confirm: true }), AuthError);
    await assert.rejects(changeLogin(hub, a, action), AuthError);
  }
  assert.equal(fs.existsSync(path.join(hub.home, ".private")), false);
  assert.deepEqual(fs.readdirSync(hub.profiles), []);
  const from = await inventory(hub, true),
    to = await inventory(hub);
  assert.deepEqual(from.accounts, []);
  assert.deepEqual(to.settings, []);
  assert.deepEqual(preview(from, to, "test").rows, []);
  for (const text of [local.baseUrl, local.model, local.alias])
    assert.equal(JSON.stringify([from, to]).includes(text), false);
  assert.throws(() =>
    requestSchema.parse({
      action: "settings",
      direction: "push",
      providers: ["local"],
      routes: true,
      defaults: false,
      stamp: "0".repeat(64),
    }),
  );
  const orphan = path.join(hub.profiles, a.id);
  fs.mkdirSync(orphan);
  hub.setRoute({ provider: "local", purpose: "chat", order: [a.id] });
  hub.event(a.id, "chat", "ok");
  await removeAccount(hub, { id: a.id, expectedCallId: a.id, confirm: true });
  assert.equal(fs.existsSync(orphan), true);
  assert.equal(hub.db.prepare("SELECT count(*) AS n FROM local_endpoint").get().n, 0);
  assert.deepEqual(hub.list(), []);
  assert.deepEqual(hub.routes()[0].order, []);
  assert.equal(hub.add({ id: a.id, provider: "codex", mode: "system" }).mode, "system");
  assert.throws(() => hub.update(a.id, { model: "ignored", enabled: false }));
  assert.equal(hub.get(a.id).enabled, true);
});

test("dashboard discovers models, persists edits and never follows model server redirects", async (t) => {
  const { hub } = setup(t);
  const api = await listen(hub, 0);
  const origin = "http://127.0.0.1:" + api.address().port;
  const hits = [];
  let redirect = false;
  const stub = http.createServer((req, res) => {
    hits.push([req.method, req.url, req.headers.authorization]);
    if (redirect) {
      res.writeHead(302, { Location: "/leak" });
      return res.end("server-private-message");
    }
    res.end(JSON.stringify({ data: [{ id: "small" }, { id: "large" }, { id: "small" }, { id: null }] }));
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    api.close();
    stub.close();
  });
  const baseUrl = "http://127.0.0.1:" + stub.address().port + "/v1";
  async function post(route, data, status = 200) {
    const response = await fetch(origin + "/api/" + route, {
      method: "POST",
      headers: { origin, "x-ai-hub": "local-ui", "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  await post("local/models", { baseUrl, key: "hidden" }, 400);
  await post("local/models", { baseUrl: "http://remote.test/v1" }, 400);
  assert.deepEqual(hits, []);
  assert.deepEqual(await post("local/models", { baseUrl }), {
    models: ["small", "large"],
    modelDetails: ["small", "large"].map((id) => ({ id, efforts: [], defaultEffort: null })),
  });
  assert.deepEqual(hits, [["GET", "/v1/models", undefined]]);
  const id = local.id;
  const {
    accounts: [created],
  } = await post("accounts", { ...local, baseUrl, model: "small" });
  assert.equal(created.baseUrl, baseUrl);
  assert.equal(created.alias, local.alias);
  assert.equal(created.model, "small");
  const target = { id, expectedRegistration: created.registration };
  assert.equal((await post("probe", target)).accounts[0].status, "ready");
  await post("update", { ...target, patch: { baseUrl: "http://remote.test/v1", model: "other" } }, 400);
  assert.equal(hub.get(id).model, "small");
  const {
    accounts: [edited],
  } = await post("update", { ...target, patch: { baseUrl, model: "large" } });
  assert.equal(edited.status, "unchecked");
  assert.equal(edited.model, "large");
  assert.equal(edited.alias, created.alias);
  assert.equal(edited.registration, created.registration);
  assert.deepEqual(await post("identity", { id }), { identity: null });
  await post("auth", { ...target, confirm: true, action: "login" }, 400);
  await post("private-key/add", { provider: "local", mode: "key", id: "other", key: "hidden" }, 400);
  redirect = true;
  const failed = await post("local/models", { baseUrl }, 502);
  assert.doesNotMatch(failed.error, /server-private-message/);
  assert.equal(hits.length, 3);
  assert.equal(
    hits.some(([, url]) => url !== "/v1/models"),
    false,
  );
});
