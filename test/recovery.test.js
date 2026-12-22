import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  ensureSession, killSession, listRequests, sendInput, status, waitForResponse
} from "../src/core.js";
import { TMUX_LABEL, fakeCommand, killTestServer, paneExitStatus, tempDir, tmuxAvailable, uniqueName } from "./helpers.js";

const tmuxTest = await tmuxAvailable() ? test : test.skip;
test.after(killTestServer);

async function session(t) {
  const sessionName = uniqueName("recovery");
  // Hooks run in registration order. Windows holds the cwd until tmux closes.
  t.after(() => killSession({ provider: "claude", sessionName }));
  const stateDir = await tempDir(t, "router-recovery-");
  return { stateDir, sessionName, cwd: stateDir, provider: "claude",
    command: fakeCommand(), inputMode: "file", outputMode: "pane", timeoutMs: 30000, pollMs: 75 };
}

tmuxTest("a slow waiter reloads a second waiter's saved response after the session disappears", async (t) => {
  const options = await session(t);
  const sent = await sendInput({ ...options, markdown: "GATE_COMPLETION" });
  const wait = { ...options, nonce: sent.nonce };
  let other;
  const result = await waitForResponse({ ...wait, onProgress: async ({ message }) => {
    if (other || !message.includes("started answering")) return;
    await fs.writeFile(path.join(options.stateDir, "release-turn"), "open");
    other = await waitForResponse(wait);
    await killSession(options);
  } });
  assert.equal(other?.answer, "verified answer");
  assert.equal(result.answer, other.answer);
  assert.equal(result.responsePath, other.responsePath);
  assert.equal(result.recovered, true);
  const { requests } = await listRequests({ stateDir: options.stateDir, nonce: sent.nonce });
  assert.equal(requests[0].status, "completed");
  assert.equal(requests[0].responsePath, other.responsePath);
});

tmuxTest("replacing a dead session closes the old request with a preserved fallback", async (t) => {
  const options = await session(t);
  const sent = await sendInput({ ...options, markdown: "CRASH_DURING_TURN" });
  const deadline = Date.now() + 20000;
  while ((await status(options)).running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const exitStatus = await paneExitStatus(options.sessionName, 7);
  const current = await ensureSession(options);
  assert.equal(current.replacedDeadSession.exitStatus, exitStatus);
  const { requests } = await listRequests({ stateDir: options.stateDir, nonce: sent.nonce });
  assert.equal(requests[0].status, "session_ended");
  assert.equal(requests[0].exitStatus, exitStatus);
  assert.match(await fs.readFile(requests[0].fallbackPath, "utf8"), /fake crash after submission/);
  const previous = await waitForResponse({ ...options, nonce: sent.nonce, timeoutMs: 1000, maxWaitMs: 1000 });
  assert.equal(previous.sessionEnded, true);
  assert.equal(previous.fallbackPath, requests[0].fallbackPath);
  assert.equal(previous.timedOut, false);
});

tmuxTest("MCP reports a startup crash as a terminal error instead of a successful start", async (t) => {
  const options = await session(t);
  const client = new Client({ name: "router-startup-check", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["bin/llm-router-mcp.js"], stderr: "pipe",
    env: { ...process.env, LLM_ROUTER_MCP_TMUX_LABEL: TMUX_LABEL, LLM_ROUTER_MCP_STATE_DIR: options.stateDir }
  }));
  t.after(() => client.close());
  const result = await client.callTool({ name: "llm_tmux_start", arguments: {
    provider: options.provider, sessionName: options.sessionName, cwd: options.cwd, command: fakeCommand("--fake-exit", "3")
  } });
  const body = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(body.ok, false);
  assert.equal(body.status, "session_ended");
  assert.equal(body.exitStatus, await paneExitStatus(options.sessionName, 3));
  assert.equal(body.timedOut, false);
  assert.match(body.paneTail, /fake fatal error/);
});
