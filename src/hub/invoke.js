import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.js";

// A one-shot CLI call goes through the same MCP schema and routing as a client.
export async function invoke(hub, name, args) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // A one-shot process cannot keep a render alive after returning "running".
  // Wait for its receipt here. Long-lived MCP servers can still reply early.
  const server = createServer(hub, { waitForSound: true, oneShot: true });
  const client = new Client({ name: "account-hub-cli", version: "1" });
  await server.connect(serverSide);
  try {
    await client.connect(clientSide);
    const r = await client.callTool({ name, arguments: args }, undefined, {
      timeout: Math.min(
        2147483647,
        Math.max(1800000, Math.max(args.timeoutMs || 0, args.maxWaitMs || 0) + 90000),
      ),
    });
    let body;
    try {
      body = JSON.parse(r.content[0].text);
    } catch {
      body = { ok: false, error: r.content[0]?.text || "Invalid tool response" };
    }
    if (r.isError) process.exitCode = 1;
    return body;
  } finally {
    try {
      await client.close();
      await server.close();
    } finally {
      // The CLI owns the database. A client timeout may leave dispatched
      // work saving its receipt after the in-memory transport has closed.
      await Promise.allSettled(hub.activeRequests);
    }
  }
}
export async function jsonInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 8 * 1024 * 1024) throw Error("Input too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(
      Buffer.concat(chunks)
        .toString("utf8")
        .replace(/^\uFEFF/, "") || "{}",
    );
  } catch {
    throw Error("Expected one JSON object on stdin");
  }
}
