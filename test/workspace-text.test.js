import assert from "node:assert/strict";
import { open, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture } from "./local-fixture.js";
import { projectText, transcriptBytes } from "../src/hub/workspace-text.js";

async function mockAgent(t, source, replies, context, chat = true, status = 200, reportUsage = true) {
  const { hub, client, call, add } = await fixture(t);
  const cwd = await mkdtemp(path.join(hub.exchange, "adaptive-"));
  await writeFile(path.join(cwd, "private.txt"), source);
  const { posts, probes } = await add("test-local", "reader", {
    models: [{ id: "reader", loaded: true, max_model_len: context }],
    status,
    response: (post, n) => {
      const item = replies[n - 1];
      const args = typeof item === "function" ? item(JSON.parse(post.messages.at(-1).content), cwd) : item;
      const calls =
        args &&
        (Array.isArray(args) ? args : [args]).map((a, i) => ({
          type: "function",
          id: "call" + i,
          function: { name: "workspace_read", arguments: JSON.stringify({ path: "private.txt", ...a }) },
        }));
      return {
        choices: [
          {
            finish_reason: calls ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: calls ? null : "I am finished.",
              tool_calls: calls,
            },
          },
        ],
        usage: reportUsage ? { prompt_tokens: 1100, completion_tokens: 100, total_tokens: 1200 } : undefined,
      };
    },
  });
  const reply = await client.callTool({
    name: chat ? "llm_chat" : "llm_headless_ask",
    arguments: {
      provider: "local",
      permissions: "workspace",
      cwd,
      markdown: "Review private.txt",
      ...(chat ? { keepAlive: false } : {}),
    },
  });
  const result = JSON.parse(reply.content[0].text);
  assert.equal(!!reply.isError, result.ok === false);
  const pages = posts
    .at(-1)
    .messages.filter((m) => m.role === "tool")
    .map((m) => JSON.parse(m.content));
  assert.equal(probes(), 1);
  return { result, pages, call };
}

test("one default read can deliver a whole file larger than 512 KiB to a large-context local model", async (t) => {
  const text = "a".repeat(600000) + "🌱END";
  const { result, pages } = await mockAgent(t, text, [{}], 1048576);
  assert.equal(result.ok, true);
  assert.equal(result.incompleteReads, undefined);
  assert.equal(pages[0].text.length, text.length);
  assert.ok(pages[0].text.endsWith("🌱END"));
  assert.equal(pages[0].nextOffset, undefined);
});

test("a short-context local read that stops early has a visible, path-free coverage warning", async (t) => {
  const { result, pages, call } = await mockAgent(t, "payload".repeat(16000), [{}], 8192);
  const page = pages[0];
  assert.ok(page.text.length > 0 && page.text.length < 8192 - 1200);
  assert.equal(page.nextOffset, page.text.length);
  assert.match(result.warning, /unread/);
  assert.deepEqual(result.incompleteReads, [
    { tool: "workspace_read", call: 1, nextOffset: page.nextOffset },
  ]);
  const history = await call("llm_requests", { provider: "local", nonce: result.nonce });
  assert.deepEqual(history.requests[0].incompleteReads, result.incompleteReads);
  assert.doesNotMatch(JSON.stringify(history), /private\.txt|payload/);
});

test("several reads share one response window without double-counting earlier prompts", async (t) => {
  const { result, pages } = await mockAgent(
    t,
    "a".repeat(60000),
    [[{}, { startLine: 1, endLine: 1 }]],
    12000,
  );
  assert.equal(pages.length, 2);
  assert.ok(pages.every((p) => p.text.length > 3000));
  assert.ok(pages[0].text.length + pages[1].text.length < 12000 - 1200);
  assert.equal(result.incompleteReads.length, 2);
});

test("many tiny reads share the reply allowance for the batch", async (t) => {
  const { result, pages } = await mockAgent(t, "tiny", [Array(14).fill({})], 8192);
  assert.equal(result.status, "completed");
  assert.equal(pages.length, 14);
  assert.ok(pages.every((page) => page.text === "tiny"));
  assert.equal(result.incompleteReads, undefined);
});

test("a server without usage reports still accounts for the preceding pages", async (t) => {
  const { result, pages } = await mockAgent(
    t,
    "u".repeat(20000),
    [{ maxChars: 2400 }, { offset: 2400 }],
    12000,
    true,
    200,
    false,
  );
  assert.equal(pages[0].text.length, 2400);
  const received = pages[0].text.length + pages[1].text.length;
  assert.ok(received > 2400 && received < 6000);
  assert.equal(result.incompleteReads[0].nextOffset, received);
});

test("a tool result rejected by the model server is still unread", async (t) => {
  const { result } = await mockAgent(t, "x".repeat(110000), [{}], undefined, true, (n) =>
    n > 1 ? 413 : 200,
  );
  assert.equal(result.status, "paused");
  assert.equal(result.code, "LOCAL_TOOLS_REJECTED");
  assert.match(result.error, /maxChars/);
  assert.deepEqual(result.incompleteReads, [{ tool: "workspace_read", call: 1, nextOffset: 0 }]);
});

test("absolute and relative spellings of one file share coverage", async (t) => {
  const { result, pages } = await mockAgent(t, "start end", [
    { maxChars: 5 },
    (first, cwd) => ({
      path: path.join(cwd, process.platform === "win32" ? "PRIVATE.txt" : "private.txt"),
      offset: first.nextOffset,
      revision: first.revision,
    }),
  ]);
  assert.equal(pages[1].text, " end");
  assert.equal(result.incompleteReads, undefined);
});

test("a position-only search is available even with little space for text", async (t) => {
  const { result, pages } = await mockAgent(t, "first\nsecond", [{ find: "second" }], 1700);
  assert.equal(pages[0].matchLine, 2);
  assert.equal(result.status, "completed");
});

test("a headless read honors the model's window, and a correct continuation clears the warning", async (t) => {
  const text = "a".repeat(8500) + "🍒";
  const { result, pages } = await mockAgent(
    t,
    text,
    [
      {},
      (first) => ({
        offset: first.nextOffset,
        revision: first.revision,
      }),
    ],
    8192,
    false,
  );
  assert.ok(pages[0].nextOffset);
  assert.equal(pages.map((p) => p.text).join(""), text);
  assert.equal(result.incompleteReads, undefined);
});

test("unknown contexts still accept large reads and landing on the tail cannot hide a missing middle", async (t) => {
  const { result, pages } = await mockAgent(t, "a".repeat(150000), [
    { maxChars: 125000 },
    { offset: 149999 },
  ]);
  assert.equal(pages[0].nextOffset, 125000);
  assert.equal(pages[1].text, "a");
  assert.equal(result.incompleteReads[0].nextOffset, 125000);
});

test("out-of-order pages can fill an earlier gap, and a tail alone is not a complete read", async (t) => {
  const source = "0".repeat(300);
  const { result } = await mockAgent(t, source, [
    { offset: 200 },
    { maxChars: 100 },
    { offset: 100, maxChars: 100 },
  ]);
  assert.equal(result.incompleteReads, undefined);
  const { result: tail } = await mockAgent(t, source, [{ offset: 200 }]);
  assert.equal(tail.incompleteReads[0].nextOffset, 0);
});

test("literal lookup and explicit inclusive line ranges are deliberate selections", async (t) => {
  const text = "x\r\ny\nemoji🌟\nlast";
  const { result, pages } = await mockAgent(t, text, [{ find: "emoji" }, { startLine: 2, endLine: 3 }]);
  assert.equal(pages[0].matchLine, 3);
  assert.equal(pages[0].matchOffset, 5);
  assert.equal(pages[1].text, "y\nemoji🌟\n");
  assert.equal(result.incompleteReads, undefined);
});

async function reader(t, text) {
  const { hub } = await fixture(t);
  const file = path.join(hub.exchange, "probe.txt");
  await writeFile(file, text);
  const fd = await open(file, "r");
  t.after(() => fd.close());
  const opts = { local: true, bookmarks: new Map(), key: file };
  return async (args, bytes = transcriptBytes, signal) =>
    projectText(fd.fd, await fd.stat({ bigint: true }), args, { ...opts, bytes, signal });
}

test("a long search yields between chunks and an invalid byte after a clean page is rejected", async (t) => {
  const source = Buffer.alloc(3 * 1024 * 1024, 65);
  source[source.length - 1] = 255;
  const read = await reader(t, source);
  const stop = new AbortController();
  const scan = read({ find: "missing" }, transcriptBytes, stop.signal);
  setImmediate(() => stop.abort());
  await assert.rejects(scan, { name: "AbortError" });
  const first = await read({ maxChars: 524288 });
  assert.equal(first.nextOffset, 524288);
  assert.equal((await read({ offset: first.nextOffset })).binary, true);
});

test("line ranges cross buffers, page exactly and stop at the requested newline", async (t) => {
  const first = "a".repeat(524286) + "\r\n";
  const second = "한글🌟\r\n";
  const source = first + second + "last\n";
  const read = await reader(t, source);
  const args = { startLine: 2, endLine: 2, maxChars: 3 };
  let text = "",
    offset;
  do {
    const page = await read({ ...args, offset });
    text += page.text;
    offset = page.nextOffset;
  } while (offset);
  assert.equal(text, second);
  assert.equal((await read({ startLine: 3 })).text, "last\n");
});

test("literal search works across UTF-8 buffer boundaries and reports absolute offsets", async (t) => {
  const prefix = "x\n" + "a".repeat(524283);
  const needle = "ab🌟cd";
  const text = prefix + needle + "\n" + needle + "\nafter\n";
  const read = await reader(t, text);
  const one = await read({ find: needle });
  assert.equal(one.matchOffset, prefix.length);
  assert.equal(one.matchLine, 2);
  const two = await read({ find: needle, offset: one.nextMatchOffset, revision: one.revision });
  assert.equal(two.matchLine, 3);
  assert.equal(two.matchOffset, one.nextMatchOffset + 1);
  assert.equal((await read({ find: needle, offset: two.nextMatchOffset })).found, false);
  assert.equal((await read({ startLine: 3, endLine: 3 })).text, needle + "\n");
  await assert.rejects(read({ startLine: 5, endLine: 2 }), /endLine/);
  await assert.rejects(read({ offset: prefix.length + 3 }), /splits/);
  const first = await read({ maxChars: 524285 });
  const second = await read({ offset: first.nextOffset, revision: first.revision });
  assert.equal(first.text + second.text, text);
});

test("read exactly through a multibyte character even when a partial surrogate would cost more", async (t) => {
  const read = await reader(t, "🌟abc");
  const first = await read({}, 4);
  assert.equal(first.text, "🌟");
  assert.equal((await read({ offset: first.nextOffset })).text, "abc");
});

test("bounded streaming reads a file larger than the turn budget, with JSON escaping and no repeated offset", async (t) => {
  const text = '\\"\t\n🌊'.repeat(1100000) + "END";
  assert.ok(Buffer.byteLength(text) > transcriptBytes);
  const read = await reader(t, text);
  let offset = 0,
    revision;
  do {
    const page = await read({ offset, revision, maxChars: Number.MAX_SAFE_INTEGER });
    assert.ok(page.text.length > 0 && page.text.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(page.text))) <= transcriptBytes + 6);
    assert.ok(page.text === text.slice(offset, offset + page.text.length));
    offset += page.text.length;
    assert.equal(page.nextOffset, offset < text.length ? offset : undefined);
    revision = page.revision;
  } while (offset < text.length);
  assert.equal(offset, text.length);
});
