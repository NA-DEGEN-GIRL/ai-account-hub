import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { statSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { acquire } from "../src/hub/locks.js";
import { readSettings, saveDefaults } from "../src/hub/model-defaults.js";
import { managePrivateKey, resolveApiKey } from "../src/hub/private-keys.js";
import { inventory, prepare, preview, receive } from "../src/hub/transfer.js";
import { exchange, serveTransfer, sshArgs, frames, send } from "../src/hub/transfer-ssh.js";
import { IS_WINDOWS, tempDir, installFakeClis, npmShim, shellQuote } from "./helpers.js";

const destination = { host: "hub-test", port: 4766 };
const opts = { names: true, credentials: true, routes: false, defaults: false };
const fake = "fake-login-not-for-display";
test("remote rejection cannot leave local identity probes holding a lease", async (t) => {
  const { from } = await setup(t);
  add(from, "first", "claude");
  const input = new PassThrough(), output = new PassThrough();
  const result = exchange(from, { ...destination, request: { action: "preview" } }, input, output);
  input.end('{"error":"busy"}\n');
  await assert.rejects(result, /busy/);
  assert.equal(from.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
  input.destroy();
  output.destroy();
});

test("an interrupted SSH stream cannot continue with the remaining profiles", async (t) => {
  const { from, to } = await setup(t);
  add(from, "first");
  add(from, "second");
  const input = new PassThrough(),
    output = new PassThrough();
  const receiveJob = serveTransfer(to, input, output);
  const target = (await frames(output).next()).value;
  const source = await inventory(from, true);
  const { stamp } = preview(source, target, destination);
  const packet = await prepare(from, source, target, destination, {
    action: "apply",
    stamp,
    ids: ["first", "second"],
    options: opts,
  });
  await send(input, packet);
  input.end();
  await assert.rejects(receiveJob, { name: "AbortError" });
  assert.equal(
    to.list().some((a) => a.id === "second" || a.enabled),
    false,
  );
  assert.equal(to.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
  output.destroy();
});
test("unsupported login files and conflicting remote billing are flagged before transmission", async (t) => {
  const { from, to } = await setup(t);
  const file = path.join(add(from, "one"), "auth.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  delete data.tokens.refresh_token;
  writeFileSync(file, JSON.stringify(data));
  const source = await inventory(from, true);
  assert.equal(source.accounts[0].portable, false);
  to.add({
    id: "target-api",
    provider: "codex",
    mode: "key",
    keyRef: "HUB_KEY_BILLING",
    priority: 9999,
  });
  assert.equal(preview(source, await inventory(to), destination).rows[0].status, "billing");
});
async function setup(t) {
  const bin = await installFakeClis(t);
  const cmd = path.join(bin, "login-status.cjs");
  writeFileSync(
    cmd,
    [
      'const fs=require("node:fs"),path=require("node:path");',
      'if(process.argv.slice(2).join(" ")==="login status"){if(!process.env.CODEX_HOME||process.env.CODEX_HOME.includes("reject")) process.exit(1);process.exit(0)}',
      'if(process.argv.slice(2).join(" ")!=="auth status --json")process.exit(1);',
      "const dir=process.env.CLAUDE_CONFIG_DIR;",
      'if(!fs.existsSync(path.join(dir,".credentials.json")))process.exit(1);',
      'const info=JSON.parse(fs.readFileSync(path.join(dir,".claude.json"))).oauthAccount;',
      "console.log(JSON.stringify({loggedIn:true,email:info.emailAddress}));",
    ].join("\n"),
  );
  for (const name of ["codex", "claude"]) {
    if (IS_WINDOWS) writeFileSync(path.join(bin, name + ".cmd"), npmShim(path.basename(cmd)));
    else
      writeFileSync(
        path.join(bin, name),
        "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(cmd) + ' "$@"\n',
        { mode: 0o755 },
      );
  }
  t.after(() => {
    from.close();
    to.close();
  });
  const root = await tempDir(t, "hub-transfer-");
  const from = new Hub(path.join(root, "source")),
    to = new Hub(path.join(root, "dest"));
  return { from, to };
}
function add(hub, id, provider = "codex", name = id) {
  hub.add({ id, provider, alias: "Label " + id });
  const dir = path.join(hub.profiles, id, "." + provider);
  mkdirSync(dir, { recursive: true });
  const email = name + "@example.test";
  const json = (p, x) => writeFileSync(path.join(dir, p), JSON.stringify(x));
  if (provider === "codex") {
    json("auth.json", {
      auth_mode: "chatgpt",
      extraSecret: "do-not-copy",
      tokens: {
        access_token: fake,
        refresh_token: fake,
        account_id: name,
        id_token: "h." + Buffer.from(JSON.stringify({ email, sub: name })).toString("base64url") + ".s",
      },
    });
  } else {
    json(".credentials.json", {
      other: { key: "do-not-copy" },
      claudeAiOauth: {
        accessToken: fake,
        refreshToken: fake,
        expiresAt: Date.now() + 500000,
        scopes: ["user:inference"],
      },
    });
    json(".claude.json", {
      oauthAccount: {
        emailAddress: email,
        accountUuid: randomUUID(),
        organizationUuid: randomUUID(),
      },
      projects: { notes: "do-not-copy" },
    });
  }
  return dir;
}
async function roundtrip(from, to, request) {
  const send = new PassThrough(),
    back = new PassThrough();
  try {
    const [result] = await Promise.all([
      exchange(from, { ...destination, request }, back, send),
      serveTransfer(to, send, back),
    ]);
    return result;
  } finally {
    send.destroy();
    back.destroy();
  }
}
test("two-party transfer keeps duplicate logins, skips missing keys and disambiguates call IDs and orphan folders", async (t) => {
  const { from, to } = await setup(t);
  const original = add(from, "one"),
    originalData = readFileSync(path.join(original, "auth.json"), "utf8");
  add(from, "two", "claude");
  add(from, "already");
  const keyRef = "HUB_KEY_MISSING_" + randomUUID().replaceAll("-", "").toUpperCase();
  from.add({ provider: "codex", mode: "key", keyRef, id: "key" });
  from.setNames("one", { callId: "display" });
  add(to, "different", "codex", "already");
  to.setNames("different", { callId: "display" });
  to.setNames("different", { callId: "new-display" });
  mkdirSync(path.join(to.profiles, "display-2"));
  const p = await roundtrip(from, to, { action: "preview" });
  const rows = Object.fromEntries(p.rows.map((a) => [a.id, a]));
  assert.equal(rows.display.targetId, "display-3");
  assert.equal(rows.already.status, "duplicate");
  assert.equal(rows.key.apiKey, true);
  assert.equal(rows.key.status, "missing-key");
  assert.equal(rows.key.portable, false);
  assert.equal(rows.two.portable, true);
  assert.equal(to.list().length, 1);
  const r = await roundtrip(from, to, {
    action: "apply",
    stamp: p.stamp,
    ids: ["display", "two"],
    options: { ...opts, routes: true },
  });
  assert.deepEqual(
    r.results.map((x) => x.status),
    ["copied", "copied"],
  );
  assert.equal(r.routes, 6);
  assert.equal(to.get("two").enabled, true);
  assert.equal(to.get("display-3").status, "ready");
  assert.deepEqual(
    to.candidates("codex").map((a) => a.id),
    ["different", "display-3"],
  );
  assert.equal(readFileSync(path.join(original, "auth.json"), "utf8"), originalData);
  assert.doesNotMatch(JSON.stringify([p, r, to.snapshot()]), /fake-login|do-not-copy/);
  for (const f of [
    "two/.claude/.credentials.json",
    "two/.claude/.claude.json",
    "display-3/.codex/auth.json",
  ]) {
    const file = path.join(to.profiles, f);
    assert.doesNotMatch(readFileSync(file, "utf8"), /do-not-copy/);
    if (!IS_WINDOWS) assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const repeated = await roundtrip(from, to, { action: "preview" });
  assert.equal(repeated.rows.filter((x) => x.status === "duplicate").length, 3);
});
test("a mixed transfer keeps login settings without activating a copied key or importing paid routes", async (t) => {
  const { from, to } = await setup(t);
  add(from, "login");
  const provider = "codex",
    key = "fake-mixed-transfer-key";
  await managePrivateKey(from, "add", {
    provider,
    id: "metered",
    mode: "key",
    key,
  });
  from.setRoute({ provider, purpose: "chat", order: ["login", "metered"] });
  from.setRoute({ provider, purpose: "image", order: ["metered"] });
  from.setRoute({ provider, purpose: "analysis", order: ["login"] });
  const defaults = { chat: { model: "gpt-6.3-astra", effort: "high" } };
  saveDefaults(from, { provider, defaults, expectedRevision: 0 });
  const p = await roundtrip(from, to, { action: "preview" });
  const result = await roundtrip(from, to, {
    action: "apply",
    stamp: p.stamp,
    ids: ["metered", "login"],
    options: { ...opts, apiKeys: true, routes: true, defaults: true },
  });
  assert.deepEqual(
    result.results.map((r) => r.status),
    ["copied", "copied"],
  );
  assert.equal(to.get("login").enabled, true);
  assert.equal(to.get("metered").enabled, false);
  assert.equal(resolveApiKey(to, to.get("metered")), key);
  assert.equal(from.get("metered").enabled, true);
  assert.deepEqual(readSettings(to, provider).defaults, defaults);
  assert.deepEqual(to.routes(), [{ provider, purpose: "analysis", order: ["login"] }]);
  for (const purpose of ["chat", "image", "analysis", "audio", "sound"])
    assert.deepEqual(
      to.candidates(provider, purpose).map((a) => a.id),
      ["login"],
    );
  assert.doesNotMatch(JSON.stringify([p, result, to.snapshot()]), /fake-login|fake-mixed-transfer-key/);
});
test("a failed status check removes only the files it created, never activates the profile or overrides routes", async (t) => {
  const { from, to } = await setup(t);
  add(from, "reject");
  add(from, "other");
  const p = await roundtrip(from, to, { action: "preview" });
  const r = await roundtrip(from, to, {
    action: "apply",
    stamp: p.stamp,
    ids: ["reject", "other"],
    options: { ...opts, routes: true },
  });
  assert.deepEqual(
    r.results.map((x) => x.status),
    ["login", "copied"],
  );
  assert.ok(r.skipped);
  assert.equal(to.get("reject").enabled, false);
  assert.equal(existsSync(path.join(to.profiles, "reject", ".codex", "auth.json")), false);
  assert.deepEqual(to.routes(), []);
});
test("metadata-only transfers never include credentials and don't replace older profiles on retry", async (t) => {
  const { from, to } = await setup(t);
  add(from, "one");
  const p = await roundtrip(from, to, { action: "preview" });
  const request = {
    action: "apply",
    stamp: p.stamp,
    ids: ["one"],
    options: { ...opts, names: false, credentials: false },
  };
  const target = await inventory(to);
  const packet = await prepare(from, await inventory(from, true), target, destination, request);
  assert.doesNotMatch(JSON.stringify(packet), /fake-login|do-not-copy|@example|Label one/);
  const r = await receive(to, target, packet);
  assert.equal(r.results[0].status, "login");
  assert.equal(to.get("codex-import").enabled, false);
  assert.equal((await roundtrip(from, to, { action: "preview" })).rows[0].status, "duplicate");
  await assert.rejects(receive(to, target, packet));
});
test("changes, unknown identities, wrong destinations and live source uses fail closed", async (t) => {
  const { from, to } = await setup(t);
  add(from, "one");
  const source = await inventory(from, true),
    target = await inventory(to);
  const { stamp } = preview(source, target, destination);
  const q = { action: "apply", stamp, ids: ["one"], options: opts };
  const release = acquire(from, "use:one:test");
  await assert.rejects(prepare(from, source, target, destination, q), /busy/);
  release();
  await assert.rejects(prepare(from, source, target, { ...destination, host: "other" }, q), /changed/);
  const packet = await prepare(from, source, target, destination, q);
  to.add({ id: "unknown", provider: "codex" });
  await assert.rejects(receive(to, target, packet), /changed/);
  assert.equal(preview(source, await inventory(to), destination).rows[0].status, "unknown");
  assert.equal(to.list().length, 1);
  from.setAlias("one", "different");
  await assert.rejects(prepare(from, source, target, destination, q), /changed/);
});
test("ssh is noninteractive, disables forwarding and uses no caller-provided command or filename", async () => {
  const args = sshArgs(destination);
  for (const option of [
    "-T",
    "StrictHostKeyChecking=yes",
    "ClearAllForwardings=yes",
    "BatchMode=yes",
    "ForwardAgent=no",
    "PermitLocalCommand=no",
  ])
    assert.ok(args.includes(option));
  for (const host of ["-R", "bad\nhost", "bad;id", "a/b", "$(id)"])
    assert.throws(() => sshArgs({ ...destination, host }));
  await assert.rejects(frames(Readable.from([Buffer.from('{"hi":1}')])).next(), /ssh/);
  await assert.rejects(frames(Readable.from([Buffer.from("HUB_UPDATE\n")])).next(), /update/);
});
