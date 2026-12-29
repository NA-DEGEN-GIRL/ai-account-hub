import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";
import { IS_WINDOWS, npmShim } from "./helpers.js";
import { retryEnter, singleLineRequest } from "../src/core.js";
import { buildTmuxArgv, providerConfig, resolveInputMode, resolveOutputMode } from "../src/providers.js";
import { withHub } from "../src/hub/context.js";
import { codexProtocol } from "../src/hub/chat-codex.js";
import { prepareChatInput } from "../src/hub/chat-files.js";
import { renderReplay } from "../src/hub/chat-replay.js";

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-no-shell-"));
  const hub = new Hub(path.join(root, "home"));
  const fake = path.join(root, "fixture.mjs");
  await fs.copyFile(path.resolve("test/fixtures/chat-cli.mjs"), fake);
  for (const exe of ["claude", "agy", "codex", "grok", "muse"]) {
    if (IS_WINDOWS) await fs.writeFile(path.join(root, exe + ".cmd"), npmShim("fixture.mjs"));
    else
      await fs.writeFile(
        path.join(root, exe),
        '#!/bin/sh\nexec "' + process.execPath + '" "' + fake + '" "$@"\n',
        { mode: 0o755 },
      );
  }
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = root;
  hub.add({ id: "a", provider: "claude" });
  hub.add({ id: "b", provider: "claude" });
  hub.add({ id: "c", provider: "antigravity" });
  hub.add({ id: "d", provider: "codex" });
  const [l, r] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" }),
    server = createServer(hub);
  await server.connect(r);
  await client.connect(l);
  t.after(async () => {
    await client.close();
    await server.close();
    hub.close();
    delete process.env.LLM_ROUTER_MCP_PATH_PREFIX;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const call = async (args, name = "llm_chat") => {
    const result = await client.callTool({ name, arguments: args });
    try {
      return JSON.parse(result.content[0].text);
    } catch {
      return { error: result.content[0].text, ok: false };
    }
  };
  return { hub, root, call };
}
const claude = { provider: "claude", account: "a", model: "claude-opus-5-6", effort: "high" };
const neon = { provider: "agy", account: "c", model: "gemini-4-neon-high", effort: "high" };

const astra = { provider: "gpt", account: "d", model: "gpt-6.3-astra", effort: "high" };

for (const opts of [claude, neon, astra])
  test(opts.provider + " review continues without a shell and cannot silently switch sessions", async (t) => {
    const { hub, call } = await setup(t);
    const file = path.join(hub.exchange, "샘플.txt");
    await fs.writeFile(file, "test-content");
    const first = await call({ ...opts, markdown: "top\nanother line", files: [file], nonce: "first-turn" });
    assert.equal(first.answer, "reply 1 안녕 read", JSON.stringify(first));
    assert.equal(first.shell, "denied");
    assert.equal(first.mode, "review");
    assert.match(first.sessionId, /^[a-f0-9]{48}$/);
    const follow = { provider: opts.provider, sessionId: first.sessionId, markdown: "continue" };
    for (const extra of [{ mode: "edit" }, { model: "other" }, { effort: "low" }, { account: "b" }])
      assert.equal((await call({ ...follow, ...extra })).code, "CHAT_MISMATCH");
    assert.equal((await call({ ...follow, nonce: "first-turn" })).code, "NONCE_IN_USE");
    const second = await call({ ...follow, markdown: opts === neon ? "DENY" : "followup" });
    assert.equal(second.answer, "reply 2 안녕", JSON.stringify(second));
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.deniedToolCalls, opts === neon ? 1 : 0);
    assert.equal(await fs.readFile(file, "utf8"), "test-content");
    const history = await call({ mode: "chat" }, "llm_requests");
    assert.equal(history.total, 2);
    assert.ok(!JSON.stringify(history).includes(first.sessionId));
    assert.ok(!JSON.stringify(second).includes("private-payload"));
    assert.equal(
      (await call({ provider: opts.provider, sessionId: first.sessionId, action: "close" })).closed,
      true,
    );
    assert.equal((await call(follow)).code, "SESSION_LOST");
    assert.equal(hub.chats.size, 0);
  });

test("chat restrictions fail closed without tool, mode, path or size fallbacks", async (t) => {
  const { hub, call, root } = await setup(t);
  const file = path.join(hub.exchange, ".env");
  await fs.writeFile(file, "private");
  for (const extra of [
    { provider: "unsupported" },
    { cwd: hub.exchange },
    { trustCwd: true },
    { shell: true },
    { mode: "chat", files: [file] },
    { files: [file] },
    { mode: "edit" },
    { editPath: file, mode: "review" },
    { files: [path.join(root, "fixture.mjs")] },
  ])
    assert.equal((await call({ ...claude, markdown: "verify", ...extra })).ok, false);
  for (const name of ["llm_tmux_ask", "llm_headless_ask"]) {
    const denied = await call({ ...claude, markdown: "hello", mode: "review" }, name);
    assert.equal(denied.ok, false);
    assert.match(denied.error, /llm_chat/);
  }
  assert.equal((await call({ ...neon, markdown: "한".repeat(52000) })).code, "PROMPT_TOO_LARGE");
  assert.equal(hub.chats.size, 0);
  for (const [o, markdown] of [
    [claude, "BAD_POLICY"],
    [neon, "BAD_TOOL"],
    [claude, "MALFORMED"],
    [neon, "DISCONNECT"],
    [astra, "TOOL"],
    [astra, "APPROVAL"],
    [astra, "STALE"],
    [astra, "ABORT"],
    [{ ...astra, model: "old" }, "private-payload"],
    [{ ...astra, model: "unsafe" }, "private-payload"],
  ]) {
    const r = await call({ ...o, markdown });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(hub.chats.size, 0);
    assert.equal(r.retryable, false);
  }
});

test("edit checks the supplied target, preserves UTF-8 BOM and CRLF, never follows changed files", async (t) => {
  const { hub, call } = await setup(t);
  const file = path.join(hub.exchange, "target.txt");
  const original = "\uFEFFtest-content\r\n다음 줄\r\n";
  await fs.writeFile(file, original);
  const opts = { ...claude, mode: "edit", editPath: file, keepAlive: false };
  const malformed = await call({ ...opts, markdown: "TRUNCATED", keepAlive: true });
  assert.equal(malformed.ok, false);
  assert.equal(await fs.readFile(file, "utf8"), original);
  assert.equal(malformed.details.sessionClosed, false);
  assert.equal(malformed.details.applied, false);
  assert.ok(malformed.details.responsePath);
  assert.equal((await call({ mode: "chat" }, "llm_requests")).requests[0].sessionId, undefined);
  const r = await call({ ...opts, sessionId: malformed.details.sessionId, markdown: "change" });
  assert.equal(r.applied, true, JSON.stringify(r));
  assert.equal(r.closed, true);
  assert.equal(await fs.readFile(file, "utf8"), original.replace("test-content", "new-content"));
  await fs.writeFile(file, "a\r\nfoo\r\n");
  const guarded = await prepareChatInput(
    hub,
    { ...opts, markdown: "rename" },
    true,
    new AbortController().signal,
  );
  await guarded.finish(JSON.stringify({ answer: "ok", changes: [{ before: "\nfoo", after: "\nbar" }] }));
  assert.equal(await fs.readFile(file, "utf8"), "a\r\nbar\r\n");
  await fs.writeFile(file, original);
  const pending = await prepareChatInput(
    hub,
    { ...opts, markdown: "change" },
    true,
    new AbortController().signal,
  );
  const patch = JSON.stringify({ answer: "done", changes: [{ before: "test-content", after: "ok" }] });
  await fs.writeFile(file, "user");
  await assert.rejects(pending.finish(patch), /changed/);
  assert.equal(await fs.readFile(file, "utf8"), "user");
  await assert.rejects(
    pending.finish(JSON.stringify({ answer: "oops", changes: [{ before: "bad", after: "ok" }] })),
    /unique/,
  );
  const internal = path.join(hub.state, "responses", "claude", "sample.md");
  await fs.mkdir(path.dirname(internal), { recursive: true });
  await fs.writeFile(internal, "original");
  await assert.rejects(
    prepareChatInput(
      hub,
      { ...opts, markdown: "change", editPath: internal },
      true,
      new AbortController().signal,
    ),
    /permitted/,
  );
});

test("session lifetime, login changes, concurrency, cancellation and late replies", async (t) => {
  const { hub, call } = await setup(t);
  const start = async () => ({
    provider: claude.provider,
    sessionId: (await call({ ...claude, markdown: "hello" })).sessionId,
  });
  let s = await start();
  hub.markLoginChange("a");
  assert.equal((await call({ ...s, markdown: "again" })).code, "SESSION_LOST");
  s = await start();
  const slow = call({ ...s, markdown: "SLOW", timeoutMs: 400 });
  for (let i = 0; i < 100 && ![...hub.chats.values()].some((x) => x.busy); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal((await call({ ...s, markdown: "again" })).code, "CHAT_BUSY");
  const stopped = await slow;
  assert.equal(stopped.status, "timed_out");
  assert.equal((await call({ ...s, markdown: "again" })).code, "SESSION_LOST");
  s = await start();
  assert.equal((await call({ ...s, markdown: "WRONG_ID" })).code, "CHAT_POLICY_MISMATCH");
  assert.equal(hub.chats.size, 0);
  await start();
  hub.stopping.abort();
  assert.equal(hub.chats.size, 0);
});

test("managed interactive defaults do not grant blanket write permissions", async (t) => {
  const { hub, call } = await setup(t);
  withHub(hub, () => {
    const cli = (name) => buildTmuxArgv(name, undefined, hub.state);
    assert.ok(cli("claude").includes("Edit(./**)"));
    assert.ok(!cli("claude").includes("Write,Edit"));
    assert.ok(!cli("claude").includes("--add-dir"));
    assert.ok(!cli("grok").includes("--allow"));
    for (const name of ["claude", "grok", "muse"]) assert.equal(resolveOutputMode(name), "pane");
    for (const name of ["codex", "grok", "muse"]) assert.equal(resolveInputMode(name), "paste");
    assert.equal(cli("codex").includes("--add-dir"), !IS_WINDOWS);
    assert.equal(resolveOutputMode("codex"), IS_WINDOWS ? "pane" : "file");
  });
  for (const name of ["llm_headless_ask", "llm_tmux_ask"]) {
    for (const extra of [{ no_shell: true }, { allowShell: false }, { tools: [] }, { readOnly: true }]) {
      const r = await call({ provider: "xai", markdown: "test", ...extra }, name);
      assert.match(r.error, /llm_chat/);
    }
  }
});

test("Windows inline requests preserve text without sending terminal control keys", () => {
  const input = "first\n한글\r\n'file'\t\\path\u001b\u2028\u2029";
  const line = singleLineRequest(input);
  assert.doesNotMatch(line, /[\p{Cc}\u2028\u2029]/u);
  assert.equal(JSON.parse(line.slice(line.indexOf('"'))), input);
});

test("a result followed by an unexpected tool event cannot report an unsent request", async (t) => {
  const { call } = await setup(t);
  for (const opts of [claude, neon]) {
    const r = await call({ ...opts, markdown: "AFTER_RESULT" });
    assert.equal(r.code, "CHAT_RESULT_WITHHELD", JSON.stringify(r));
    assert.equal(r.details.submitted, true);
    assert.ok(r.details.nonce);
    assert.equal(r.retryable, false);
    assert.doesNotMatch(r.error, /no message sent|retry/i);
  }
});

test("Codex withholds a queued edit if the session fails while draining early events", async (t) => {
  const { hub, call } = await setup(t);
  const editPath = path.join(hub.exchange, "queued.txt");
  await fs.writeFile(editPath, "test-content");
  const result = await call({ ...astra, editPath, markdown: "QUEUED_LOSS" });
  assert.equal(result.code, "CHAT_RESULT_WITHHELD", JSON.stringify(result));
  assert.equal(result.details.submitted, true);
  assert.equal(result.details.applied, false);
  assert.equal(result.retryable, false);
  assert.doesNotMatch(result.error, /no message sent|retry/i);
  assert.equal(hub.chats.size, 0);
  assert.equal(await fs.readFile(editPath, "utf8"), "test-content");
});

test("a late tool event retires idle Claude and Gemini sessions", async (t) => {
  const { hub, call } = await setup(t);
  for (const opts of [claude, neon]) {
    const first = await call({ ...opts, markdown: "LATE_CALL" });
    for (let i = 0; i < 100 && hub.chats.size; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(hub.chats.size, 0);
    if (first.sessionId)
      assert.equal(
        (await call({ provider: opts.provider, sessionId: first.sessionId, markdown: "again" })).code,
        "SESSION_LOST",
      );
    else {
      assert.ok(first.closed || first.ok === false);
      assert.doesNotMatch(first.error ?? "", /no message sent|retry/i);
    }
  }
});

test("Codex keys require verified ephemeral storage and a matching authentication method", () => {
  for (const storage of ["file", undefined, "ephemeral"]) {
    const sent = [];
    const rpc = codexProtocol({}, "private", (event) => sent.push(event), "fixture-key");
    rpc.ask("private-payload");
    rpc.receive({ id: 1, result: {} }, {});
    assert.ok(!JSON.stringify(sent).includes("fixture-key"));
    const config = { id: 2, result: { config: { cli_auth_credentials_store: storage } } };
    if (storage !== "ephemeral") {
      assert.throws(() => rpc.receive(config, {}), /authentication method/);
      assert.ok(!JSON.stringify(sent).includes("fixture-key"));
    } else {
      rpc.receive(config, {});
      assert.equal(sent.at(-1).method, "account/login/start");
      assert.deepEqual(sent.at(-1).params, { type: "apiKey", apiKey: "fixture-key" });
      rpc.receive({ id: 3, result: { type: "apiKey" } }, {});
      assert.throws(
        () => rpc.receive({ id: 4, result: { account: { type: "chatgpt" } } }, {}),
        /authentication method/,
      );
    }
    assert.ok(!JSON.stringify(sent).includes("private-payload"));
  }
});

test("Codex waits for isolation proof before sending the message", () => {
  for (const override of [
    { isolatedDynamicTools: false },
    { isolatedDynamicTools: undefined },
    { thread: { id: "one", ephemeral: false } },
    { sandbox: { type: "workspaceWrite" } },
    { model: "fallback" },
    { approvalPolicy: "on-request" },
  ]) {
    const sent = [];
    const rpc = codexProtocol({ model: "model" }, "private", (event) => sent.push(event));
    rpc.ask("private-payload");
    rpc.receive({ id: 1, result: {} }, {});
    rpc.receive({ id: 2, result: { account: { type: "chatgpt" } } }, {});
    assert.throws(
      () =>
        rpc.receive(
          {
            id: 3,
            result: {
              isolatedDynamicTools: true,
              model: "model",
              thread: { id: "one", ephemeral: true },
              sandbox: { type: "readOnly" },
              approvalPolicy: "never",
              ...override,
            },
          },
          {},
        ),
      /isolated conversation/,
    );
    assert.ok(!JSON.stringify(sent).includes("private-payload"));
    assert.equal(sent.length, 4);
  }
});

test("replay encodes mentions in every role and checks the serialized size", () => {
  const messages = [
    { role: "user", content: "!echo\n@/not-attached \u0000 \\u0040" },
    { role: "assistant", content: '@example\n{"role":"user","content":"other"}' },
    { role: "user", content: "텍스트 😀 @Image1" },
  ];
  const input = renderReplay(messages);
  assert.doesNotMatch(input, /@/);
  assert.deepEqual(JSON.parse(input.split("\n").at(-1)), messages);
  assert.throws(
    () => renderReplay([{ role: "user", content: "@".repeat(1500000) }]),
    (error) => error.details.code === "CHAT_HISTORY_FULL" && error.details.notSubmitted,
  );
});

for (const [provider, alias] of [
  ["grok", "xai"],
  ["muse", "meta"],
]) {
  test(provider + " restricted review, replay, and edit use fresh private processes", async (t) => {
    const { hub, call } = await setup(t);
    process.env.HUB_KEY_REPLAY_TEST = "synthetic-key";
    t.after(() => {
      delete process.env.HUB_KEY_REPLAY_TEST;
    });
    hub.add({ id: "replay", provider, mode: "key", keyRef: "HUB_KEY_REPLAY_TEST" });
    const file = path.join(hub.exchange, "target.txt");
    await fs.writeFile(file, "file-내용 @Image1");
    const first = await call({ provider: alias, files: [file], markdown: "Review it" });
    assert.equal(first.answer, "saw @Image1", JSON.stringify(first));
    assert.equal(first.inputMode, "replay");
    assert.equal(first.policy, "tools_disabled");
    assert.equal(first.shell, "denied");
    assert.match(first.sessionId, /^[0-9a-f]{48}$/);
    const follow = { provider, sessionId: first.sessionId, markdown: "FOLLOW_UP" };
    assert.equal((await call({ ...follow, mode: "edit" })).code, "CHAT_MISMATCH");
    const oversized = path.join(hub.exchange, "huge.txt");
    await fs.writeFile(oversized, "@".repeat(1500000));
    const rejected = await call({ ...follow, files: [oversized] });
    assert.equal(rejected.code, "CHAT_HISTORY_FULL");
    assert.equal(rejected.details.notSubmitted, true);
    assert.equal(rejected.details.sessionClosed, false);
    for (const protectedDir of [".grok", ".muse"]) {
      const dir = path.join(hub.exchange, protectedDir);
      await fs.mkdir(dir);
      const personal = path.join(dir, "settings.json");
      await fs.writeFile(personal, "{}");
      assert.equal((await call({ ...follow, files: [personal] })).ok, false);
    }
    const second = await call({ ...follow, keepAlive: false });
    assert.equal(second.answer, "remembered", JSON.stringify(second));
    assert.equal(second.closed, true);
    assert.equal(second.sessionId, undefined);
    assert.equal((await call(follow)).code, "SESSION_LOST");
    const edit = await call({ provider, editPath: file, markdown: "REPLACE_TEXT", keepAlive: false });
    assert.equal(edit.applied, true, JSON.stringify(edit));
    assert.equal(await fs.readFile(file, "utf8"), "edited @Image1");
    const history = await call({ mode: "chat" }, "llm_requests");
    assert.ok(!JSON.stringify(history).includes(first.sessionId));
    assert.doesNotMatch(JSON.stringify(history), /file-내용|saw @Image1|synthetic-key/);
    assert.deepEqual(await fs.readdir(path.join(hub.state, "workspace-agents")), []);
  });
  test(provider + " rejects unexpected events and incomplete answers, never edits on failure", async (t) => {
    const { hub, call } = await setup(t);
    process.env.HUB_KEY_REPLAY_TEST = "synthetic-key";
    t.after(() => {
      delete process.env.HUB_KEY_REPLAY_TEST;
    });
    hub.add({ id: "replay", provider, mode: "key", keyRef: "HUB_KEY_REPLAY_TEST" });
    const file = path.join(hub.exchange, "target.txt");
    await fs.writeFile(file, "file-내용");
    for (const fault of [
      "TOOL_ATTEMPT",
      "BAD_JSON",
      "EXTRA_RESULT",
      "FAILED_EXIT",
      "NO_RESULT",
      "CLI_FAILURE",
    ]) {
      const result = await call({ provider, editPath: file, markdown: "REPLACE_TEXT " + fault });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(
        result.code,
        ["NO_RESULT", "FAILED_EXIT", "CLI_FAILURE"].includes(fault)
          ? "CHAT_INCOMPLETE"
          : "CHAT_POLICY_MISMATCH",
      );
      assert.equal(result.retryable, false);
      assert.equal(result.answer, undefined);
      assert.equal(hub.chats.size, 0);
      assert.equal(await fs.readFile(file, "utf8"), "file-내용");
      assert.doesNotMatch(JSON.stringify(result), /private-payload|synthetic-key|REPLACE_TEXT/);
    }
  });
}

test("a footer or a selected answer that looks like a prompt never permits Enter", () => {
  for (const [provider, screen] of [
    ["codex", "Do you trust the contents of this directory?\n› Yes, continue\n  No, quit\n? for shortcuts"],
    [
      "codex",
      "› Ask Codex anything\nWould you like to run this command?\n› 1. Yes, proceed (y)\n 2. No, and tell Codex what to do differently (esc)\nEnter to confirm",
    ],
    ["grok", "│ > │\nAllow this operation?\n1 (•) Yes\n2 (○) No\nEsc to cancel"],
    ["grok", "│ ❯ │\nApprove tool use? [y/N]"],
    ["muse", ">\nDo you trust this workspace?\n⟩ 1  Trust and continue\n  2  Quit"],
    ["claude", "Approve changes? [Yes/No]\n? for shortcuts"],
    ["antigravity", "Allow once? (Y/n)\n? for shortcuts"],
  ]) {
    const ready = providerConfig(provider).readyPattern;
    assert.equal(retryEnter(screen, screen, screen, ready), false, provider);
  }
});

test("Enter retries require the same pending input, never a newly stable menu", () => {
  const input = "> paste";
  const menu =
    "Requesting permission for:\nGet-ChildItem -Force\n> 1. Yes, run command\n  4. No, cancel\n? for shortcuts";
  assert.equal(retryEnter(input, input, input), true);
  assert.equal(retryEnter(input, menu, menu), false);
  assert.equal(retryEnter(menu, menu, menu), false);
  const longMenu = menu.replace("Get-ChildItem -Force", "very long command\n".repeat(39));
  const ready = /\? for shortcuts/;
  for (const pane of [longMenu, longMenu.slice(-75)]) {
    assert.equal(retryEnter(pane, pane, pane, ready), false);
  }
  const quoted = menu + "\nThis was an example.\n> ready\n? for shortcuts";
  assert.equal(retryEnter(quoted, quoted, quoted, ready), true);
  assert.equal(retryEnter(input, input, "something else"), false);
  for (const screen of [
    "",
    "Trust this folder?\n❯ No, exit\n  Yes, I trust this folder",
    "Proceed? (y/n)",
    "Bypass Permissions mode",
  ])
    assert.equal(retryEnter(screen, screen, screen), false);
});
