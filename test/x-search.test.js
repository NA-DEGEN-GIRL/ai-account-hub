import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { installFakeClis, tempDir } from "./helpers.js";
import { pruneState } from "../src/core.js";
import { parseSearchResult, xSearch } from "../src/x-search.js";
import { postLink, searchFilters, selectPosts } from "../src/x-posts.js";
import { searchTrace } from "../src/x-grok.js";
import { listRequests } from "../src/history.js";

const photoBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGP4z8DwnxLMMGrAqAGjBgwXAwAwxP4QHCfkAAAAAABJRU5ErkJggg==",
  "base64"
);
const clip = Buffer.from("000000106674797069736F6D00000000000000106D6F6F760000000866726565000000106D6461740102030405060708", "hex");

async function mediaServer(t) {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "image/jpeg" });
    if (request.url.startsWith("/slow")) {
      const timer = setTimeout(() => response.end(photoBytes), 30000);
      response.on("close", () => clearTimeout(timer));
    } else if (request.url.startsWith("/bad")) {
      response.end("invalid data");
    } else {
      response.end(request.url.endsWith(".mp4") ? clip : photoBytes);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function withEnv(t, values) {
  const old = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

test("Grok X search treats handles and paths as query text", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const query = "from:example @example @/synthetic.txt\n!not-a-command \\u0040 한국어";
  const result = await xSearch({ query, from: "@example", stateDir, timeoutMs: 20000 });
  const prompt = await fs.readFile(path.join(stateDir, "requests", "grok", result.nonce + ".x-search.prompt.md"), "utf8");
  assert.doesNotMatch(prompt, /@/);
  assert.equal(JSON.parse(prompt.split("exactly as the search query ")[1].split("\n")[0]), query);
});

test("x search returns structured posts and media URLs without downloading", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const result = await xSearch({ query: "claude code", limit: 5, stateDir, timeoutMs: 20000 });

  assert.equal(result.summary, "Fake posts about the query.");
  assert.equal(result.searchEvidence.source, "tool-receipt");
  assert.equal(result.searchEvidence.toolCalls[0].query, "claude code");
  assert.equal(result.permissions, "scoped");
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].text, "about claude code");
  assert.equal(result.posts[0].media[0].url, "https://pbs.twimg.com/media/fake.jpg");
  assert.equal(result.posts[0].media[0].path, undefined);
  assert.equal(result.mediaDir, null);
  assert.match(await fs.readFile(result.responsePath, "utf8"), /# X search: claude code/);
  // Nothing was downloaded.
  await assert.rejects(fs.access(path.join(stateDir, "media")));
});

test("search filters reject impossible or empty date windows before launching Grok", async () => {
  for (const [since, until] of [
    ["2026-02-29", undefined], ["2024-12-04", "2024-12-04"], ["2024-12-04", "2024-01-02"],
    [undefined, "2026-13-15"], ["2026-04-31", undefined],
  ]) await assert.rejects(xSearch({ query: "q", since, until }), /since|until/);
  assert.equal(searchFilters({ lang: "KO", since: "2024-02-29" }).lang, "ko");
  for (const limit of [NaN, 0, 1.5, 51]) assert.throws(() => searchFilters({ limit }), /limit/);
});

test("X result selection checks sources, authors, dates and duplicates before ordering and limiting", () => {
  const row = (id, createdAt, user = "Author") => ({
    url: "https://x.com/" + user + "/status/" + id,
    author: "Name (@" + user + ")", text: "post", createdAt, media: [],
  });
  const first = row(1, "2026-11-22T18:00:00-06:00");
  const second = row(2, "2026-11-23T03:00:00Z");
  const filters = { query: "q", from: "author", since: "2026-11-23", until: "2026-11-24", limit: 1, mode: "latest" };
  const rows = [first,
    { ...first, url: "https://mobile.twitter.com/Author/status/1/photo/2?s=1" },
    { ...first, url: "https://x.com.evil.example/Author/status/3" },
    { ...first, author: "Name (@other)" }, row(3, first.createdAt, "Other"),
    row(4, "2026-11-24T00:00:00Z"), row(5, "2026-02-30T00:00:00Z"), second,
    row(6, "2026-11-23T23:59:59Z"),
  ];
  const sources = new Map(["1", "2", "3", "4", "5"].map((id) => [id, "author"]));
  const { posts, skipped } = selectPosts(rows, filters, () => true, sources);
  assert.deepEqual(posts.map((p) => p.id), ["2"]);
  assert.deepEqual(skipped, { invalid: 1, differentPost: 0, author: 2, date: 2, duplicate: 1, uncited: 1, media: 0 });
  const top = selectPosts(rows, { ...filters, mode: "top" }, () => true, sources);
  assert.equal(top.posts[0].createdAt, "2026-11-23T00:00:00.000Z");
  const exact = selectPosts(rows, { ...filters, query: "https://x.com/i/web/status/1" }, () => true, sources);
  assert.deepEqual(exact.posts.map((p) => p.url), [first.url]);
  assert.equal(selectPosts([second], filters, () => true, new Map()).posts.length, 0);
});

test("status links, Snowflake timestamps and media types survive normalization", () => {
  for (const url of ["https://x.com/a/status/0", "https://x.com/a/status/1/evil", "javascript:bad",
    "https://x.com@evil.org/a/status/1", "https://x.com/a/status/99999999999999999999"]) assert.equal(postLink(url), undefined);
  const post = { url: "https://twitter.com/i/status/2138009661886365950?s=20", author: "Example (@sample)",
    createdAt: "2020-01-05", text: "sample", likes: -1, replies: 0,
    media: [{ type: "animated_gif", url: "ok" }, { type: "fake", url: "ok" }] };
  const { posts, skipped } = selectPosts([post], { query: "q", from: "sample", limit: 1 }, () => true);
  assert.equal(posts[0].createdAt, "2026-12-29T20:30:00.349Z");
  assert.equal(posts[0].url, "https://x.com/i/status/2138009661886365950");
  assert.equal(posts[0].media[0].type, "gif");
  assert.equal(skipped.media, 1);
  assert.equal(posts[0].likes, undefined);
  assert.equal(posts[0].replies, 0);
  for (const author of ["Sample @sample", "@sample (name)", "Sample (@sample) ✓"]) {
    const ok = selectPosts([{ ...post, author }], { from: "sample", limit: 1 }, () => true);
    assert.equal(ok.posts.length, 1);
  }
  const top = selectPosts([{ ...post, media: [] }, { ...post, url: "https://x.com/i/status/2138000856251298093" }],
    { mode: "top", limit: 1 }, () => false);
  assert.equal(top.skipped.media, 0);
  assert.deepEqual(top.notes, ["overLimit=1"]);
});

test("an unsafe X search inventory stops immediately and a CLI startup error reveals no stderr", () => {
  let calls = 0;
  const trace = searchTrace(() => { calls++; });
  trace.onLine(JSON.stringify({ type: "system", subtype: "init", session_id: "one", permissionMode: "dontAsk",
    tools: ["read_file"], mcp_servers: [] }));
  assert.equal(calls, 1);
  assert.throws(() => trace.finish(1, ""), (e) => e.details.reason === "local-tools-enabled");
  const startup = searchTrace();
  startup.onLine("Unexpected argument");
  assert.throws(() => startup.finish(1, "private diagnostic"),
    (e) => e.details.code === "X_SEARCH_CLI_FAILED" && !JSON.stringify(e).includes("private diagnostic"));
});

test("unified native X search requires the matching successful tool result and rejects ordinary web and fake evidence", () => {
  function run({ name = "x_search", id = "call", toolQuery = "abc", tools = [], session = "one", error = false } = {}) {
    const trace = searchTrace();
    const emit = (e) => trace.onLine(JSON.stringify({ session_id: "one", ...e }));
    emit({ type: "system", subtype: "init", permissionMode: "dontAsk", tools, mcp_servers: [] });
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "call", name, input: { query: "abc" } }] } });
    emit({ type: "user", session_id: session, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error,
      content: JSON.stringify({ type: "WebSearch", query: toolQuery, content: "a post",
        citations: ["https://x.com/sample/status/1?s=3", "https://example.com/"] }) }] } });
    emit({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: '{"posts":[]}' });
    return trace.finish(0, "");
  }
  assert.deepEqual(run().toolCalls, [{ name: "x_search", query: "abc", citations: ["https://x.com/sample/status/1"] }]);
  for (const bad of [{ name: "web_search" }, { name: "search_tool" }, { session: "two" }, { id: "other" },
    { tools: ["run_terminal_cmd"] }, { toolQuery: "different" }, { error: true }]) assert.throws(() => run(bad));
});

test("a real empty search differs from a missing, denied or unusable search in results and history", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "hub-x-empty-");
  const search = (query) => xSearch({ query, stateDir, timeoutMs: 20000 });
  const empty = await search("FAKE_EMPTY");
  assert.equal(empty.status, "completed");
  assert.deepEqual(empty.posts, []);
  assert.equal(empty.summary, "");
  for (const query of ["FAKE_CITED_EMPTY", "FAKE_UNCITED", "FAKE_RECOVERED"]) {
    const partial = await search(query);
    assert.equal(partial.status, "partial");
    assert.equal(partial.searchEvidence.source, "x-citations");
    assert.equal(partial.posts.length, query === "FAKE_RECOVERED" ? 1 : 0);
    assert.equal(partial.summary, "");
    assert.ok(partial.searchNotes.length);
    assert.ok((await fs.readFile(partial.responsePath, "utf8")).includes(partial.searchNotes[0]));
  }
  for (const [query, code] of Object.entries({
    FAKE_NO_SEARCH: "X_SEARCH_UNAVAILABLE", FAKE_DENIED: "X_SEARCH_FAILED", FAKE_REPORTED_FAILURE: "X_SEARCH_FAILED",
    FAKE_BAD: "X_SEARCH_BAD_RESULT", FAKE_WEB: "X_SEARCH_UNEXPECTED_TRACE", FAKE_LOGIN: "X_SEARCH_LOGIN_REQUIRED",
  })) await assert.rejects(search(query), (e) => e.details.code === code && !JSON.stringify(e).includes("private diagnostic"));
  const history = await listRequests({ stateDir, provider: "grok", mode: "x-search" });
  assert.equal(history.requests.filter((r) => r.status === "failed").length, 6);
  assert.deepEqual(await fs.readdir(path.join(stateDir, "workspace-agents")), []);
});

test("x search downloads only X media, and videos only when asked", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const base = await mediaServer(t);
  withEnv(t, { FAKE_X_MEDIA_URL: `${base}/media/a.jpg`, LLM_ROUTER_MCP_X_MEDIA_HOSTS: "127.0.0.1" });

  const photos = await xSearch({ query: "q", media: "download", stateDir, timeoutMs: 20000 });
  const [photo, video] = photos.posts[0].media;
  assert.deepEqual(await fs.readFile(photo.path), photoBytes);
  assert.match(photo.path, /\.png$/);
  assert.equal(photos.posts[0].media.length, 2);
  assert.equal(photos.skipped.media, 1);
  assert.ok(photos.mediaNotes.some((note) => /not an X media host/.test(note)));
  assert.equal(video.path, undefined);

  const progress = [];
  const withVideo = await xSearch({ query: "q", media: "download", includeVideo: true, stateDir, timeoutMs: 30000,
    onProgress: ({ message }) => progress.push(message) });
  assert.ok(progress.some((message) => message.includes("Grok X search")));
  assert.ok(progress.some((message) => message.includes("Downloading")));
  assert.ok(withVideo.elapsedMs >= withVideo.searchElapsedMs);
  assert.ok(withVideo.mediaElapsedMs > 0);
  for (const frame of withVideo.posts[0].media[1].frames ?? []) assert.ok((await fs.stat(frame)).size);
  assert.match(withVideo.posts[0].media[1].path, /\.mp4$/);
});

test("x search finds the real object after a placeholder in the text", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const result = await xSearch({ query: "FAKE_TEXT_JSON", stateDir, timeoutMs: 20000 });
  assert.equal(result.posts.length, 1);

  assert.equal(parseSearchResult("not json at all").result, null);
  assert.deepEqual(parseSearchResult('draft {"posts":[{}]} final {"posts":[]}').result.posts, []);
  await assert.rejects(xSearch({ query: "q", since: "yesterday" }), /since/);
  await assert.rejects(xSearch({ query: "q", from: "not a handle!" }), /handle/);
  await assert.rejects(xSearch({ query: " " }), /query/);
});

test("old state files are pruned and recent ones kept", async (t) => {
  const stateDir = await tempDir(t, "llm-router-prune-");
  const old = path.join(stateDir, "responses", "grok", "old.response.md");
  const recent = path.join(stateDir, "requests", "grok", "new.prompt.md");
  const oldMedia = path.join(stateDir, "media", "nonce-1", "1-1.jpg");
  const rendering = path.join(stateDir, "media", "render-in-progress");
  await fs.mkdir(rendering, { recursive: true });
  const workdirFile = path.join(stateDir, "workdirs", "grok", "AGENTS.md");
  for (const file of [old, recent, oldMedia, workdirFile]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "x");
  }
  const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  for (const file of [old, oldMedia, workdirFile]) {
    await fs.utimes(file, longAgo, longAgo);
  }

  const { removed } = await pruneState(stateDir, 14);
  assert.equal(removed, 2);
  await assert.rejects(fs.access(old));
  await assert.rejects(fs.access(path.dirname(oldMedia)));
  await fs.access(rendering);
  await fs.access(recent);
  await fs.access(workdirFile);
  assert.deepEqual(await pruneState(stateDir, 0), { removed: 0 });
});

test("X rejects mislabeled files and includes media in its deadline and cancellation", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const base = await mediaServer(t);
  withEnv(t, { FAKE_X_MEDIA_URL: base + "/bad.jpg", LLM_ROUTER_MCP_X_MEDIA_HOSTS: "127.0.0.1" });
  const options = { query: "q", media: "download", includeVideo: true, stateDir, timeoutMs: 20000 };
  const bad = await xSearch(options);
  assert.ok(bad.posts[0].media.every((item) => !item.path));
  assert.equal(bad.mediaDir, null);
  assert.deepEqual(await fs.readdir(path.join(stateDir, "media", bad.nonce)), []);
  assert.match(bad.mediaNotes.join("\n"), /invalid image/);
  assert.match(bad.mediaNotes.join("\n"), /invalid MP4/);
  process.env.FAKE_X_MEDIA_URL = base + "/slow.jpg";
  const partial = await xSearch({ ...options, timeoutMs: 4500 });
  assert.equal(partial.timedOut, true);
  assert.equal(partial.status, "partial");
  assert.equal(partial.posts.length, 1);
  assert.equal(partial.posts[0].media[0].path, undefined);
  assert.ok(partial.elapsedMs < 13000);
  const controller = new AbortController();
  await assert.rejects(xSearch({ ...options, signal: controller.signal, onProgress: ({ message }) => {
    if (message.includes("Downloading")) controller.abort();
  } }), (error) => error.details.cancelled);
});
