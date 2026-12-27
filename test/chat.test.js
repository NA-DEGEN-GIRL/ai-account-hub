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
import { retryEnter } from "../src/core.js";
import { prepareChatInput } from "../src/hub/chat-files.js";

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-no-shell-"));
  const hub = new Hub(path.join(root, "home"));
  const fake = path.join(root, "fixture.mjs");
  await fs.copyFile(path.resolve("test/fixtures/chat-cli.mjs"), fake);
  for (const exe of ["claude", "agy"]) {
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

for (const opts of [claude, neon])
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
    { provider: "codex" },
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
