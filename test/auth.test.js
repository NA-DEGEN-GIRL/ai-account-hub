import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";
import { hasSession, runTmux } from "../src/core.js";
import { runCommand } from "../src/process.js";
import { AuthError, authManager, changeLogin, challenge, windowsLogin } from "../src/hub/auth.js";
import { route } from "../src/hub/accounts.js";
import { current, withAccount } from "../src/hub/context.js";
import { acquire, pin, pinned, unpin } from "../src/hub/locks.js";
import { IS_WINDOWS, fakeCommand, installFakeClis, shellQuote, tempDir, tmuxAvailable } from "./helpers.js";

async function fixture(t) {
  let h;
  t.after(async () => {
    if (!h) return;
    h.stopping.abort();
    await Promise.allSettled([...h.activeRequests]);
    h.close();
  });
  h = new Hub(await tempDir(t, "hub-auth-"));
  h.add({ id: "one", provider: "codex" });
  return h;
}

async function mockCodex(t, hub) {
  const bin = await installFakeClis(t);
  const script = path.join(bin, "auth.cjs");
  await fs.writeFile(
    script,
    [
      'const fs = require("node:fs"), path = require("node:path");',
      "if (process.env.CODEX_HOME !== " +
        JSON.stringify(path.join(hub.profiles, "one", ".codex")) +
        ") process.exit(2);",
      'const file = path.join(process.env.CODEX_HOME, "auth.json");',
      'const command = process.argv.slice(2).join(" ");',
      'if (command === "login status") {',
      " const ok = fs.existsSync(file);",
      ' console.error(ok ? "Logged in using ChatGPT" : "Not logged in");',
      " process.exit(ok ? 0 : 1);",
      "}",
      'fs.appendFileSync(path.join(process.env.HOME,"actions"), command + "\\n");',
      'console.error("private-cli-data");',
      'if (command === "logout") fs.unlinkSync(file);',
      'else if (command === "login --device-auth") {',
      ' const id_token = "hdr."+Buffer.from(JSON.stringify({email:"sample@example.test"})).toString("base64url")+".sig";',
      ' fs.writeFileSync(file,JSON.stringify({auth_mode:"chatgpt", tokens:{id_token,access_token:"private-token"}}));',
      "} else process.exit(3);",
    ].join("\n"),
  );
  if (IS_WINDOWS)
    await fs.writeFile(
      path.join(bin, "codex.cmd"),
      '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n',
    );
  else
    await fs.writeFile(
      path.join(bin, "codex"),
      "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(script) + ' "$@"\n',
      { mode: 0o755 },
    );
}

test("local dashboard manages one profile, never returning CLI output or publishing identity to MCP", async (t) => {
  const h = await fixture(t);
  await mockCodex(t, h);
  const server = await listen(h, 0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const call = async (name, data, status = 200) => {
    const res = await fetch(origin + "/api/" + name, {
      method: data ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "X-AI-Hub": "local-ui", Origin: origin },
      body: JSON.stringify(data),
    });
    assert.equal(res.status, status);
    const text = await res.text();
    assert.doesNotMatch(text, /private-token|private-cli-data|id_token/);
    return JSON.parse(text);
  };
  const id = "one";
  const target = { id, expectedRegistration: (await call("summary")).accounts[0].registration };
  assert.equal((await call("alias", { ...target, alias: "  업무  " })).accounts[0].alias, "업무");
  await call("alias", { ...target, alias: "\u202eABC" }, 400);
  await call("alias", { ...target, alias: "a".repeat(51) }, 400);
  await call("auth", { ...target, action: "logout" }, 400);
  await call("auth", { ...target, action: "login", confirm: true, command: "arbitrary" }, 400);
  assert.equal((await call("identity", { id })).identity, null);
  const release = acquire(h, "auth:" + id);
  try {
    await call("probe", { id }, 409);
    await call("limits", { id }, 409);
  } finally {
    release();
  }
  const change = async (action) => {
    const oldRevision = (await call("summary")).accounts[0].loginRevision;
    assert.equal((await call("auth", { ...target, action, confirm: true })).state, "pending");
    await Promise.allSettled([...h.activeRequests]);
    const result = await call("auth/status", target);
    assert.equal(result.state, "done", JSON.stringify(result));
    const account = (await call("summary")).accounts[0];
    assert.equal(account.auth, null);
    assert.equal(account.loginRevision, oldRevision + 2);
  };
  await change("login");
  assert.equal((await call("identity", { id })).identity, "sample@example.test");
  assert.doesNotMatch(JSON.stringify(await call("summary")), /sample@example/);
  assert.doesNotMatch(JSON.stringify(h.snapshot()), /sample@example|업무/);
  h.cool(id, 60000);
  h.db.prepare("INSERT INTO limits VALUES(?,?)").run(id, "{}");
  h.db.prepare("INSERT INTO limit_backoff VALUES(?,?)").run(id, Date.now() + 60000);
  await change("relogin");
  assert.equal(h.cooling(id), false);
  assert.equal(h.limits(id), null);
  assert.equal(h.db.prepare("SELECT count(*) n FROM limit_backoff").get().n, 0);
  assert.equal(h.get(id).status, "ready");
  await change("logout");
  assert.equal(h.get(id).status, "login-required");
  assert.equal((await call("identity", { id })).identity, null);
  assert.equal((await call("summary")).accounts[0].alias, "업무");
  assert.equal((await call("alias", { ...target, alias: "" })).accounts[0].alias, "");
  const names = { ...target, expectedAlias: "", expectedCallId: id, alias: "업무용", callId: "codex-01" };
  const renamed = await call("names", names);
  assert.equal(renamed.accounts[0].id, id);
  assert.equal(renamed.accounts[0].alias, "업무용");
  assert.equal(renamed.accounts[0].callId, "codex-01");
  assert.equal(renamed.suggestedIds.codex, "codex-02");
  await call("names", { ...names, alias: "stale" }, 409);
  await call("names", { ...target, callId: "con" }, 400);
  const restored = await call("names", { ...target, callId: id });
  assert.equal(restored.accounts[0].callId, id);
  assert.equal(restored.accounts[0].alias, "업무용");
  assert.equal(restored.suggestedIds.codex, "codex-02");
  await call("accounts", { provider: "codex", id: "codex-01" }, 400);
  assert.equal(
    await fs.readFile(path.join(h.profiles, id, "actions"), "utf8"),
    "login --device-auth\nlogout\nlogin --device-auth\nlogout\n",
  );
  const key = h.add({ id: "key", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST" });
  const keyTarget = {
    id: key.id,
    expectedRegistration: (await call("summary")).accounts.find((a) => a.id === key.id).registration,
  };
  await call("names", { ...keyTarget, callId: "codex-01" }, 400);
  await call("names", { ...keyTarget, callId: "api-test" });
  await call("probe", { id: "api-test" });
  assert.ok(h.get(key.id).checkedAt);
  await call("auth", { ...keyTarget, action: "login", confirm: true }, 400);
  assert.equal((await call("identity", { id: key.id })).identity, null);
});

test("login excludes active calls and a pending login routes to the next eligible account", async (t) => {
  let other;
  t.after(() => other?.close());
  const h = await fixture(t),
    a = h.get("one");
  h.add({ id: "two", provider: "codex", priority: 200 });
  other = new Hub(h.home);
  const check = async () => "ready";
  const end = async () => assert.fail("unexpected logout");
  const call = (fn) => route(h, { provider: "codex", check }, fn);
  await call(async (candidate) => {
    assert.equal(candidate.id, "one");
    // Simulate a suspended machine waking before the process heartbeat runs.
    h.db.prepare("UPDATE lease SET expires=0 WHERE name LIKE 'use:%'").run();
    await assert.rejects(changeLogin(other, a, "logout", { end, check }), /진행 중/);
  });
  await changeLogin(other, a, "login", {
    start: async () => {
      assert.equal(await call(async (candidate) => candidate.id), "two");
      await assert.rejects(changeLogin(h, a, "logout", { end, check }), /진행 중/);
    },
    check,
  });
  assert.equal(await call(async (candidate) => candidate.id), "one");
  assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});

test("login checks the account's tmux socket, preserves live sessions and forgets missing ones", async (t) => {
  if (!(await tmuxAvailable())) return t.skip("tmux unavailable");
  const h = await fixture(t);
  // tmux-windows limits the length of its temporary file paths. Keep the
  // standard TEMP directory while the socket stays unique to this test Hub.
  const a = h.add({ id: "test-socket", provider: "codex", mode: "system" });
  const session = { provider: a.provider, sessionName: "auth-live", strict: true };
  const local = (fn) => withAccount(h, a, fn);
  let calls = 0;
  const hooks = {
    start: async () => calls++,
    end: async () => calls++,
    check: async () => "ready",
  };
  pin(h, a.provider, session.sessionName, a.id);
  await local(() => runTmux(["new-session", "-d", "-s", session.sessionName, "--", ...fakeCommand()]));
  try {
    for (const action of ["login", "logout", "relogin"]) {
      await assert.rejects(changeLogin(h, a, action, hooks), /auth-live.*llm_tmux_kill/);
      assert.equal(pinned(h, a.provider, session.sessionName), a.id);
      assert.equal(await local(() => hasSession(session)), true);
    }
    assert.equal(calls, 0);
  } finally {
    await local(() => runTmux(["kill-server"], { allowFailure: true }));
  }
  await changeLogin(h, a, "relogin", hooks);
  assert.equal(calls, 2);
  assert.equal(pinned(h, a.provider, session.sessionName), undefined);
  assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});

test("uncertain tmux checks and a busy session cannot change credentials or clear pins", async (t) => {
  const h = await fixture(t);
  const a = h.get("one");
  pin(h, a.provider, "unknown", a.id);
  const end = async () => assert.fail("unexpected logout");
  const sessionExists = async () => {
    throw Error("private diagnostic");
  };
  const release = acquire(h, "session:codex:unknown");
  try {
    await assert.rejects(changeLogin(h, a, "logout", { end, sessionExists }), /unknown.*작업 중/);
  } finally {
    release();
  }
  await assert.rejects(changeLogin(h, a, "logout", { end, sessionExists }), /unknown.*확인할 수 없/);
  assert.equal(pinned(h, a.provider, "unknown"), a.id);
  assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});

test("a stale tmux check cannot delete a reassigned pin or ignore a newly added one", async (t) => {
  const h = await fixture(t);
  const a = h.get("one");
  h.add({ id: "two", provider: "codex" });
  pin(h, a.provider, "old", a.id);
  await assert.rejects(
    changeLogin(h, a, "login", {
      sessionExists: async (options) => {
        assert.deepEqual(options, { provider: "codex", sessionName: "old", strict: true });
        assert.equal(current().account.id, a.id);
        assert.equal(acquire(h, "session:codex:old"), null);
        assert.equal(acquire(h, "auth:" + a.id), null);
        // Simulate an older controller writing without the normal leases.
        unpin(h, a.provider, "old", a.id);
        pin(h, a.provider, "old", "two");
        pin(h, a.provider, "new", a.id);
        return false;
      },
      start: async () => assert.fail("unexpected login"),
    }),
    /연결이 변경/,
  );
  assert.equal(pinned(h, a.provider, "old"), "two");
  assert.equal(pinned(h, a.provider, "new"), a.id);
  assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});

if (IS_WINDOWS)
  test("Windows PowerShell waits for the direct login console and propagates success and failure", async (t) => {
    const dir = await tempDir(t, "hub-console-");
    const mock = path.join(dir, "provider.cmd");
    const { command, args, extra } = windowsLogin(mock, { id: "one", provider: "claude" });
    assert.doesNotMatch(args.at(-1), /\s-Wait\b/i);
    // Exercise the installed Windows PowerShell 5.1 without opening a window or a real provider.
    args[args.length - 1] = args.at(-1).replace("-WindowStyle Normal", "-WindowStyle Hidden");
    for (const code of [0, 1]) {
      await fs.writeFile(
        mock,
        '@echo off\r\nif not "%*"=="auth login" exit /b 1\r\nexit /b ' + code + "\r\n",
      );
      const result = await runCommand(command, args, {
        env: extra,
        allowFailure: true,
        // The mock starts two Windows PowerShell processes on a cold host.
        timeoutMs: 90000,
        killTree: true,
      });
      assert.equal(result.code, code);
    }
  });

test("auth cancellation promptly discards challenge details and rechecks a partially signed-out account", async (t) => {
  const h = await fixture(t);
  const seen = [];
  const mgr = authManager(h, (hub, a, action, opts) =>
    changeLogin(hub, a, action, {
      ...opts,
      end: async () => seen.push("end"),
      start: async (_h, _a, signal, publish) => {
        publish({ code: "TEST-1234" });
        await sleep(60000, null, { signal });
      },
      check: async () => {
        seen.push("check");
        return "login-required";
      },
    }),
  );
  const request = { id: "one", action: "relogin", confirm: true };
  mgr.begin(request);
  await sleep(5);
  assert.equal(mgr.status("one").code, "TEST-1234");
  assert.throws(() => mgr.begin(request), /진행 중/);
  assert.equal(mgr.cancel("one").code, undefined);
  await Promise.allSettled([...h.activeRequests]);
  assert.equal(mgr.status("one").state, "error");
  assert.match(mgr.status("one").message, /취소/);
  assert.deepEqual(seen, ["end", "check"]);
  assert.equal(h.db.prepare("SELECT count(*) n FROM lease").get().n, 0);
});

test("a missed browser poll keeps only the terminal retry, then a successful check removes it", async (t) => {
  const h = await fixture(t);
  const mgr = authManager(h, async (_hub, _account, _action, { publish }) => {
    publish({ code: "TEST-9999", url: "https://example.test" });
    throw new AuthError("로그인을 완료하지 못했습니다.");
  });
  mgr.begin({ id: "one", action: "relogin", confirm: true });
  await Promise.allSettled([...h.activeRequests]);
  const result = mgr.status("one");
  assert.equal(result.state, "error");
  assert.match(result.command, / login one --device$/);
  assert.doesNotMatch(JSON.stringify(result), /TEST-9999|example\.test/);
  mgr.checked("one", "login-required");
  assert.equal(mgr.status("one").state, "error");
  mgr.checked("one", "ready");
  assert.equal(mgr.status("one").state, "idle");
});

test("a failed login preserves the original account's rate limit and cooldown", async (t) => {
  const h = await fixture(t);
  const a = h.get("one");
  h.cool(a.id, 60000);
  const limits = { checkedAt: Date.now(), primary: { usedPercent: 100 } };
  h.db.prepare("INSERT INTO limits VALUES(?,?)").run(a.id, JSON.stringify(limits));
  await assert.rejects(
    changeLogin(h, a, "login", {
      start: async () => {
        throw Error("private-provider-diagnostic");
      },
      check: async () => "quota-exhausted",
    }),
    /공급자 인증 작업/,
  );
  assert.deepEqual(h.limits(a.id), limits);
  assert.equal(h.cooling(a.id), true);
});

test("provider-specific authentication challenges only expose the approved fields", () => {
  assert.deepEqual(
    challenge(
      "codex",
      "other secrets\nhttps://auth.openai.com/codex/device?discard=secret\n  \x1b[32mAAAA-12345\x1b[0m\n",
    ),
    { url: "https://auth.openai.com/codex/device", code: "AAAA-12345" },
  );
  assert.deepEqual(challenge("muse", "https://auth.meta.com/oauth/device/?code=ABCD1234\nABCD-1234\n"), {
    url: "https://auth.meta.com/oauth/device/?code=ABCD1234",
    code: "ABCD-1234",
  });
  for (const text of [
    "https://auth.openai.com.invalid/codex/device",
    "https://secret@auth.openai.com/codex/device",
    "http://auth.openai.com/codex/device",
  ])
    assert.equal(challenge("codex", text + "\nAAAA-11111\n"), null);
  assert.equal(challenge("muse", "https://auth.meta.com/oauth/device/?code=OTHER\nABCD-1234\n"), null);
  assert.equal(challenge("codex", "https://auth.openai.com/codex/device\nABCD-1234"), null);
  const url =
    "https://cursor.com/api/auth/login?redirect_uri=" +
    encodeURIComponent("/loginDeepControl?challenge=sample&uuid=example&redirectTarget=cli") +
    "&force_authkit=1";
  assert.deepEqual(challenge("grok", url + "\n"), { url });
  assert.equal(
    challenge("grok", "https://cursor.com/api/auth/login?redirect_uri=https%3A%2F%2Fexample.test\n"),
    null,
  );
});

if (!IS_WINDOWS)
  test("remote terminal logins never start logout before the operator runs the command", async (t) => {
    const h = await fixture(t);
    const a = h.add({ id: "terminal", provider: "claude" });
    const mgr = authManager(h, async () => assert.fail("unexpected automatic change"));
    const r = mgr.begin({ id: a.id, action: "relogin", confirm: true });
    assert.equal(r.state, "idle");
    assert.match(r.command, /--home .+ relogin terminal --device$/);
    assert.equal(h.activeRequests.size, 0);
  });
