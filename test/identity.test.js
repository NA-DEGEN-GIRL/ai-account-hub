import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { installFakeClis, IS_WINDOWS, shellQuote, tempDir } from "./helpers.js";
import { readIdentity } from "../src/hub/identity.js";
import { environment } from "../src/hub/context.js";

const profile = (provider, id = provider + "-a") => ({ provider, id, mode: "profile" });
async function fixture(t) {
  const home = await tempDir(t, "hub-identity-");
  return { state: home, profiles: path.join(home, "profiles") };
}
async function setJSON(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data));
}
const codexLogin = (email) => ({
  auth_mode: "chatgpt",
  tokens: {
    id_token:
      "header." + Buffer.from(JSON.stringify({ email, sub: "opaque" })).toString("base64url") + ".sig",
    access_token: "private",
    account_id: "opaque",
  },
});

test("Codex reads only the selected profile's ID token email and forgets it immediately upon logout", async (t) => {
  const hub = await fixture(t);
  const one = profile("codex"),
    two = profile("codex", "codex-b");
  const file = (a) => path.join(environment(hub, a).CODEX_HOME, "auth.json");
  await setJSON(file(one), codexLogin("one+work@example.test"));
  await setJSON(file(two), codexLogin("two@example.test"));
  assert.deepEqual(await Promise.all([readIdentity(hub, one), readIdentity(hub, two)]), [
    "one+work@example.test",
    "two@example.test",
  ]);
  await fs.unlink(file(one));
  assert.equal(await readIdentity(hub, one), null);
  for (const value of [
    { ...codexLogin("past@example.test"), auth_mode: "apikey" },
    { auth_mode: "chatgpt", tokens: { id_token: "private" } },
    { auth_mode: "chatgpt", tokens: { access_token: "private", id_token: "x.bad.y" } },
    codexLogin("sk-private"),
    codexLogin("name@example.test\nSECRET"),
    codexLogin("<br>@example.test"),
    codexLogin(null),
  ]) {
    await setJSON(file(one), value);
    assert.equal(await readIdentity(hub, one), null);
  }
  await fs.writeFile(file(one), "invalid private JSON");
  assert.equal(await readIdentity(hub, one), null);
});

test("Muse uses the current Meta login email, omitting unrelated, API-only and oversized credentials", async (t) => {
  const hub = await fixture(t);
  const a = profile("muse");
  const file = environment(hub, a).MUSE_AUTH_PATH;
  const save = (meta) =>
    setJSON(file, {
      providers: { meta, other: { user_email: "other@example.test", access_token: "private" } },
    });
  await save({ user_email: "user@example.test", access_token: "private", api_key: "private" });
  assert.equal(await readIdentity(hub, a), "user@example.test");
  await save({ user_email: "old@example.test", api_key: "private" });
  assert.equal(await readIdentity(hub, a), null);
  await save({ access_token: "private", user_full_name: "unknown", user_id: "opaque" });
  assert.equal(await readIdentity(hub, a), null);
  await save({ user_email: "old@example.test", access_token: "x".repeat(1024 * 1024) });
  assert.equal(await readIdentity(hub, a), null);
  assert.equal(await readIdentity({}, { provider: "muse", mode: "key", keyRef: "HUB_KEY_A" }), null);
  await assert.rejects(readIdentity(hub, a, AbortSignal.abort()), { name: "AbortError" });
});

async function mockStatus(t) {
  const bin = await installFakeClis(t);
  const script = path.join(bin, "status.cjs");
  await fs.writeFile(
    script,
    [
      'const { readFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      'const data = JSON.parse(readFileSync(join(process.env.HOME, "reply.json"), "utf8"));',
      'if (process.argv.slice(2).join(" ") !== data.expected) process.exit(3);',
      'process.stderr.write("Signed in as decoy@example.test (Google account).\\n");',
      "process.stdout.write(data.stdout);",
      "process.exitCode = data.code;",
    ].join("\n"),
  );
  for (const exe of ["claude", "grok", "agy"]) {
    if (IS_WINDOWS) {
      await fs.writeFile(
        path.join(bin, exe + ".cmd"),
        '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n',
      );
    } else {
      await fs.writeFile(
        path.join(bin, exe),
        "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(script) + ' "$@"\n',
        { mode: 0o755 },
      );
    }
  }
}

test("CLI status selects authenticated identities only, isolated by profile even in concurrent reads", async (t) => {
  const hub = await fixture(t);
  await mockStatus(t);
  const inputs = [
    ["claude", "auth status --json", { loggedIn: true, email: "me@example.test" }, "me@example.test"],
    ["claude", "auth status --json", { loggedIn: false, email: "old@example.test" }, null],
    [
      "claude",
      "auth status --json",
      { loggedIn: true, authMethod: "api_key", email: "old@example.test" },
      null,
    ],
    [
      "grok",
      "whoami --format json",
      { isAuthenticated: true, userInfo: { email: "g@example.test", userId: "private" } },
      "g@example.test",
    ],
    [
      "grok",
      "whoami --format json",
      { isAuthenticated: false, userInfo: { email: "old@example.test" } },
      null,
    ],
    ["grok", "whoami --format json", "not json secret@example.test", null],
    [
      "antigravity",
      "--no-server login --status",
      "Signed in as a@example.test (Google Account).\r\n",
      "a@example.test",
    ],
    ["antigravity", "--no-server login --status", "Login failed for old@example.test", null],
    ["antigravity", "--no-server login --status", "Signed in as old@example.test (Google Account).", null, 1],
  ];
  for (let i = 0; i < inputs.length; i += 3) {
    await Promise.all(
      inputs.slice(i, i + 3).map(async ([provider, expected, output, result, code = 0], j) => {
        const a = profile(provider, "test-" + (i + j));
        const stdout = typeof output === "string" ? output : JSON.stringify(output);
        await setJSON(path.join(environment(hub, a).HOME, "reply.json"), { expected, stdout, code });
        assert.equal(await readIdentity(hub, a), result);
      }),
    );
  }
});
