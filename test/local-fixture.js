import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";

export async function fixture(t, { host = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-local-routing-"));
  if (host) {
    const owner = new Hub(root);
    owner.setWorkspaceExecution("host");
    owner.close();
  }
  const hub = new Hub(root);
  const server = createServer(hub, { http: true });
  const client = new Client({ name: "local-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const sockets = [];
  t.after(async () => {
    await client.close();
    await server.close();
    for (const socket of sockets) {
      socket.closeAllConnections();
      socket.close();
    }
    hub.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await server.connect(right);
  await client.connect(left);

  async function add(
    id,
    model,
    {
      models = [{ id: model, loaded: true }],
      upgrade,
      malformed,
      enabled = true,
      status = 200,
      hang = false,
      onProbe,
      onPost,
      appliedEffort,
      response,
    } = {},
  ) {
    const posts = [];
    let probes = 0;
    const posted = Promise.withResolvers();
    const socket = http.createServer(async (req, res) => {
      if (malformed) return req.socket.end("Malformed status line\r\n\r\n");
      if (upgrade === req.method) {
        res.writeHead(101, { Connection: "Upgrade", Upgrade: "unavailable" }).end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && req.url === "/v1/models") {
        assert.equal(req.headers["x-local-llm-include-runtime"], "1");
        probes++;
        onProbe?.();
        if (!models) return;
        return res.end(
          JSON.stringify({
            data: models.map((entry) => (typeof entry === "string" ? { id: entry } : entry)),
          }),
        );
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
      assert.equal(req.headers["x-local-llm-require-loaded"], "1");
      let data = "";
      req.setEncoding("utf8");
      for await (const chunk of req) data += chunk;
      posts.push(JSON.parse(data));
      onPost?.();
      posted.resolve();
      if (hang) return;
      if (appliedEffort) res.setHeader("x-local-llm-reasoning-effort", appliedEffort);
      res.writeHead(typeof status === "function" ? status(posts.length) : status).end(
        JSON.stringify(
          (typeof response === "function" ? response(posts.at(-1), posts.length) : response) ?? {
            choices: [{ message: { role: "assistant", content: "Local answer" } }],
            usage: { total_tokens: 19 },
          },
        ),
      );
    });
    sockets.push(socket);
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const baseUrl = "http://127.0.0.1:" + socket.address().port + "/v1";
    hub.add({ id, provider: "local", mode: "local", baseUrl, model, enabled });
    return { posts, posted: posted.promise, probes: () => probes, baseUrl };
  }
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const ask = (args) => call("llm_headless_ask", { provider: "local", ...args });
  return { hub, client, add, call, ask };
}
