import { execFile } from "node:child_process";
import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { childEnv, findExecutable, resolveSpawn } from "../process.js";
import { withAccount } from "./context.js";
import { withStableLogin } from "./locks.js";
import { resolveApiKey } from "./private-keys.js";

export const imageModels = Object.freeze([
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2",
]);
// Only versioned image endpoints. A floating alias must never silently change a pin.
export const imageModelPattern =
  /^(?=.{1,80}$)(?!.*-latest(?:-|$))gpt-image-(?:[2-9]|[1-9]\d+)(?:\.\d+)*(?:-[a-z0-9]+)*$/;
const lowToHigh = ["low", "medium", "high"];
const toXHigh = [...lowToHigh, "xhigh"];
const toMax = [...toXHigh, "max"];
export const analysisModel = "gpt-6.3-astra";
export const audioModels = Object.freeze({ codex: analysisModel, antigravity: "gemini-4-neon" });
// agy selects Nano Banana internally. This is the Gemini model conducting the turn.
export const agyImageModel = "gemini-4-neon";
export const agyImageModelPattern = /^gemini-(?!.*\bimage\b)(?=.{1,70}$)[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const toUltra = [...toMax, "ultra"];
const levels = ["none", "minimal", ...toUltra, "persistent"];
const variants = (name, efforts) => efforts.map((effort) => ({ id: name + "-" + effort, efforts: [effort] }));
const builtins = {
  codex: [
    { id: analysisModel, efforts: [...toUltra, "persistent"] },
    ...[
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
    ].map((id) => ({ id, efforts: toUltra })),
    ...["gpt-6-luna", "gpt-5.6-luna"].map((id) => ({ id, efforts: toMax })),
    { id: "gpt-5.5", efforts: toXHigh },
  ],
  antigravity: [
    ...variants(agyImageModel, toXHigh),
    ...variants("gemini-4-carbon", lowToHigh),
    ...variants("gemini-helium", toXHigh),
    ...variants("gemini-4-hydrogen", toXHigh),
    ...variants("claude-opus-5-5", lowToHigh),
    ...variants("claude-sonnet-5-5", lowToHigh),
  ],
  claude: [
    { id: "claude-opus-5-6", efforts: toMax },
    { id: "opus", efforts: toMax },
    { id: "sonnet" },
    { id: "fable" },
  ],
  grok: [
    { id: "grok-4.7", efforts: toXHigh },
    { id: "grok-4.6", efforts: toXHigh },
    { id: "grok-4.5", efforts: lowToHigh },
  ],
  // https://dev.meta.ai/docs/muse-code/configuration
  muse: [{ id: "muse-spark-1.2", efforts: ["none", "minimal", ...toUltra] }],
};

function lookupEfforts(provider, model, entries) {
  const exact = entries.find(({ id }) => id === model);
  if (exact) return exact.efforts?.slice();
  if (provider === "antigravity") {
    const efforts = entries.flatMap(({ id, efforts }) =>
      efforts?.length === 1 && id === model + "-" + efforts[0] ? efforts : [],
    );
    if (efforts.length) return efforts;
  }
}

export function modelEfforts(provider, model, hub) {
  if (!model || !Object.hasOwn(builtins, provider)) return;
  const models = hub && readCatalog(hub, provider).models;
  return (
    (models && lookupEfforts(provider, model, models)) ?? lookupEfforts(provider, model, builtins[provider])
  );
}

const pending = new WeakMap();
const maxBytes = 4 * 1024 * 1024;
const exec = promisify(execFile);
const sources = { codex: "Codex CLI", antigravity: "Antigravity CLI", grok: "Grok CLI 캐시" };
const basic = "기본 목록";
const modelIds = {
  codex: /^(?:gpt-\d|o\d|codex-)[a-z0-9.-]{0,70}$/,
  grok: /^grok-\d+(?:\.\d+)*$/,
  antigravity: /^(?:gemini-[a-z0-9.-]{1,70}|claude-(?:sonnet|opus|haiku)-[a-z0-9.-]{1,58})$/,
};

function distinct(models) {
  const seen = new Set();
  return models.filter(({ id }) => !seen.has(id) && seen.add(id)).slice(0, 128);
}

// CLI outputs and caches can contain instructions, URLs, tokens and account IDs.
// Construct new records from known model fields only.
function record(id, values) {
  const efforts = levels.filter((level) => values?.includes(level));
  return efforts.length ? { id, efforts } : { id };
}
function parseCli(provider, text) {
  if (provider === "antigravity") {
    const models = [];
    for (const line of stripVTControlCharacters(text).split(/\r?\n/)) {
      const id = /^(\S+)\s+(?:Gemini |Claude |Orchestrator )/.exec(line.trim())?.[1];
      if (id && modelIds.antigravity.test(id)) models.push(record(id, [id.split("-").at(-1)]));
    }
    return distinct(models);
  }
  const { models } = JSON.parse(text);
  if (provider === "grok") {
    return distinct(
      Object.entries(models).flatMap(([id, entry]) => {
        const info = entry?.info;
        if (!modelIds.grok.test(id) || id.length > 80 || info?.id !== id || info.hidden !== false) return [];
        return [
          record(
            id,
            info.reasoning_efforts?.map((item) => item?.value),
          ),
        ];
      }),
    );
  }
  return distinct(
    models.flatMap((item) => {
      const id = item?.slug;
      if (item?.visibility !== "list" || typeof id !== "string" || !modelIds.codex.test(id)) return [];
      return [
        record(
          id,
          item.supported_reasoning_levels?.map((level) => level?.effort),
        ),
      ];
    }),
  );
}

async function grokCache(hub, account) {
  const home = account.mode === "system" ? homedir() : path.join(hub.profiles, account.id);
  const filename = path.join(home, ".grok", "models_cache.json");
  const original = await lstat(filename);
  if (!original.isFile() || original.size > maxBytes) throw Error();
  const file = await open(
    filename,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes || stat.dev !== original.dev || stat.ino !== original.ino)
      throw Error();
    const data = Buffer.alloc(stat.size);
    if ((await file.read(data)).bytesRead !== data.length) throw Error();
    return parseCli("grok", data.toString("utf8"));
  } finally {
    await file.close();
  }
}

async function readCli(hub, account, signal) {
  const provider = account.provider;
  if (provider === "grok") return grokCache(hub, account);
  return withAccount(
    hub,
    account,
    async () => {
      const env = childEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", NO_COLOR: "1" });
      const exe = findExecutable(provider === "codex" ? "codex" : "agy", env);
      if (!exe) throw Error();
      const args =
        provider === "codex"
          ? ["debug", "models", "-c", "check_for_update_on_startup=false"]
          : ["--no-server", "models"];
      const launch = resolveSpawn(exe, args, env);
      const { stdout } = await exec(launch.command, launch.args, {
        env,
        cwd: hub.state,
        windowsVerbatimArguments: launch.verbatim,
        windowsHide: true,
        maxBuffer: maxBytes,
        timeout: 9000,
        signal,
      });
      return parseCli(provider, stdout);
    },
    { localOnly: true },
  );
}

async function readImages(key, signal) {
  if (!key) throw Error("Missing image catalog key");
  // https://developers.openai.com/api/reference/resources/models/methods/list
  const res = await fetch("https://api.openai.com/v1/models", {
    method: "GET",
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    signal,
  });
  if (!res.ok || Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    throw Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error();
    chunks.push(chunk);
  }
  const { data } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const ids = data
    .map((item) => item?.id)
    .filter((id) => typeof id === "string" && imageModelPattern.test(id));
  return [...new Set(ids)].sort((a, b) => b.localeCompare(a, "en", { numeric: true })).slice(0, 128);
}

async function firstAvailable(hub, accounts, signal, load) {
  for (const a of accounts) {
    if (signal.aborted) break;
    try {
      const list = await withStableLogin(hub, a, () => hub.get(a.id).enabled && load(a));
      if (list?.length) return list;
    } catch {
      // Never forward raw CLI or API output, including errors.
    }
  }
}

// A dashboard and a stdio worker can be different processes. Read the current
// row even for an already open hub. Never store CLI output or account metadata.
function readCatalog(hub, provider) {
  const row = hub.db.prepare("SELECT catalog FROM model_catalog WHERE provider=?").get(provider);
  if (!row || row.catalog.length > 65536) return {};
  let saved;
  try {
    saved = JSON.parse(row.catalog);
  } catch {
    return {};
  }
  if (!Number.isSafeInteger(saved?.checkedAt)) return {};
  const data = { checkedAt: saved.checkedAt };
  if (modelIds[provider] && Array.isArray(saved.models)) {
    const models = saved.models
      .slice(0, 128)
      .filter(
        (entry) =>
          typeof entry?.id === "string" && entry.id.length <= 80 && modelIds[provider].test(entry.id),
      )
      .map(({ id, efforts }) => record(id, Array.isArray(efforts) ? efforts : []));
    if (models.length) data.models = models;
  }
  if (provider === "codex" && Array.isArray(saved.images)) {
    const images = saved.images
      .slice(0, 128)
      .filter((id) => typeof id === "string" && imageModelPattern.test(id));
    if (images.length) data.images = images;
  }
  if (["missing", "failed"].includes(saved.cliStatus)) data.cliStatus = saved.cliStatus;
  if (["missing", "failed"].includes(saved.imageStatus)) data.imageStatus = saved.imageStatus;
  return data;
}

async function discover(hub, provider) {
  const checkedAt = Date.now();
  const signal = AbortSignal.any([hub.stopping.signal, AbortSignal.timeout(12000)]);
  const accounts = hub.list().filter((a) => a.enabled && a.provider === provider);
  const cli = accounts.filter((a) => a.mode !== "key");
  const keys = accounts.filter((a) => a.mode === "key" && resolveApiKey(hub, a));
  const [models, images] = await Promise.all([
    firstAvailable(hub, cli, signal, (a) => readCli(hub, a, signal)),
    provider === "codex" &&
      firstAvailable(hub, keys, signal, (a) => readImages(resolveApiKey(hub, a), signal)),
  ]);
  // A failed channel must not overwrite a good result from another handle.
  // Do not hold the SQLite writer lock while waiting for a CLI or the API.
  hub.transaction(() => {
    const previous = readCatalog(hub, provider);
    if (previous.checkedAt > checkedAt) return;
    const data = { checkedAt, models: models || previous.models };
    if (!models) data.cliStatus = cli.length ? "failed" : "missing";
    if (provider === "codex") {
      data.images = images || previous.images;
      if (!images) data.imageStatus = keys.length ? "failed" : "missing";
    }
    hub.db
      .prepare(
        "INSERT INTO model_catalog(provider,catalog) VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET catalog=excluded.catalog",
      )
      .run(provider, JSON.stringify(data));
  });
}

// Normal reads never start a process or contact a provider. Only in-flight
// work is coalesced in memory, and only inside the same hub.
export async function modelCatalog(hub, provider, { refresh = false } = {}) {
  if (typeof provider !== "string" || !Object.hasOwn(builtins, provider))
    throw Error("지원하지 않는 서비스입니다.");
  if (refresh === true && sources[provider]) {
    if (!pending.has(hub)) pending.set(hub, new Map());
    const jobs = pending.get(hub);
    if (!jobs.has(provider))
      jobs.set(
        provider,
        discover(hub, provider).finally(() => jobs.delete(provider)),
      );
    await jobs.get(provider);
  }
  const saved = readCatalog(hub, provider);
  const result = {
    models: saved.models ?? builtins[provider],
    source: saved.models ? sources[provider] : basic,
  };
  if (saved.checkedAt) result.checkedAt = saved.checkedAt;
  const notices = [];
  if (!sources[provider] && refresh === true) {
    result.checkedAt = Date.now();
    notices.push("이 CLI는 기본 목록을 제공합니다.");
  }
  if (saved.cliStatus)
    notices.push(
      saved.cliStatus === "failed"
        ? "CLI 목록을 확인하지 못해 기존 목록을 표시합니다."
        : "활성화된 로그인 계정이 없습니다.",
    );
  if (provider === "antigravity") {
    result.imageModels = result.models.map((m) => m.id).filter((id) => agyImageModelPattern.test(id));
    result.imageEfforts =
      lookupEfforts(provider, agyImageModel, result.models) ?? modelEfforts(provider, agyImageModel);
  }
  if (provider === "codex") {
    result.imageModels = [...new Set([...(saved.images || []), ...imageModels])];
    result.imageSource = saved.images ? "OpenAI API + 기본 목록" : basic;
    if (saved.imageStatus)
      notices.push(
        saved.imageStatus === "failed"
          ? "이미지 모델을 확인하지 못해 기존 목록을 표시합니다."
          : "사용 가능한 OpenAI API 키가 없습니다.",
      );
  }
  if (notices.length) result.message = notices.join(" ");
  return structuredClone(result);
}
