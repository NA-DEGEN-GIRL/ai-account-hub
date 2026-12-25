import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import {
  IS_WINDOWS,
  PROVIDERS,
  TMUX_LABEL,
  fakeCommand,
  installFakeClis,
  killTestServer,
  tempDir,
  tmuxAvailable,
  uniqueName
} from "./helpers.js";
import { killSession } from "../src/core.js";

const HAS_TMUX = await tmuxAvailable();
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGP4z8DwnxLMMGrAqAGjBgwXAwAwxP4QHCfkAAAAAABJRU5ErkJggg==",
  "base64"
);

test.after(killTestServer);

async function connect(t, extraEnv = {}) {
  const client = new Client({
    name: "llm-router-mcp-test-client",
    version: "0.0.0"
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["bin/llm-router-mcp.js"],
    cwd: process.cwd(),
    env: { ...process.env, ...extraEnv, LLM_ROUTER_MCP_TMUX_LABEL: TMUX_LABEL },
    stderr: "pipe"
  });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });
  return client;
}

test("stdio MCP server exposes the unified LLM router tools", async (t) => {
  const client = await connect(t);
  const result = await client.listTools();
  const names = result.tools.map((tool) => tool.name).sort();

  assert.deepEqual(names, [
    "llm_grok_video",
    "llm_headless_ask",
    "llm_list_providers",
    "llm_muse_video",
    "llm_requests",
    "llm_tmux_ask",
    "llm_tmux_capture",
    "llm_tmux_kill",
    "llm_tmux_release",
    "llm_tmux_send",
    "llm_tmux_start",
    "llm_tmux_status",
    "llm_tmux_wait",
    "llm_tmux_wait_start",
    "llm_video_status",
    "llm_write_input",
    "llm_x_search"
  ]);

  const listed = parseToolResult(
    await client.callTool({ name: "llm_list_providers", arguments: { check: true } })
  );
  const pkg = JSON.parse(await fs.readFile("package.json", "utf8"));
  assert.equal(listed.routerVersion, pkg.version);
  assert.deepEqual(listed.providers.map(({ id }) => id), PROVIDERS);
  assert.deepEqual(listed.check.providers.map(({ id }) => id), PROVIDERS);
  assert.equal(typeof listed.check.tmux.available, "boolean");
});

test("Muse aliases and headless progress work over stdio", async (t) => {
  const fakeBin = await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-muse-stdio-");
  const client = await connect(t, { LLM_ROUTER_MCP_PATH_PREFIX: fakeBin, LLM_ROUTER_MCP_STATE_DIR: stateDir });
  const progress = [];
  const result = parseToolResult(await client.callTool({
    name: "llm_headless_ask",
    arguments: { provider: "muse-code", markdown: "SAY: 반가워요", model: "muse-test" }
  }, CallToolResultSchema, { onprogress: (p) => progress.push(p) }));
  assert.equal(result.provider, "muse");
  assert.equal(result.answer, "반가워요");
  assert.deepEqual(result.args.slice(0, 6), [
    "exec", "--prompt-file", result.promptPath, "--no-session-log", "--model", "muse-test"
  ]);
  assert.match(progress[0].message, /Muse Code/);
  assert.doesNotMatch(JSON.stringify(progress), /반가워요/);
});

test("Grok Imagine video accepts a reference image and reports progress over stdio", async (t) => {
  const fakeBin = await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-grok-video-");
  const client = await connect(t, { LLM_ROUTER_MCP_PATH_PREFIX: fakeBin, LLM_ROUTER_MCP_STATE_DIR: stateDir });
  const reference = { path: path.join(stateDir, "red palette.png"), role: "Match this color" };
  await fs.writeFile(reference.path, RED_PNG);
  const progress = [];
  const name = "llm_grok_video";
  const prompt = "FAKE_GROK_VIDEO";
  const video = parseToolResult(await client.callTool({
    name,
    arguments: { prompt, referenceImages: [reference], durationSeconds: 5, resolution: "720p", aspectRatio: "16:9" }
  }, CallToolResultSchema, { onprogress: (p) => progress.push(p) }));
  assert.equal(video.success, true);
  assert.equal(video.provider, "grok");
  assert.equal(video.cwd, path.join(stateDir, "media", video.nonce));
  assert.equal(video.videoPath, path.join(video.cwd, "grok.mp4"));
  assert.equal(video.bytes, (await fs.stat(video.videoPath)).size);
  assert.deepEqual(await fs.readFile(path.join(video.cwd, "reference-1.png")), RED_PNG);
  assert.ok(progress.some((p) => /Grok Imagine/.test(p.message)));

  for (const args of [
    {},
    { prompt, durationSeconds: 16 },
    { prompt, referenceImages: Array(15).fill(reference) },
    { prompt, referenceImages: [reference], resolution: "1080p" }
  ]) {
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
});

test("Muse video forwards ordered image references and roles over stdio", async (t) => {
  const fakeBin = await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-muse-video-");
  const callsPath = path.join(stateDir, "muse-calls.jsonl");
  const client = await connect(t, {
    LLM_ROUTER_MCP_PATH_PREFIX: fakeBin,
    LLM_ROUTER_MCP_STATE_DIR: stateDir,
    FAKE_MUSE_VIDEO_CALLS: callsPath
  });
  const video = parseToolResult(await client.callTool({
    name: "llm_muse_video",
    arguments: { prompt: "FAKE_MUSE_VIDEO", durationSeconds: 6, aspectRatio: "9:16" }
  }));
  assert.equal(video.success, true);
  assert.equal(video.videoPath, path.join(stateDir, "media", video.nonce, "generated_videos", "fake.mp4"));
  assert.equal(video.bytes, (await fs.stat(video.videoPath)).size);

  // Distinct 16x16 RGBA PNGs let us check that each role keeps the correct image.
  const blue = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGElEQVR4nGNgYPj/nzI8asCoAaMGDBMDADKm/hDlteSrAAAAAElFTkSuQmCC",
    "base64"
  );
  const first = { path: path.join(stateDir, "opening shot.png"), role: "Use as the first frame" };
  const second = { path: path.join(stateDir, "palette.png"), role: "Match the sky color" };
  await fs.writeFile(first.path, RED_PNG);
  await fs.writeFile(second.path, blue);
  const generate = (referenceImages) => client.callTool({
    name: "llm_muse_video",
    arguments: { prompt: "FAKE_MUSE_VIDEO", referenceImages }
  });
  const single = parseToolResult(await generate([first]));
  const multiple = parseToolResult(await generate([first, second]));
  assert.deepEqual(await fs.readFile(path.join(single.cwd, "reference-1.png")), RED_PNG);
  assert.deepEqual(await fs.readFile(path.join(multiple.cwd, "reference-1.png")), RED_PNG);
  assert.deepEqual(await fs.readFile(path.join(multiple.cwd, "reference-2.png")), blue);

  const invalid = await client.callTool({ name: "llm_muse_video", arguments: { prompt: "test", durationSeconds: 3 } });
  assert.equal(invalid.isError, true);
  const badPath = path.join(stateDir, "bad.png");
  await fs.writeFile(badPath, "not an image");
  for (const references of [[], [{ path: first.path }], Array(21).fill(first), [first, { ...second, path: badPath }]]) {
    assert.equal((await generate(references)).isError, true);
  }

  const calls = (await fs.readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(calls.length, 3, "invalid references must fail before Muse starts");
  const [textOnly, one, two] = calls;
  assert.doesNotMatch(textOnly.prompt, /MUSE_TMUX_STARTED|Automation markers/);
  assert.match(textOnly.prompt, /muse\.video_generation/);
  const imageArgs = ({ args }) => args.flatMap((arg, i) => arg === "--image" ? [args[i + 1]] : []);
  assert.deepEqual(imageArgs(textOnly), []);
  assert.deepEqual(imageArgs(one), ["reference-1.png"]);
  assert.deepEqual(imageArgs(two), ["reference-1.png", "reference-2.png"]);
  assert.match(one.prompt, /reference-1\.png/);
  assert.match(one.prompt, /@Image1/);
  assert.ok(one.prompt.includes(first.role));
  assert.match(two.prompt, /reference-1\.png.*reference-2\.png/s);
  assert.match(two.prompt, /@Image1.*@Image2/s);
  assert.match(two.prompt, /Use as the first frame.*Match the sky color/s);
});

test("tool errors come back as error results with details", async (t) => {
  const client = await connect(t);
  const result = await client.callTool({
    name: "llm_tmux_status",
    arguments: { provider: "codex", sessionName: "bad.name" }
  });
  assert.equal(result.isError, true);
  const body = JSON.parse(result.content[0].text);
  assert.match(body.error, /sessionName/);
  assert.equal(body.details.sessionName, "bad.name");
});

test("stdio MCP server can ask a provider through a tmux-backed fake session", { skip: !HAS_TMUX }, async (t) => {
  const tmp = await tempDir(t, "llm-router-mcp-stdio-");
  const sessionName = uniqueName("stdio");
  t.after(async () => {
    await killSession({ provider: "claude", sessionName });
  });

  const client = await connect(t);
  const written = parseToolResult(
    await client.callTool({
      name: "llm_write_input",
      arguments: {
        provider: "claude",
        markdown: "End-to-end MCP request.",
        filename: "stdio.md",
        stateDir: tmp
      }
    })
  );

  const progress = [];
  const asked = parseToolResult(
    await client.callTool(
      {
        name: "llm_tmux_ask",
        arguments: {
          provider: "claude",
          inputPath: written.inputPath,
          sessionName,
          command: fakeCommand(),
          cwd: process.cwd(),
          stateDir: tmp,
          timeoutMs: 20000,
          pollMs: 50
        }
      },
      CallToolResultSchema,
      { timeout: 240000, onprogress: (notification) => progress.push(notification) }
    )
  );

  assert.equal(asked.completed, true);
  assert.equal(asked.timedOut, false);
  assert.match(asked.answer, /fake tmux/);
  assert.match(asked.responsePath, /\.response\.md$/);
  assert.match(await fs.readFile(asked.responsePath, "utf8"), /fake tmux/);
  assert.ok(progress.length >= 1, "progress notifications were sent");

  const killed = parseToolResult(
    await client.callTool({ name: "llm_tmux_kill", arguments: { provider: "claude", sessionName } })
  );
  assert.equal(killed.killed, true);
});

test("a client that disconnects takes running headless CLIs with it", async (t) => {
  const fakeBin = await installFakeClis(t);
  const stateDir = await tempDir(t, "llm-router-mcp-shutdown-");
  const pidFile = path.join(stateDir, "slow.pid");
  const slowScript = path.join(stateDir, "slow.js");
  await fs.writeFile(
    slowScript,
    `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 120000);\n`
  );
  if (IS_WINDOWS) {
    await fs.writeFile(path.join(fakeBin, "claude.cmd"), `@echo off\r\n"${process.execPath}" "${slowScript}"\r\n`);
  } else {
    await fs.writeFile(path.join(fakeBin, "claude"), `#!/usr/bin/env bash\nexec '${process.execPath}' '${slowScript}'\n`, {
      mode: 0o755
    });
  }

  // Raw stdio rather than the SDK client, whose close() force-kills a server
  // that takes more than two seconds to exit.
  const server = spawn(process.execPath, ["bin/llm-router-mcp.js"], {
    env: { ...process.env, LLM_ROUTER_MCP_PATH_PREFIX: fakeBin, LLM_ROUTER_MCP_TMUX_LABEL: TMUX_LABEL },
    stdio: ["pipe", "pipe", "inherit"]
  });
  const exited = new Promise((resolve) => server.on("exit", resolve));
  const send = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "llm_headless_ask",
      arguments: { provider: "claude", markdown: "slow", stateDir, cwd: process.cwd(), timeoutMs: 120000 }
    }
  });
  let pid = null;
  for (let i = 0; i < 300 && pid === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    pid = Number(await fs.readFile(pidFile, "utf8").catch(() => "")) || null;
  }
  assert.ok(pid, "the slow CLI started");
  server.stdin.end();
  await exited;

  let alive = true;
  for (let i = 0; i < 150 && alive; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the headless CLI was killed");
});

function parseToolResult(result) {
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

test("MCP exposes protocol errors and history, rejects duplicate nonces, and passes effort to the CLI", async (t) => {
  const fakeBin = await installFakeClis(t);
  const stateDir = await tempDir(t, "router-history-");
  const client = await connect(t, { LLM_ROUTER_MCP_PATH_PREFIX: fakeBin, LLM_ROUTER_MCP_STATE_DIR: stateDir });
  const call = (args) => client.callTool({ name: "llm_headless_ask", arguments: args });
  const failed = await call({ provider: "agy", markdown: "AGY_ERROR" });
  assert.equal(failed.isError, true);
  const error = JSON.parse(failed.content[0].text);
  assert.equal(error.success, false);
  assert.equal(error.ok, false);
  assert.equal(error.status, "failed");
  assert.equal(error.responsePath, null);
  const args = { provider: "claude", markdown: "SAY: first secret answer", nonce: "Review-2026", effort: "high" };
  const pair = await Promise.all([call(args), call(args)]);
  assert.equal(pair.filter((result) => result.isError).length, 1);
  const one = parseToolResult(pair.find((result) => !result.isError));
  assert.equal(one.args[one.args.indexOf("--effort") + 1], "high");
  const duplicate = await call({ ...args, markdown: "SAY: replacement" });
  assert.equal(JSON.parse(duplicate.content[0].text).code, "NONCE_IN_USE");
  assert.equal((await fs.readFile(one.responsePath, "utf8")).trim(), "first secret answer");
  const recent = parseToolResult(await client.callTool({
    name: "llm_requests", arguments: { provider: "claude", status: "completed", limit: 1 }
  }));
  assert.equal(recent.total, 1);
  assert.equal(recent.requests[0].effort, "high");
  assert.equal(recent.requests[0].nonce, args.nonce);
  assert.doesNotMatch(JSON.stringify(recent), /first secret answer/);
  assert.equal((await call({ ...args, inputPath: one.inputPath })).isError, true);
});

test("a second MCP process can find and replay a completed video without a second launch", async (t) => {
  const stateDir = await tempDir(t, "router-video-client-");
  const callsPath = path.join(stateDir, "calls.jsonl");
  const env = { LLM_ROUTER_MCP_STATE_DIR: stateDir, LLM_ROUTER_MCP_PATH_PREFIX: await installFakeClis(t),
    FAKE_MUSE_VIDEO_CALLS: callsPath };
  const [a, b] = await Promise.all([connect(t, env), connect(t, env)]);
  const name = "llm_muse_video";
  const args = { prompt: "FAKE_MUSE_VIDEO", idempotencyKey: "client-retry-1" };
  const results = await Promise.all([a, b].map((client) => client.callTool({ name, arguments: args })));
  const jobs = results.map(parseToolResult);
  assert.equal(jobs[0].nonce, jobs[1].nonce);
  const found = parseToolResult(await b.callTool({
    name: "llm_video_status", arguments: { idempotencyKey: args.idempotencyKey }
  }));
  assert.equal(found.success, true);
  assert.equal(found.status, "completed");
  assert.equal(found.videoPath, jobs.find((job) => job.success).videoPath);
  await fs.unlink(found.videoPath);
  const unavailable = parseToolResult(await a.callTool({
    name: "llm_video_status", arguments: { nonce: found.nonce }
  }));
  assert.equal(unavailable.ok, true);
  assert.equal(unavailable.status, "unknown");
  assert.equal(unavailable.success, false);
  assert.equal(unavailable.videoPath, undefined);
  const missing = await a.callTool({ name: "llm_video_status", arguments: { idempotencyKey: "never-sent" } });
  assert.equal(missing.isError, true);
  assert.equal(JSON.parse(missing.content[0].text).code, "VIDEO_NOT_FOUND");
  assert.equal((await fs.readFile(callsPath, "utf8")).trim().split("\n").length, 1);
});
