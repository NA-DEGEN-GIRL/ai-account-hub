import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CancelledNotificationSchema,
  isInitializeRequest,
  isJSONRPCRequest,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { createServer } from "../server.js";

export function httpHandler(hub) {
  // Each POST keeps its own transport, so closing one response can never abort
  // sibling requests. Only an initialized session may address another POST.
  const sessions = new Map();
  let active = 0;
  return async (req, res) => {
    const id = req.headers["mcp-session-id"];
    const session = sessions.get(id);
    if (id !== undefined && !session) return res.writeHead(404).end();
    if (req.method === "DELETE") {
      const version = req.headers["mcp-protocol-version"];
      if (!session || (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)))
        return res.writeHead(400).end();
      sessions.delete(id);
      await Promise.allSettled([...session.values()].map((server) => server.close()));
      return res.writeHead(200).end();
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      res.writeHead(415);
      res.end();
      return;
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      if ((size += chunk.length) > 8 * 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (Array.isArray(body)) throw Error("Batches disabled");
    if (res.destroyed) return;
    // A DELETE or idle eviction may have raced a slow upload.
    if (session && sessions.get(id) !== session) return res.writeHead(404).end();
    const init = isInitializeRequest(body);
    const request = isJSONRPCRequest(body);
    if (init && session) return res.writeHead(400).end();
    if (request && session?.has(body.id)) return res.writeHead(409).end();
    if (request && active >= 128) return res.writeHead(503).end();
    if (session) {
      sessions.delete(id);
      sessions.set(id, session);
    } else if (init && sessions.size >= 256) {
      const idle = [...sessions].find(([, pending]) => !pending.size);
      if (!idle) return res.writeHead(503).end();
      sessions.delete(idle[0]);
    }
    const server = createServer(hub, { http: true });
    const issued = init ? randomUUID() : undefined;
    if (issued) sessions.set(issued, new Map());
    if (request) {
      active++;
      session?.set(body.id, server);
    }
    if (session && !request) {
      server.server.setNotificationHandler(CancelledNotificationSchema, ({ params }) =>
        session.get(params.requestId)?.close(),
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: issued ? () => issued : undefined,
      enableJsonResponse: false,
    });
    res.once("close", () => {
      if (issued && (!res.writableFinished || res.statusCode !== 200)) sessions.delete(issued);
      if (request) {
        active--;
        session?.delete(body.id);
      }
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}
