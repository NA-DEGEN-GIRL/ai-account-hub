import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Hub, cliProviders } from "../src/hub/store.js";
import { current, environment, withAccount } from "../src/hub/context.js";
import { route, NotSubmitted } from "../src/hub/accounts.js";
import { childEnv, runCommand } from "../src/process.js";
import { listen, serviceToken } from "../src/hub/web.js";

const setup = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-hub-"));
  const hub = new Hub(dir);
  t.after(() => {
    hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return hub;
};
for (const provider of cliProviders)
  test(provider + " isolates two actual child processes", async (t) => {
    const h = setup(t);
    const accounts = ["a", "b"].map((id) => h.add({ provider, id }));
    const vars = {
      OPENAI_API_KEY: "poison",
      CODEX_API_KEY: "poison",
      CLAUDECODE: "poison",
      XAI_API_KEY: "poison",
      MUSE_AUTH_PATH: "poison",
      CODEX_HOME: "poison",
      HUB_KEY_SECRET: "poison",
      PATH: process.env.PATH,
    };
    const outputs = await Promise.all(
      accounts.map((a) =>
        withAccount(h, a, async () => {
          const env = environment(h, a, vars);
          assert.ok(!Object.values(env).includes("poison"));
          const result = await runCommand(process.execPath, [
            "-e",
            "console.log(JSON.stringify([process.env.HOME,process.env.USERPROFILE,process.env.CODEX_HOME,process.env.XAI_API_KEY]))",
          ]);
          assert.equal(current().account.id, a.id);
          const [home, user, codex, key] = JSON.parse(result.stdout);
          assert.equal(home, path.join(h.profiles, a.id));
          assert.equal(home, user);
          assert.equal(key, null);
          assert.equal(codex, provider === "codex" ? path.join(home, ".codex") : null);
          assert.equal(childEnv().HUB_KEY_SECRET, undefined);
          return home;
        }),
      ),
    );
    assert.notEqual(...outputs);
    assert.equal(current(), undefined);
  });
test("routes survive reopening, override defaults, enforce pins, avoid automatic billing changes", async (t) => {
  const h = setup(t);
  for (const id of ["one", "two"]) h.add({ provider: "codex", id });
  h.add({ provider: "codex", mode: "key", keyRef: "HUB_KEY_API", id: "api", priority: 200 });
  const ids = () => h.candidates("codex", "image").map((a) => a.id);
  assert.deepEqual(ids(), ["one", "two"]);
  h.setRoute({ provider: "codex", purpose: "image", order: ["two", "one", "api"] });
  const h2 = new Hub(h.home);
  try {
    assert.deepEqual(h2.routes()[0].order, ids());
  } finally {
    h2.close();
  }
  assert.throws(() => h.setRoute({ provider: "codex", purpose: "analysis", order: ["api"] }), /Incompatible/);
  assert.deepEqual(
    h.candidates("codex", "analysis").map((a) => a.id),
    ["one", "two"],
  );
  assert.throws(() => h.setRoute({ provider: "muse", purpose: "video", order: ["two"] }));
  assert.throws(() => h.setRoute({ provider: "codex", purpose: "image", order: ["two", "two"] }));
  assert.deepEqual(ids(), ["two", "one", "api"]);
  const plan = {
    provider: "codex",
    purpose: "image",
    check: async (h, a) => (a.id === "two" ? "login-required" : "ready"),
  };
  assert.equal(await route(h, plan, (a) => a.id), "one");
  await assert.rejects(
    route(h, { ...plan, account: "two" }, () => assert.fail()),
    /No available/,
  );
  h.update("one", { enabled: false });
  assert.deepEqual(ids(), ["two", "api"]);
  assert.throws(() => h.candidates("codex", "chat", "one"));
});
test("failover requires clear non-acceptance, exceptions after submission never resubmit", async (t) => {
  const h = setup(t);
  for (const id of ["one", "two"]) h.add({ provider: "muse", id });
  const opts = { provider: "muse", purpose: "video", check: async () => "ready" };
  let attempts = 0;
  await assert.rejects(
    route(h, opts, () => {
      attempts++;
      throw Error("429 timeout");
    }),
    /429/,
  );
  assert.equal(attempts, 1);
  assert.equal(
    await route(h, opts, (a) => {
      if (a.id === "one") throw new NotSubmitted();
      return a.id;
    }),
    "two",
  );
  assert.equal(h.snapshot().recent.length, 3);
  await assert.rejects(
    route(h, { ...opts, signal: AbortSignal.abort() }, () => assert.fail()),
    /abort/i,
  );
});
test("only names of dedicated key references are stored and only the selected key is exported", (t) => {
  const h = setup(t);
  const a = h.add({ id: "api", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST" });
  const env = environment(h, a, { HUB_KEY_TEST: "mock-value", HUB_KEY_OTHER: "ignored" });
  assert.equal(env.CODEX_API_KEY, "mock-value");
  assert.equal(env.HUB_KEY_OTHER, undefined);
  assert.ok(!JSON.stringify(h.snapshot()).includes("mock-value"));
  for (const id of ["..", "a/../b", "nul", "COM1", "case:A", ""])
    assert.throws(() => h.add({ id, provider: "muse" }));
  assert.throws(() => h.add({ id: "other", mode: "key", provider: "grok", keyRef: "PATH" }));
  h.add({ id: "sys", provider: "grok", mode: "system" });
  assert.throws(() => h.add({ id: "sys2", provider: "grok", mode: "system" }));
});
async function dashboard(t) {
  const h = setup(t);
  const server = await listen(h, 0);
  t.after(() => server.close());
  const { port } = server.address();
  return { h, port, url: "http://127.0.0.1:" + port };
}

test("the local dashboard opens directly and exposes neither service secret", async (t) => {
  const { h, url } = await dashboard(t);
  assert.equal(fs.existsSync(path.join(h.home, "admin.secret")), false);
  const secrets = [serviceToken(h), serviceToken(h, "mcp")];
  const read = async (route, headers) => {
    const response = await fetch(url + route, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const text = await response.text();
    for (const token of secrets) assert.ok(!text.includes(token));
    return text;
  };
  const html = await read("/");
  assert.match(html, /계정 관리/);
  assert.doesNotMatch(html, /id="(?:gate|auth|logout)"|관리자 인증|token admin/);
  const masked = html.match(/<input\b[^>]*\btype="password"[^>]*>/gi) ?? [];
  assert.deepEqual(masked.map((tag) => tag.match(/\bid="([^"]+)"/)?.[1]), ["newKey", "replacementKey"]);
  for (const tag of masked) {
    assert.match(tag, /\bautocomplete="off"/);
    assert.doesNotMatch(tag, /\b(?:name|value)=/);
  }
  const script = await read("/app.js");
  assert.doesNotMatch(script, /sessionStorage\.(?:getItem|setItem)|Bearer /);
  const summary = await read("/api/summary", { "X-AI-Hub": "local-ui" });
  assert.deepEqual(JSON.parse(summary).accounts, []);
});

test("local UI checks the exact Host, Origin, fetch metadata and explicit credentials", async (t) => {
  const { h, port, url } = await dashboard(t);
  // Unlike fetch, node:http preserves a deliberately mismatched Host header.
  const status = (headers, route = "/api/summary") =>
    new Promise((resolve, reject) => {
      http
        .get(url + route, { headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on("error", reject);
    });
  const ui = { "X-AI-Hub": "local-ui" };
  for (const route of ["/", "/app.js", "/style.css"])
    assert.equal(await status({ host: "other.example:" + port }, route), 403);
  assert.equal(await status({}), 401);
  assert.equal(await status({ "X-AI-Hub": "wrong" }), 401);
  assert.equal(await status({ ...ui, origin: url, "Sec-Fetch-Site": "same-origin" }), 200);
  assert.equal(await status({ ...ui, host: "localhost:" + port, origin: "http://localhost:" + port }), 200);
  for (const host of ["other.example:" + port, "127.0.0.1", "127.0.0.1:1"])
    assert.equal(await status({ ...ui, host }), 403, "Host " + host);
  for (const origin of [
    "",
    "null",
    "https://other.example",
    "http://localhost:" + port,
    "http://127.0.0.1:1",
  ])
    assert.equal(await status({ ...ui, origin }), 403, "Origin " + origin);
  for (const site of ["", "cross-site", "same-site", "none", "unknown"])
    assert.equal(await status({ ...ui, "Sec-Fetch-Site": site }), 403, "Sec-Fetch-Site " + site);
  assert.equal(fs.existsSync(path.join(h.home, "admin.secret")), false);
  for (const authorization of ["", "Bearer wrong", "Bearer " + serviceToken(h, "mcp")])
    assert.equal(await status({ ...ui, authorization }), 401);
});

test("local UI writes require the UI header, exact Origin and JSON", async (t) => {
  const { h, url } = await dashboard(t);
  const add = async (headers) => {
    const response = await fetch(url + "/api/accounts", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "muse", id: "preview" }),
    });
    return response.status;
  };
  const json = { "Content-Type": "application/json" };
  const ui = { ...json, "X-AI-Hub": "local-ui" };
  const sameOrigin = { ...ui, origin: url, "Sec-Fetch-Site": "same-origin" };
  assert.equal(await add({ ...json, origin: url }), 401);
  assert.equal(await add(ui), 403);
  for (const origin of ["", "null", "https://other.example"])
    assert.equal(await add({ ...sameOrigin, origin }), 403);
  assert.equal(await add({ ...sameOrigin, "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await add({ ...sameOrigin, authorization: "Bearer wrong" }), 401);
  assert.ok([400, 415].includes(await add({ ...sameOrigin, "Content-Type": "text/plain" })));
  assert.deepEqual(h.list(), []);
  assert.equal(await add(sameOrigin), 200);
  assert.equal(h.get("preview").provider, "muse");
  const change = async (route, data) => {
    const res = await fetch(url + route, {
      method: "POST",
      headers: sameOrigin,
      body: JSON.stringify(data),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const snapshot = await (await fetch(url + "/api/summary", { headers: ui })).json();
  const updated = await change("/api/update", {
    id: "preview",
    expectedRegistration: snapshot.accounts[0].registration,
    patch: { priority: 7 },
  });
  assert.equal(updated.accounts[0].priority, 7);
  const route = { provider: "muse", purpose: "video", order: ["preview"] };
  const saved = await change("/api/routes", { ...route, expectedRouteRevision: updated.routeRevisions.muse });
  assert.deepEqual(saved.routes, [route]);
  assert.equal(fs.existsSync(path.join(h.home, "admin.secret")), false);
});

test("the existing admin bearer still works independently of the local UI", async (t) => {
  const { h, url } = await dashboard(t);
  const headers = {
    "content-type": "Application/JSON ; charset=utf-8",
    authorization: "Bearer " + serviceToken(h),
  };
  const add = { method: "POST", headers, body: JSON.stringify({ provider: "muse", id: "preview" }) };
  assert.equal((await fetch(url + "/api/summary")).status, 401);
  assert.equal(
    (await fetch(url + "/api/accounts", { ...add, headers: { ...headers, origin: "https://other.example" } }))
      .status,
    403,
  );
  assert.equal(
    (
      await fetch(url + "/api/accounts", {
        ...add,
        headers: { ...headers, authorization: "Bearer " + serviceToken(h, "mcp") },
      })
    ).status,
    401,
  );
  assert.equal(h.list().length, 0);
  assert.equal((await fetch(url + "/api/accounts", add)).status, 200);
  assert.equal(h.get("preview").provider, "muse");
  for (const [route, data] of [
    ["update", { id: "preview", patch: { priority: 7 } }],
    ["names", { id: "preview", alias: "Legacy" }],
    ["routes", { provider: "muse", purpose: "video", order: ["preview"] }],
  ]) {
    const res = await fetch(url + "/api/" + route, { ...add, body: JSON.stringify(data) });
    assert.equal(res.status, 200);
  }
  assert.equal(h.get("preview").priority, 7);
  assert.deepEqual(h.routes()[0].order, ["preview"]);
  assert.ok(!(await (await fetch(url)).text()).includes(serviceToken(h)));
});

test("subscription limits are sanitized, stale limits expire, and a failed activity write cannot hide a result", async (t) => {
  const { publicLimits, exhausted } = await import("../src/hub/limits.js");
  const summary = publicLimits({
    accountId: "do-not-store",
    ordinaryUsageAllowed: false,
    rateLimits: {
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 5000 },
    },
  });
  assert.ok(!JSON.stringify(summary).includes("do-not-store"));
  assert.ok(exhausted(summary));
  assert.equal(exhausted(summary, Date.now() + 400000), false);
  const h = setup(t);
  h.add({ id: "codex", provider: "codex" });
  h.event = () => {
    throw Error("database busy");
  };
  assert.deepEqual(await route(h, { provider: "codex", check: async () => "ready" }, () => ({ ok: true })), {
    ok: true,
  });
});
test("all profiles redirect provider storage, Antigravity uses distinct file-backed credentials", (t) => {
  const hub = setup(t);
  const envs = ["a", "b"].map((id) => environment(hub, hub.add({ id, provider: "antigravity" })));
  for (const env of envs) {
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.ok(env.ANTIGRAVITY_APP_DATA_DIR.startsWith(env.HOME));
  }
  assert.notEqual(envs[0].ANTIGRAVITY_CREDENTIAL_SCOPE, envs[1].ANTIGRAVITY_CREDENTIAL_SCOPE);
});

test("the billing group stays fixed when its last enabled login is disabled", (t) => {
  const h = setup(t);
  h.add({ id: "login", provider: "codex", priority: 10 });
  h.add({ id: "key", provider: "codex", mode: "key", keyRef: "HUB_KEY_EXAMPLE", priority: 20 });
  h.update("login", { enabled: false });
  assert.throws(() => h.candidates("codex", "image"), /No enabled/);
  h.setRoute({ provider: "codex", purpose: "image", order: ["login", "key"] });
  assert.deepEqual(
    h.candidates("codex", "image").map((a) => a.id),
    ["key"],
  );
});
test("a busy media lease can fall back before submission, never after a handler started", async (t) => {
  const { acquire, BusyError } = await import("../src/hub/locks.js");
  const h = setup(t);
  for (const id of ["first", "second"]) h.add({ id, provider: "muse" });
  const opts = { provider: "muse", purpose: "video", check: async () => "ready" };
  const release = acquire(h, "media:first");
  const submitted = [];
  try {
    const who = await route(h, opts, (a) => {
      submitted.push(a.id);
      return a.id;
    });
    assert.equal(who, "second");
    assert.deepEqual(submitted, ["second"]);
  } finally {
    release();
  }
  await assert.rejects(
    route(h, opts, (a) => {
      submitted.push(a.id);
      throw new BusyError("downstream");
    }),
    /downstream/,
  );
  assert.deepEqual(submitted, ["second", "first"]);
});

test("allow preconfigured owner-only service.env, refuse a shared file on Linux", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-service-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "service.env");
  fs.writeFileSync(file, "HUB_KEY_EXAMPLE=unit-test\n", { mode: 0o600 });
  const h = new Hub(dir);
  h.close();
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o644);
    assert.throws(() => new Hub(dir), /owner-only/);
  }
});
test("the media lock rechecks an account that started cooling during probe", async (t) => {
  const h = setup(t);
  for (const id of ["a", "b"]) h.add({ provider: "muse", id });
  const plan = {
    provider: "muse",
    purpose: "video",
    check: async (db, a) => {
      if (a.id === "a") db.cool(a.id, 20000);
      return "ready";
    },
  };
  const actual = await route(h, plan, (a) => a.id);
  assert.equal(actual, "b");
});

test("waiting behind a normal probe preserves the explicitly preferred billing route", async (t) => {
  const h = setup(t);
  h.add({ provider: "codex", id: "first" });
  h.add({ provider: "codex", id: "backup" });
  h.setRoute({ provider: "codex", purpose: "chat", order: ["first", "backup"] });
  const { acquire } = await import("../src/hub/locks.js");
  const release = acquire(h, "probe:first");
  const timer = setTimeout(release, 450);
  try {
    assert.equal(await route(h, { provider: "codex", check: async () => "ready" }, (a) => a.id), "first");
  } finally {
    clearTimeout(timer);
    release();
  }
});

test("disabling the only key makes a remaining login usable without opting into paid API fallback", (t) => {
  const h = setup(t);
  h.add({ id: "api", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST_X", priority: 1, enabled: false });
  h.add({ id: "login", provider: "codex", priority: 2 });
  assert.deepEqual(
    h.candidates("codex", "image").map((a) => a.id),
    ["login"],
  );
});

test("an inactive key cannot mask a disabled subscription and silently turn on a second API key", (t) => {
  const h = setup(t);
  h.add({ provider: "codex", id: "old", mode: "key", keyRef: "HUB_KEY_OLD", enabled: false, priority: 10 });
  h.add({ provider: "codex", id: "login", priority: 20 });
  h.add({ provider: "codex", id: "new", mode: "key", keyRef: "HUB_KEY_NEW", priority: 30 });
  assert.deepEqual(
    h.candidates("codex", "image").map((a) => a.id),
    ["login"],
  );
  h.update("login", { enabled: false });
  assert.throws(() => h.candidates("codex", "image"), /explicit route/);
  h.setRoute({ provider: "codex", purpose: "image", order: ["new"] });
  assert.equal(h.candidates("codex", "image")[0].id, "new");
});
test("key-only login files do not activate key billing on subscription routes", async (t) => {
  const h = setup(t);
  const { localAuthStatus } = await import("../src/hub/context.js");
  const file = path.join(h.state, "auth.json");
  const env = { MUSE_AUTH_PATH: file, GROK_HOME: h.state };
  for (const [provider, document] of [
    ["muse", { providers: { meta: { api_key: "sample" } } }],
    ["grok", { one: { key: "sample" } }],
  ]) {
    fs.writeFileSync(file, JSON.stringify(document));
    assert.equal(localAuthStatus(env, provider), "api-login");
  }
  fs.writeFileSync(
    file,
    JSON.stringify({ providers: { meta: { api_key: "sample", access_token: "sample" } } }),
  );
  assert.equal(localAuthStatus(env, "muse"), "file-present");
  fs.writeFileSync(file, JSON.stringify({ one: { key: "sample", refresh_token: "sample" } }));
  assert.equal(localAuthStatus(env, "grok"), "file-present");
});
