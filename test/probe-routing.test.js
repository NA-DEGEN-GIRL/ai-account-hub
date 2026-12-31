import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { environment } from "../src/hub/context.js";
import { probe, route } from "../src/hub/accounts.js";
import { changeLogin } from "../src/hub/auth.js";
import { removeAccount } from "../src/hub/remove-account.js";
import { acquire } from "../src/hub/locks.js";
import { IS_WINDOWS, installFakeClis, shellQuote, tempDir } from "./helpers.js";

async function fixture(t) {
  let hub;
  t.after(() => hub?.close());
  hub = new Hub(await tempDir(t, "hub-probe-routing-"));
  return hub;
}

for (const replace of [false, true]) {
  test("routing skips a queued account " + (replace ? "replaced under the same ID" : "removed before probing"), async (t) => {
    const hub = await fixture(t);
    const provider = "codex";
    const order = ["first", "second", "third"];
    for (const id of order) hub.add({ provider, id });
    hub.setRoute({ provider, purpose: "chat", order });
    const seen = [];
    const check = async (_, a) => {
      seen.push(a.id);
      if (a.id !== "first") return "ready";
      await removeAccount(hub, { id: "second", expectedCallId: "second", confirm: true });
      if (replace) hub.add({ provider, id: "second" });
      return "quota-exhausted";
    };
    assert.equal(await route(hub, { provider, check }, (a) => a.id), "third");
    assert.deepEqual(seen, ["first", "third"]);
  });
}

async function mockProbes(t, hub) {
  const bin = await installFakeClis(t);
  const script = path.join(bin, "status.cjs");
  await fs.writeFile(
    script,
    [
      'const command = process.argv.slice(2).join(" ");',
      'if (command === "app-server --listen stdio://") process.exit(1);',
      'if (command === "plugin list --json") console.log("[]");',
      "else {",
      '  const r = require(require("node:path").join(process.env.HOME, "status.json"));',
      "  if (r.command !== command) process.exit(99);",
      "  process.stdout.write(r.stdout);",
      "  process.stderr.write(r.stderr);",
      "  process.exitCode = r.code;",
      "}",
    ].join("\n"),
  );
  for (const exe of ["codex", "claude", "agy"]) {
    if (IS_WINDOWS)
      await fs.writeFile(
        path.join(bin, exe + ".cmd"),
        '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n',
      );
    else
      await fs.writeFile(
        path.join(bin, exe),
        "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(script) + ' "$@"\n',
        { mode: 0o755 },
      );
  }
  return (a, command, code, stdout, stderr = "") =>
    fs.writeFile(
      path.join(environment(hub, a).HOME, "status.json"),
      JSON.stringify({ command, code, stdout, stderr }),
    );
}

test("logout requires the provider's signed-out response, even when a failed status command exits 1", async (t) => {
  const hub = await fixture(t);
  const reply = await mockProbes(t, hub);
  const cases = [
    ["codex", "login status", "", "Not logged in\n"],
    ["claude", "auth status --json", '{"loggedIn":false,"authMethod":"none"}'],
    [
      "antigravity",
      "--no-server login --status",
      "",
      "Error: not signed in; run 'agy.exe login' to sign in\r\n",
    ],
    ["antigravity", "--no-server login --status", "", "Error: not signed in; run 'agy login' to sign in\n"],
  ];
  for (const [i, [provider, command, stdout, stderr]] of cases.entries()) {
    const a = hub.add({ id: "account-" + i, provider });
    const logout = () => changeLogin(hub, a, "logout", { end: async () => {} });
    await reply(a, command, 1, stdout, stderr);
    assert.equal(await logout(), "login-required", provider);
    await reply(a, command, 1, "", "Error: invalid configuration");
    await assert.rejects(logout(), /인증 상태/);
    assert.equal(hub.get(a.id).status, "probe-error");
    await reply(a, command, 2, stdout, stderr);
    assert.equal(await probe(hub, a), "probe-error");
  }
  const claude = hub.get("account-1");
  await reply(claude, "auth status --json", 0, "{}");
  assert.equal(await probe(hub, claude), "probe-error");
  await reply(claude, "auth status --json", 1, '{"loggedIn":false,"error":"unavailable"}');
  assert.equal(await probe(hub, claude), "probe-error");
});

test("analysis skips a CLI profile using an API key or an unknown authentication method", async (t) => {
  const hub = await fixture(t);
  const reply = await mockProbes(t, hub);
  const a = hub.add({ id: "outside-login", provider: "codex" });
  for (const [label, reason] of [
    ["Logged in using an API key", "api-login"],
    ["Logged in using OPENAI_API_KEY", "api-login"],
    ["Authenticated", "probe-error"],
    ["", "probe-error"],
  ]) {
    await reply(a, "login status", 0, "", label);
    await assert.rejects(
      route(hub, { provider: "codex", purpose: "analysis", account: a.id }, () => assert.fail("submitted")),
      new RegExp("outside-login=" + reason),
    );
  }
});

test("a missing video plugin skips analysis without marking ordinary chat unavailable", async (t) => {
  const hub = await fixture(t);
  const reply = await mockProbes(t, hub);
  const a = hub.add({ id: "login", provider: "codex" });
  await reply(a, "login status", 0, "", "Logged in using ChatGPT\n");
  await assert.rejects(
    route(hub, { provider: "codex", purpose: "analysis" }, () => assert.fail("submitted")),
    /login=plugin-missing/,
  );
  assert.equal(hub.get(a.id).status, "ready");
  assert.equal(await route(hub, { provider: "codex" }, (account) => account.id), a.id);
});

async function mediaFixture(t) {
  const hub = await fixture(t);
  for (const id of ["first", "second"]) hub.add({ provider: "muse", id });
  hub.setRoute({ provider: "muse", purpose: "video", order: ["first", "second"] });
  return hub;
}

test("a busy preferred account gets a fresh probe if its fallback is signed out", async (t) => {
  const hub = await mediaFixture(t);
  const release = acquire(hub, "media:first");
  const checks = [],
    submissions = [];
  let timer;
  try {
    const check = async (h, a) => {
      checks.push(a.id);
      if (a.id === "second") {
        timer = setTimeout(release, 100);
        return "login-required";
      }
      return "ready";
    };
    await route(
      hub,
      { provider: "muse", purpose: "video", check, signal: AbortSignal.timeout(5000) },
      (a) => {
        assert.equal(acquire(hub, "media:" + a.id), null);
        submissions.push(a.id);
      },
    );
    assert.deepEqual(checks, ["first", "second", "first"]);
    assert.deepEqual(submissions, ["first"]);
    assert.equal(hub.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
  } finally {
    clearTimeout(timer);
    release();
  }
});

test("a queued request takes whichever media slot opens, and respects cancellation while still waiting", async (t) => {
  const hub = await mediaFixture(t);
  let first = acquire(hub, "media:first");
  const second = acquire(hub, "media:second");
  let timer;
  try {
    const opts = { provider: "muse", purpose: "video", check: async () => "ready" };
    timer = setTimeout(first, 850);
    assert.equal(await route(hub, { ...opts, signal: AbortSignal.timeout(5000) }, (a) => a.id), "first");
    first = acquire(hub, "media:first");
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 850);
    await assert.rejects(
      route(hub, { ...opts, signal: controller.signal }, () => assert.fail("submitted")),
      { name: "AbortError" },
    );
    assert.equal(hub.db.prepare("SELECT count(*) n FROM lease").get().n, 2);
  } finally {
    clearTimeout(timer);
    first();
    second();
  }
});
