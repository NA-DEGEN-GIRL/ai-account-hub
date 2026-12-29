import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { refreshLimits } from "./limits.js";
import { probe } from "./accounts.js";
import { authManager, AuthError, checkPins, cliPath } from "./auth.js";
import { hasPrivateKey, isPrivateKeyRef, managePrivateKey } from "./private-keys.js";
import { readIdentity } from "./identity.js";
import { localBaseUrl } from "./local-config.js";
import { localModelCatalog, localProbeFailure } from "./local-chat.js";
import { removeAccount } from "./remove-account.js";
import { BusyError, serialized } from "./locks.js";
import { ModelAliasConflict, providers, RegistrationChangedError } from "./store.js";
import { maintenance } from "./maintenance.js";
import { SettingsError } from "./model-defaults.js";

const localModelsRequest = z.strictObject({ baseUrl: localBaseUrl });
const accountEdits = new Set([
  "/api/update",
  "/api/alias",
  "/api/names",
  "/api/auth",
  "/api/auth/cancel",
  "/api/remove",
  "/api/private-key/convert",
  "/api/private-key/replace",
  "/api/private-key/delete",
]);
const assets = new Map([
  ["/", "index.html"],
  ["/app.js", "app.js"],
  ["/settings.js", "settings.js"],
  ["/settings.css", "settings.css"],
  ["/style.css", "style.css"],
]);
const mime = { html: "text/html", js: "text/javascript", css: "text/css" };
export function serviceToken(hub, name = "admin") {
  const file = path.join(hub.home, name + ".secret");
  try {
    writeFileSync(file, randomBytes(32).toString("base64url"), {
      flag: "wx",
      mode: 0o600,
    });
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
// A reset or "exclude all" has no ordered IDs to check. Bind all route
// edits to the provider's visible registrations without enlarging the POST
// body for long orders. Priority changes alone do not replace accounts.
function routeRevision(accounts, provider) {
  const ids = accounts
    .filter((a) => a.provider === provider)
    .map((a) => a.registration)
    .sort();
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}
function saveRoute(hub, { expectedRouteRevision, ...route }) {
  if (expectedRouteRevision === undefined) return hub.setRoute(route);
  return hub.transaction(() => {
    const accounts = hub.db
      .prepare(
        "SELECT a.provider,r.registration FROM account a " +
          "JOIN account_registration r ON r.accountId=a.id WHERE a.mode!='archived' AND a.provider=?",
      )
      .all(z.enum(providers).parse(route.provider));
    if (expectedRouteRevision !== routeRevision(accounts, route.provider))
      throw new RegistrationChangedError();
    return hub.setRoute(route);
  });
}
// Legacy probes use a public call ID with no UUID. Pin the current registration
// before queuing so two lifetimes of the same ID never share an in-flight result.
function lookupTarget(hub, id, expected) {
  const registration = expected ?? hub.registration(id);
  if (!registration) throw new RegistrationChangedError();
  hub.assertRegistration(id, registration);
  return { a: hub.get(id), registration, key: id + ":" + registration };
}
export function createWeb(hub, { mcp, cliManager, loadCatalog } = {}) {
  const manage = maintenance(hub, { cliManager, loadCatalog });
  const client = mcp ? serviceToken(hub, "mcp") : null;
  const checking = new Map();
  const identities = new Map();
  const auth = authManager(hub);
  function snapshot() {
    // Keep the account rows, names and registration UUIDs on one SQLite snapshot.
    hub.db.exec("SAVEPOINT dashboard_snapshot");
    try {
      return readSnapshot();
    } finally {
      hub.db.exec("RELEASE dashboard_snapshot");
    }
  }
  function readSnapshot() {
    const data = hub.snapshot();
    const callIds = hub.callIds();
    const existing = new Map(
      hub.db
        .prepare("SELECT * FROM account_registration")
        .all()
        .map((row) => [row.accountId, row.registration]),
    );
    const suggestedIds = {};
    for (const provider of providers) {
      let id,
        n = 0;
      do {
        id = provider + "-" + String(++n).padStart(2, "0");
      } while (existing.has(id) || hub.resolveId(id) !== id);
      suggestedIds[provider] = id;
    }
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
      a.registration = existing.get(a.id);
      if (a.mode === "key") {
        const local = isPrivateKeyRef(a.keyRef);
        a.keyStorage = local ? "private" : "env";
        a.hasPrivateKey = local && hasPrivateKey(hub, a);
        if (local) delete a.keyRef;
      }
      a.callId = callIds.get(a.id) ?? a.id;
      a.loginRevision = revisions.get(a.id) ?? 0;
      a.alias = labels.get(a.id) ?? "";
      const progress = auth.status(a.id);
      a.auth = progress.state === "pending" ? progress.action : null;
      a.authFallback =
        progress.state === "error" && !!progress.command && progress.loginRevision === a.loginRevision;
    }
    const routeRevisions = Object.fromEntries(providers.map((p) => [p, routeRevision(data.accounts, p)]));
    return { ...data, cliPath, suggestedIds, routeRevisions };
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
      // Old tabs can outlive a server upgrade. They must reload before editing.
      // Bearer scripts may continue to use the original ID-only API.
      if (authorization === undefined) {
        if (route === "/api/routes" && !data?.expectedRouteRevision) throw new RegistrationChangedError();
        if (accountEdits.has(route)) {
          if (!data?.expectedRegistration) throw new RegistrationChangedError();
          hub.assertRegistration(data.id, data.expectedRegistration);
        }
      }
      if (route.startsWith("/api/cli/") || route === "/api/settings" || route.startsWith("/api/settings/"))
        return reply(res, 200, await manage(route, data));
      switch (route) {
        case "/api/local/models": {
          const { baseUrl } = localModelsRequest.parse(data);
          try {
            return reply(res, 200, await localModelCatalog(baseUrl, hub.stopping.signal));
          } catch (error) {
            const status = localProbeFailure(error);
            const message = {
              "local-unreachable": "서버에 연결할 수 없습니다. 주소와 실행 상태를 확인하세요.",
              "local-tls": "로컬 서버의 TLS 인증서를 확인하세요.",
              "local-invalid": "서버가 OpenAI 호환 모델 목록을 반환하지 않았습니다.",
              "local-timeout": "서버가 8초 안에 모델 목록을 반환하지 않았습니다.",
              "local-interrupted": "목록을 받는 중 서버와의 연결이 끊어졌습니다.",
            }[status];
            return reply(res, 502, {
              error:
                message ??
                (status.startsWith("local-http-")
                  ? "모델 목록 요청에 서버가 HTTP " + status.slice(-3) + " 오류를 반환했습니다."
                  : "모델 목록을 불러오지 못했습니다. 서버 주소와 실행 상태를 확인하세요."),
            });
          }
        }
        case "/api/identity": {
          const { a, registration, key } = lookupTarget(hub, data.id, data.expectedRegistration);
          if (a.mode === "key" || a.mode === "local") return reply(res, 200, { identity: null });
          const busy = { identity: null, busy: true };
          if (auth.status(a.id).state === "pending") return reply(res, 200, busy);
          if (!identities.has(key)) {
            const lookup = serialized(
              hub,
              "probe:" + a.id,
              hub.stopping.signal,
              () => {
                hub.assertRegistration(a.id, registration);
                return readIdentity(hub, a, hub.stopping.signal);
              },
              1500,
            )
              .then((identity) => ({ identity }))
              .catch((e) => {
                if (e instanceof RegistrationChangedError) throw e;
                return e instanceof BusyError ? busy : { identity: null };
              })
              .finally(() => identities.delete(key));
            identities.set(key, lookup);
          }
          const result = await identities.get(key);
          hub.assertRegistration(a.id, registration);
          return reply(res, 200, auth.status(a.id).state === "pending" ? busy : result);
        }
        case "/api/alias":
          hub.setAlias(data.id, data.alias, data.expectedRegistration);
          break;
        case "/api/names": {
          const { id, ...names } = data;
          hub.setNames(id, names);
          break;
        }
        case "/api/auth":
          return reply(res, 200, auth.begin(data));
        case "/api/auth/status":
        case "/api/auth/cancel": {
          hub.assertRegistration(data.id, data.expectedRegistration);
          const { id } = hub.get(data.id);
          return reply(res, 200, route === "/api/auth/status" ? auth.status(id) : auth.cancel(id));
        }
        case "/api/private-key/add":
        case "/api/private-key/convert":
        case "/api/private-key/replace":
        case "/api/private-key/delete":
          await managePrivateKey(hub, route.split("/").at(-1), data, checkPins);
          break;
        case "/api/accounts":
          hub.add(data);
          break;
        case "/api/remove": {
          const result = await removeAccount(hub, data, hub.stopping.signal);
          auth.forget(data.id);
          return reply(res, 200, result);
        }
        case "/api/update":
          hub.update(data.id, data.patch, data.expectedRegistration);
          break;
        case "/api/routes":
          saveRoute(hub, data);
          break;
        case "/api/limits":
          hub.assertRegistration(data.id, data.expectedRegistration);
          await refreshLimits(hub, hub.get(data.id));
          break;
        case "/api/probe": {
          // The service checker probes the public call IDs returned by hub_accounts.
          const id = hub.resolveId(data.id);
          const { a, registration, key } = lookupTarget(hub, id, data.expectedRegistration);
          if (!checking.has(key))
            checking.set(
              key,
              probe(hub, a, "chat", hub.stopping.signal, registration).finally(() => checking.delete(key)),
            );
          const status = await checking.get(key);
          hub.assertRegistration(id, registration);
          auth.checked(id, status);
          const result = snapshot();
          hub.assertRegistration(id, registration);
          return reply(res, 200, result);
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
      if (e instanceof RegistrationChangedError) return reply(res, 409, { error: e.message });
      if (e instanceof ModelAliasConflict) return reply(res, 409, { error: e.message });
      if (route.startsWith("/api/private-key/")) {
        // Never echo parser errors, request fields, filesystem paths or provider output.
        if (e instanceof BusyError || e instanceof AuthError)
          return reply(res, 409, {
            error:
              "계정이 사용 중이거나 변경되었습니다. 실행 중인 세션을 종료하고 새로고침한 후 다시 시도하세요.",
          });
        return reply(res, 400, {
          error: "계정 정보와 API 키 형식, 저장 폴더 권한을 확인하세요.",
        });
      }
      if (e instanceof SettingsError) return reply(res, e.status, { error: e.message });
      if (route === "/api/local/models")
        return reply(res, 400, {
          error: "이 기기의 로컬 서버 주소와 /v1 경로를 확인하세요.",
        });
      if (
        (route === "/api/accounts" || route === "/api/update") &&
        e instanceof z.ZodError &&
        e.issues.some((issue) => ["baseUrl", "model", "modelAlias", "effort"].includes(issue.path[0]))
      )
        return reply(res, 400, {
          error: "이 기기의 로컬 서버 주소(/v1), 모델 ID, 모델 호출명과 추론 강도를 확인하세요.",
        });
      if (e instanceof BusyError)
        return reply(res, 409, {
          error: "계정 작업이 진행 중입니다. 완료 후 다시 시도하세요.",
        });
      if (e.message.startsWith("Account names changed"))
        return reply(res, 409, {
          error: "다른 창에서 이름을 변경했습니다. 새로고침한 뒤 다시 시도하세요.",
        });
      if (e.message.startsWith("Account name"))
        return reply(res, 400, {
          error:
            route === "/api/names"
              ? "다른 계정이 이미 사용 중이거나 이전에 사용한 호출 ID입니다."
              : "이미 등록된 호출 ID, 기본 CLI 또는 API 키 환경 변수입니다.",
        });
      const error =
        e instanceof AuthError
          ? e.message
          : e instanceof z.ZodError
            ? route === "/api/names" || route === "/api/accounts"
              ? "표시 이름과 호출 ID 형식을 확인하세요. Windows 예약어는 사용할 수 없습니다."
              : "입력 형식을 확인하세요."
            : /^(Unknown account|Duplicate account|Incompatible account)/.test(e.message)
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
