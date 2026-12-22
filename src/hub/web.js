import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { refreshLimits } from "./limits.js";
import { probe } from "./accounts.js";

const assets = new Map([
  ["/", "index.html"],
  ["/app.js", "app.js"],
  ["/style.css", "style.css"],
]);
const mime = { html: "text/html", js: "text/javascript", css: "text/css" };
export function serviceToken(hub, name = "admin") {
  const file = path.join(hub.home, name + ".secret");
  try {
    writeFileSync(file, randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || (process.platform !== "win32" && stat.mode & 0o077))
    throw Error("Unsafe service token file");
  const token = readFileSync(file, "utf8");
  if (!/^[\w-]{43}$/.test(token)) throw Error("Invalid service token file");
  return token;
}
function matches(value, token) {
  const actual = Buffer.from(value || "");
  const expected = Buffer.from("Bearer " + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function reply(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
async function body(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw Error("JSON required");
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    if ((total += chunk.length) > 16384) throw Error("Too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
export function createWeb(hub, { mcp } = {}) {
  const admin = serviceToken(hub),
    client = mcp ? serviceToken(hub, "mcp") : null;
  const checking = new Map();
  return http.createServer({ requestTimeout: 120000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
    );
    const host = req.headers.host,
      origin = req.headers.origin;
    const port = req.socket.localPort;
    if (!["127.0.0.1:" + port, "localhost:" + port].includes(host) || (origin && origin !== "http://" + host))
      return reply(res, 403, { error: "Forbidden host or origin" });
    const route = req.url;
    if (req.method === "GET" && assets.has(route)) {
      const file = assets.get(route);
      res.setHeader("Content-Type", mime[file.split(".").pop()] + "; charset=utf-8");
      return res.end(readFileSync(new URL("../../web/" + file, import.meta.url)));
    }
    const call = mcp && route === "/mcp";
    if (!matches(req.headers.authorization, call ? client : admin))
      return reply(res, 401, { error: "인증 키를 확인하세요." });
    try {
      if (call) return await mcp(req, res);
      if (req.method === "GET" && route === "/api/summary") return reply(res, 200, hub.snapshot());
      if (req.method !== "POST") return reply(res, 405, { error: "Method not allowed" });
      const data = await body(req);
      switch (route) {
        case "/api/accounts":
          hub.add(data);
          break;
        case "/api/update":
          hub.update(data.id, data.patch);
          break;
        case "/api/routes":
          hub.setRoute(data);
          break;
        case "/api/limits":
          await refreshLimits(hub, hub.get(data.id));
          break;
        case "/api/probe": {
          const a = hub.get(data.id);
          if (!checking.has(a.id))
            checking.set(
              a.id,
              probe(hub, a).finally(() => checking.delete(a.id)),
            );
          await checking.get(a.id);
          break;
        }
        default:
          return reply(res, 404, { error: "Not found" });
      }
      reply(res, 200, hub.snapshot());
    } catch (e) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const error =
        e instanceof z.ZodError
          ? "입력 형식을 확인하세요."
          : /^(Account name|Unknown account|Duplicate account|Incompatible account)/.test(e.message)
            ? e.message
            : "요청을 처리할 수 없습니다.";
      reply(res, 400, { error });
    }
  });
}
export async function listen(hub, port, options) {
  const server = createWeb(hub, options);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}
