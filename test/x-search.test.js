import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { installFakeClis, tempDir } from "./helpers.js";
import { pruneState } from "../src/core.js";
import { parseSearchResult, xSearch } from "../src/x-search.js";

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
  const query = "from:example @example @/synthetic.txt";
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
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].text, "about claude code");
  assert.equal(result.posts[0].media[0].url, "https://pbs.twimg.com/media/fake.jpg");
  assert.equal(result.posts[0].media[0].path, undefined);
  assert.equal(result.mediaDir, null);
  assert.match(await fs.readFile(result.responsePath, "utf8"), /# X search: claude code/);
  // Nothing was downloaded.
  await assert.rejects(fs.access(path.join(stateDir, "media")));
});

test("x search downloads only X media, and videos only when asked", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const base = await mediaServer(t);
  withEnv(t, { FAKE_X_MEDIA_URL: `${base}/media/a.jpg`, LLM_ROUTER_MCP_X_MEDIA_HOSTS: "127.0.0.1" });

  const photos = await xSearch({ query: "q", media: "download", stateDir, timeoutMs: 20000 });
  const [photo, foreign, video] = photos.posts[0].media;
  assert.deepEqual(await fs.readFile(photo.path), photoBytes);
  assert.match(photo.path, /\.png$/);
  assert.equal(foreign.path, undefined);
  assert.ok(photos.mediaNotes.some((note) => /not an X media host/.test(note)));
  assert.equal(video.path, undefined);

  const progress = [];
  const withVideo = await xSearch({ query: "q", media: "download", includeVideo: true, stateDir, timeoutMs: 30000,
    onProgress: ({ message }) => progress.push(message) });
  assert.ok(progress.some((message) => message.includes("Grok X search")));
  assert.ok(progress.some((message) => message.includes("Downloading")));
  assert.ok(withVideo.elapsedMs >= withVideo.searchElapsedMs);
  assert.ok(withVideo.mediaElapsedMs > 0);
  for (const frame of withVideo.posts[0].media[2].frames ?? []) assert.ok((await fs.stat(frame)).size);
  assert.match(withVideo.posts[0].media[2].path, /\.mp4$/);
});

test("x search finds the real object after a placeholder in the text", async (t) => {
  await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-x-");
  const result = await xSearch({ query: "FAKE_TEXT_JSON", stateDir, timeoutMs: 20000 });
  assert.equal(result.posts.length, 1);

  assert.equal(parseSearchResult("not json at all").result, null);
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
  assert.deepEqual(await fs.readdir(bad.mediaDir), []);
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
