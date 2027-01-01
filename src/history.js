import { current } from "./hub/context.js";
import { requestOwners } from "./hub/call-id-view.js";
import { localTokenUsage } from "./hub/local-config.js";
import { pruneAgentDirectories } from "./hub/workspace-lifecycle.js";
import fs from "node:fs/promises";
import path from "node:path";

import {
  LlmRouterError, defaultStateDir, ensurePrivateDir, pathExists, readJson, safeFilePart, validateNonce, writeJson
} from "./runtime.js";
import { summarizeCalls } from "./hub/workspace-receipts.js";
import { PROVIDERS, normalizeHeadlessProvider, requestDirFor } from "./providers.js";

// Only operational fields belong in the index. In particular, no raw CLI
// output, prompt, answer, idempotency key or command arguments.
const fields = [
  "accountId",
  "nonce", "mode", "provider", "sessionName", "sessionId", "startedAt", "finishedAt", "status",
  "deniedTools", "permissionDenials", "toolCalls", "failedTools", "sessionLost", "cleanupPending", "lastBlocker", "model", "requestedModel", "runningModel", "confirmedModel", "effort", "requestedEffort", "appliedEffort", "permissions", "inputMode", "outputMode",
  "promptBytes", "inputEndConfirmed", "inputPath", "promptPath", "cwd", "answerPath", "responsePath",
  "rawResponsePath", "fallbackPath", "videoPath", "elapsedMs", "exitCode", "exitStatus", "started", "timedOut", "cancelled", "recovered"
];

export function summary(value) {
  const record = Object.fromEntries(fields.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
  // llm_chat handles authorize continuation. Never expose them through history.
  if (value.mode === "chat") delete record.sessionId;
  if (Array.isArray(value.toolCalls)) record.toolSummary = summarizeCalls(value.toolCalls);
  if (value.provider === "local") {
    if (value.videoInput?.mode === "sampled_frames")
      record.videoInput = value.videoInput;
    if (typeof value.hubMedia === "boolean") record.hubMedia = value.hubMedia;
    if (Number.isSafeInteger(value.modelRounds)) record.modelRounds = value.modelRounds;
    if (Number.isSafeInteger(value.invalidBatches)) record.invalidBatches = value.invalidBatches;
    if (Number.isSafeInteger(value.unparsedToolCalls)) record.unparsedToolCalls = value.unparsedToolCalls;
    if (Array.isArray(value.skippedTools)) record.skippedTools = value.skippedTools;
    if (Array.isArray(value.incompleteReads)) record.incompleteReads = value.incompleteReads;
    if (Number.isSafeInteger(value.imageCount) && value.imageCount >= 0) record.imageCount = value.imageCount;
    if (value.usage) record.usage = localTokenUsage(value.usage);
    if (["length", "stop", "tool_calls"].includes(value.finishReason))
      record.finishReason = value.finishReason;
    if (value.finishReason === "length" &&
        (value.maxTokens === null || (Number.isSafeInteger(value.maxTokens) && value.maxTokens > 0)))
      record.maxTokens = value.maxTokens;
  }
  return record;
}

export function outcome(value) {
  if (value.status) return value.status;
  if (value.answerMissing) return "answer_missing";
  if (value.sessionEnded) return "session_ended";
  if (value.cancelled) return "cancelled";
  if (value.timedOut) return "timed_out";
  if (value.stalled) return "stalled";
  if (value.blocked || value.blocker) return "blocked";
  if (value.success === false || value.error) return "failed";
  if (value.completed === false || (value.sent && !value.completed)) return "running";
  return "completed";
}

export function publicResult(value) {
  const status = outcome(value);
  const ok = value.ok ?? ["completed", "running", "partial"].includes(status);
  return { ...value, ok, status, retryable: value.retryable ?? false };
}

function recordPath(dir, nonce) {
  validateNonce(nonce);
  return path.join(dir, safeFilePart(nonce) + ".meta.json");
}

export async function reserveRequest(dir, fields) {
  const { provider, nonce } = fields;
  const filename = recordPath(dir, nonce);
  const base = safeFilePart(nonce);
  const responseDir = path.resolve(dir, "../..", "responses", provider);
  await ensurePrivateDir(dir);
  const { hub, account } = current() ?? {};
  const accountRegistration = account && hub.registration(account.id);
  if (account && !accountRegistration) throw new LlmRouterError("The request account is no longer registered");
  const record = {
    ...summary(fields), accountId: account?.id, accountRegistration,
    status: "running", startedAt: new Date().toISOString(), pid: process.pid
  };
  try {
    // Include artifacts written before the router had a request index.
    for (const [folder, suffixes] of [
      [dir, [".prompt.md", ".headless.prompt.md", ".answer.md", ".x-search.prompt.md"]],
      [responseDir, [".response.md", ".raw.md", ".fallback.md", ".last-message.md"]]
    ]) {
      for (const suffix of suffixes) {
        if (await pathExists(path.join(folder, base + suffix))) throw Object.assign(new Error(), { code: "EEXIST" });
      }
    }
    await writeJson(filename, record, { exclusive: true });
    return record;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new LlmRouterError("This nonce was already used. Choose another nonce or query llm_requests.", {
      code: "NONCE_IN_USE", nonce, provider
    });
  }
}

// The immutable response is stronger evidence than a racing waiter that
// reported a lost session. It may already be published before the final
// metadata update, or survive a crash between those two writes.
async function published(dir, item) {
  if (item?.mode !== "tmux" || item.status === "completed" || item.permissions === "workspace") return item;
  if (!Object.hasOwn(PROVIDERS, item.provider)) return item;
  validateNonce(item.nonce);
  const responsePath = path.resolve(dir, "../..", "responses", item.provider, safeFilePart(item.nonce) + ".response.md");
  const stat = await fs.lstat(responsePath).catch(() => null);
  if (!stat?.isFile() || !stat.size) return item;
  return { ...item, responsePath, status: "completed", finishedAt: stat.mtime.toISOString() };
}

export async function getRequest(dir, nonce) {
  return published(dir, await readJson(recordPath(dir, nonce)));
}

export async function finishRequest(dir, record, result) {
  const status = outcome(result);
  if (record.mode === "tmux" && (status !== "completed" || record.permissions === "workspace")) {
    const current = await getRequest(dir, record.nonce);
    // A stale waiter can see the pane close after another waiter saved the
    // authoritative workspace record. Keep its answer and tool receipts.
    if (current?.status === "completed" ||
        (current?.permissions === "workspace" &&
          ["partial", "blocked", "failed", "cancelled", "timed_out"].includes(current.status)) ||
        (status === "awaiting_approval" && !["running", "awaiting_approval"].includes(current?.status))) return;
  }
  const value = {
    ...summary(record), ...summary(result), accountId: record.accountId, accountRegistration: record.accountRegistration,
    mode: record.mode, status, ...(status === "awaiting_approval" ? {} : { finishedAt: new Date().toISOString() })
  };
  if (record.mode === "chat") delete value.sessionId;
  await writeJson(recordPath(dir, record.nonce), value);
}

export async function trackRequest(dir, metadata, callback) {
  const record = await reserveRequest(dir, metadata);
  try {
    const result = await callback();
    await finishRequest(dir, record, result);
    return result;
  } catch (error) {
    await finishRequest(dir, record, { error: true, ...error.details }).catch(() => {});
    throw error;
  }
}

export function liveStatus(record) {
  if (record.status !== "running" || record.mode === "tmux") return record.status;
  if (record.deadline && Date.now() > record.deadline) return "unknown";
  if (Number.isInteger(record.pid) && record.pid > 0) {
    try { process.kill(record.pid, 0); } catch (error) {
      if (error.code === "ESRCH") return "unknown";
    }
  }
  return "running";
}

export async function listRequests(options = {}) {
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const provider = options.provider ? normalizeHeadlessProvider(options.provider) : null;
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const requests = [];
  const providers = provider ? [provider] : Object.keys(PROVIDERS);
  if (!provider && current()?.hub) providers.push("local");
  const dirs = providers.map((id) => [requestDirFor(id, stateDir), ".meta.json"]);
  dirs.push([path.join(stateDir, "video-jobs"), ".json"]);
  for (const [dir, suffix] of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const item = await readJson(path.join(dir, entry.name)).then((data) => published(dir, data)).catch(() => null);
      if (!item?.nonce || !item.startedAt || item.mode === "muse-agent") continue;
      const status = liveStatus(item);
      if ((provider && provider !== item.provider) || (options.mode && item.mode !== options.mode) ||
          (options.sessionName && item.sessionName !== options.sessionName) ||
          (options.nonce && item.nonce !== options.nonce) || (options.status && status !== options.status)) continue;
      requests.push({ ...summary(item), status, accountRegistration: item.accountRegistration });
    }
  }
  requests.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const hub = current()?.hub;
  const ownerOf = hub && requestOwners(hub);
  const page = requests.slice(0, limit).map((row) => {
    if (ownerOf && row.accountId) row.accountId = ownerOf(row)?.callId ?? null;
    delete row.accountRegistration;
    return row;
  });
  return { requests: page, total: requests.length };
}

/**
 * Deletes runtime files older than the retention period (inputs, prompts,
 * answers, responses, downloaded media) so the state directory does not grow
 * without end. Workdirs are left alone: CLIs keep their own state there.
 */
export async function pruneState(stateDir = defaultStateDir(), days = retentionDays()) {
  if (!days) {
    return { removed: 0 };
  }
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  const root = path.resolve(stateDir);
  const mediaDir = path.join(root, "media");
  const jobsDir = path.join(root, "video-jobs");
  // A short retention setting must not drop a reservation during a paid
  // generation. Check the current journal before pruning old artifacts.
  const active = async (nonce) => {
    if (!/^[A-Za-z0-9_-]{6,96}$/.test(nonce)) return false;
    const job = await readJson(path.join(jobsDir, nonce + ".json")).catch(() => null);
    return job?.mode === "video" && liveStatus(job) === "running";
  };
  const walk = async (dir, removeEmpty) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir === mediaDir && await active(entry.name)) continue;
        const before = removed;
        await walk(entryPath, removeEmpty);
        // A video render can be using an empty workspace as its cwd. Only
        // remove empty media directories after their own retention window or
        // after pruning old files within them.
        if (removeEmpty && (removed > before || (await fs.stat(entryPath).catch(() => null))?.mtimeMs < cutoff)) {
          await fs.rmdir(entryPath).catch(() => {});
        }
      } else if (entry.isFile()) {
        const stats = await fs.stat(entryPath).catch(() => null);
        if (stats && stats.mtimeMs < cutoff) {
          if (dir === jobsDir) {
            if (entry.name.endsWith(".key")) continue; // Preserve paid replay tombstones even after media expires.
            const jobId = entry.name.split(".")[0];
            if (jobId && await active(jobId)) continue;
          }
          if (await fs.rm(entryPath, { force: true }).then(() => true, () => false)) removed += 1;
        }
      }
    }
  };
  for (const sub of ["inputs", "requests", "responses", "media", "video-jobs"]) {
    await walk(path.join(root, sub), sub === "media");
  }
  const pruned = await pruneAgentDirectories(path.join(root, "workspace-agents"), async (base) => {
    const before = removed;
    await walk(base, true);
    if (removed > before || (await fs.lstat(base).catch(() => null))?.mtimeMs < cutoff)
      await fs.rmdir(base).catch(() => {});
  });
  removed += pruned;
  return { removed };
}

function retentionDays() {
  const value = process.env.LLM_ROUTER_MCP_RETENTION_DAYS;
  if (value === undefined || value === "") {
    return 14;
  }
  const days = Number(value);
  return Number.isFinite(days) && days > 0 ? days : 0;
}
