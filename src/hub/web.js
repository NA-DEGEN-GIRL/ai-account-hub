import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { refreshLimits } from "./limits.js";
import { probe } from "./accounts.js";
import { authManager, AuthError, cliPath } from "./auth.js";
import { readIdentity } from "./identity.js";
import { BusyError, serialized } from "./locks.js";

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
  return readToken(file);
}
function readToken(file) {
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
function matchesAdmin(hub, value) {
  // Older scripts can still use an explicitly issued key. A fresh UI needs no admin.secret.
  try {
    return matches(value, readToken(path.join(hub.home, "admin.secret")));
  } catch {
    return false;
  }
}
function reply(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
async function body(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw Error("JSON required");
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    if ((total += chunk.length) > 16384) throw Error("Too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
export function createWeb(hub, { mcp } = {}) {
  const client = mcp ? serviceToken(hub, "mcp") : null;
  const checking = new Map();
  const identities = new Map();
  const auth = authManager(hub);
  function snapshot() {
    const data = hub.snapshot();
    const labels = new Map(
      hub.db
        .prepare("SELECT accountId,alias FROM account_alias")
        .all()
        .map((r) => [r.accountId, r.alias]),
    );
    const revisions = new Map(
      hub.db
        .prepare("SELECT accountId,revision FROM login_revision")
        .all()
        .map((r) => [r.accountId, r.revision]),
    );
    for (const a of data.accounts) {
      a.loginRevision = revisions.get(a.id) ?? 0;
      a.alias = labels.get(a.id) ?? "";
      const progress = auth.status(a.id);
      a.auth = progress.state === "pending" ? progress.action : null;
      a.authFallback =
        progress.state === "error" && !!progress.command && progress.loginRevision === a.loginRevision;
    }
    return { ...data, cliPath };
  }
  return http.createServer({ requestTimeout: 120000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
    );
    const host = req.headers.host,
      origin = req.headers.origin;
    const port = req.socket.localPort;
    if (
      req.socket.remoteAddress !== "127.0.0.1" ||
      !["127.0.0.1:" + port, "localhost:" + port].includes(host) ||
      (origin !== undefined && origin !== "http://" + host)
    )
      return reply(res, 403, { error: "Forbidden host or origin" });
    const route = req.url;
    if (req.method === "GET" && assets.has(route)) {
      const file = assets.get(route);
      res.setHeader("Content-Type", mime[file.split(".").pop()] + "; charset=utf-8");
      return res.end(readFileSync(new URL("../../web/" + file, import.meta.url)));
    }
    const authorization = req.headers.authorization;
    if (route === "/mcp") {
      if (!mcp) return reply(res, 404, { error: "Not found" });
      if (!matches(authorization, client)) return reply(res, 401, { error: "MCP 키를 확인하세요." });
    } else if (authorization !== undefined) {
      if (!matchesAdmin(hub, authorization)) return reply(res, 401, { error: "Invalid credentials" });
    } else {
      // A non-simple header prevents cross-origin browser requests without CORS.
      // Any local process can set it. Only use this interface on a trusted host.
      if (!route.startsWith("/api/") || req.headers["x-ai-hub"] !== "local-ui")
        return reply(res, 401, { error: "관리 화면에서 다시 시도하세요." });
      const site = req.headers["sec-fetch-site"];
      if ((site !== undefined && site !== "same-origin") || (req.method === "POST" && !origin))
        return reply(res, 403, { error: "Forbidden request source" });
    }
    try {
      if (route === "/mcp") return await mcp(req, res);
      if (req.method === "GET" && route === "/api/summary") return reply(res, 200, snapshot());
      if (req.method !== "POST") return reply(res, 405, { error: "Method not allowed" });
      const data = await body(req);
      switch (route) {
        case "/api/identity": {
          const a = hub.get(data.id);
          if (a.mode === "key") return reply(res, 200, { identity: null });
          const busy = { identity: null, busy: true };
          if (auth.status(a.id).state === "pending") return reply(res, 200, busy);
          if (!identities.has(a.id)) {
            const lookup = serialized(
              hub,
              "probe:" + a.id,
              hub.stopping.signal,
              () => readIdentity(hub, a, hub.stopping.signal),
              1500,
            )
              .then((identity) => ({ identity }))
              .catch((e) => (e instanceof BusyError ? busy : { identity: null }))
              .finally(() => identities.delete(a.id));
            identities.set(a.id, lookup);
          }
          const result = await identities.get(a.id);
          return reply(res, 200, auth.status(a.id).state === "pending" ? busy : result);
        }
        case "/api/alias":
          hub.setAlias(data.id, data.alias);
          break;
        case "/api/auth":
          return reply(res, 200, auth.begin(data));
        case "/api/auth/status":
          return reply(res, 200, auth.status(hub.get(data.id).id));
        case "/api/auth/cancel":
          return reply(res, 200, auth.cancel(hub.get(data.id).id));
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
              probe(hub, a, "chat", hub.stopping.signal).finally(() => checking.delete(a.id)),
            );
          auth.checked(a.id, await checking.get(a.id));
          break;
        }
        default:
          return reply(res, 404, { error: "Not found" });
      }
      reply(res, 200, snapshot());
    } catch (e) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof BusyError)
        return reply(res, 409, { error: "계정 작업이 진행 중입니다. 완료 후 다시 시도하세요." });
      const error =
        e instanceof AuthError
          ? e.message
          : e instanceof z.ZodError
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
