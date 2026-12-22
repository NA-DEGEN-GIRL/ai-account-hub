import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hub } from "../src/hub/store.js";
import { acquire } from "../src/hub/locks.js";
import { httpHandler } from "../src/hub/mcp.js";
import { listen, serviceToken } from "../src/hub/web.js";

async function until(fn) {
  const deadline = Date.now() + 8000;
  while (!fn()) {
    assert.ok(Date.now() < deadline, "HTTP request did not reach the expected state");
    await delay(25);
  }
}

async function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), "hub-http-cancel-"));
  const hub = new Hub(home);
  // Block both calls at the probe lock, before any provider can start.
  const unlock = ["left", "right"].map((id) => {
    hub.add({ id, provider: "muse" });
    return acquire(hub, "probe:" + id);
  });
  const server = await listen(hub, 0, { mcp: httpHandler(hub) });
  const url = new URL("http://127.0.0.1:" + server.address().port + "/mcp");
  const headers = {
    authorization: "Bearer " + serviceToken(hub, "mcp"),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const clients = [];
  t.after(async () => {
    hub.stopping.abort();
    await Promise.allSettled(clients.map((client) => client.close()));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await Promise.allSettled([...hub.activeRequests]);
    for (const release of unlock) release();
    hub.close();
    rmSync(home, { recursive: true, force: true });
  });
  const busy = (id) => !!hub.db.prepare("SELECT 1 FROM lease WHERE name GLOB ?").get("use:" + id + ":*");
  const post = (body, sessionId, signal) =>
    fetch(url, {
      method: "POST",
      headers: { ...headers, ...(sessionId && { "mcp-session-id": sessionId }) },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      signal,
    });
  async function connect() {
    const client = new Client({ name: "cancellation-test", version: "1" });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
    await client.connect(transport);
    const id = transport.sessionId;
    assert.ok(id);
    return { client, transport, id };
  }
  return { post, busy, connect, hub };
}

const ask = (account) => ({
  name: "llm_headless_ask",
  arguments: { provider: "muse", account, markdown: "test only" },
});

test("SDK cancellation aborts only its own HTTP session even with identical request IDs", async (t) => {
  const { post, busy, connect, hub } = await fixture(t);
  const a = await connect(),
    b = await connect();
  assert.notEqual(a.id, b.id);
  const first = new AbortController(),
    second = new AbortController();
  const left = assert.rejects(a.client.callTool(ask("left"), undefined, { signal: first.signal }));
  const right = assert.rejects(b.client.callTool(ask("right"), undefined, { signal: second.signal }));
  await until(() => busy("left") && busy("right"));
  const cancel = { method: "notifications/cancelled", params: { requestId: 1 } };
  assert.equal((await post(cancel, "unknown-session")).status, 404);
  assert.equal((await post(cancel)).status, 202);
  assert.ok(busy("left") && busy("right"));
  first.abort();
  await left;
  await until(() => !busy("left"));
  assert.ok(busy("right"));
  assert.ok((await a.client.listTools()).tools.length);
  await b.transport.terminateSession();
  await until(() => !busy("right") && !hub.activeRequests.size);
  assert.equal((await post(cancel, b.id)).status, 404);
  await b.client.close();
  await right;
});

test("disconnect releases an HTTP call, rejects duplicate IDs and preserves direct POST", async (t) => {
  const { post, busy, connect } = await fixture(t);
  const { id } = await connect();
  const params = { id: "same", method: "tools/call", params: ask("left") };
  const controller = new AbortController();
  const work = post(params, id, controller.signal)
    .then((res) => res.text())
    .catch((e) => e.name);
  await until(() => busy("left"));
  assert.equal((await post(params, id)).status, 409);
  controller.abort();
  await work;
  await until(() => !busy("left"));
  for (const session of [id, undefined]) {
    const response = await post({ id: "same", method: "ping" }, session);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"result"/);
  }
});
