import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const IS_WINDOWS = process.platform === "win32";
const DEFAULT_TIMEOUT_MS = 600000;
const MAX_TIMEOUT_MS = 2147483647;

export class LlmRouterError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "LlmRouterError";
    this.details = details;
  }
}

export function defaultStateDir() {
  return (
    process.env.LLM_ROUTER_MCP_STATE_DIR ||
    path.join(os.homedir(), ".local", "state", "llm-router-mcp")
  );
}

export function makeNonce() {
  return crypto.randomUUID();
}

export function validateNonce(nonce) {
  // No "." or ":": a marker must end where its nonce ends, and the nonce names
  // files on case-folding, colon-hostile file systems.
  if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{6,96}$/.test(nonce)) {
    throw new LlmRouterError(
      "nonce must be 6-96 chars and contain only letters, numbers, underscore, or dash",
      { nonce }
    );
  }
}

export function normalizeTimeout(timeoutMs, fallback = DEFAULT_TIMEOUT_MS) {
  if (timeoutMs === undefined || timeoutMs === null) {
    return fallback;
  }
  const parsed = Number(timeoutMs);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new LlmRouterError("timeoutMs must be a positive number", { timeoutMs });
  }
  return Math.min(Math.trunc(parsed), MAX_TIMEOUT_MS);
}

// Runtime state holds prompts and answers; keep it to the owner on POSIX.
export async function ensurePrivateDir(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) {
    // An older version created it with the default mode.
    await fs.chmod(dir, 0o700).catch(() => {});
  }
}

export async function writePrivateFile(filePath, content) {
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
}

export function safeFilePart(value) {
  // NTFS and APFS ignore case, so a nonce with capitals gets a hash suffix to
  // keep "Review-1" and "review-1" apart.
  if (/[A-Z]/.test(value)) {
    const hash = crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);
    return `${value.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}-${hash}`;
  }
  // ":" would name an NTFS alternate data stream on Windows.
  return value.replace(/[^A-Za-z0-9_.-]/g, "-");
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new LlmRouterError("request was cancelled", { cancelled: true });
  }
}

export async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Publish only complete records. Exclusive creation lets independent processes
// claim the same nonce without observing an empty or partially written file.
export async function writeJson(filename, data, options) {
  return atomicWrite(filename, JSON.stringify(data) + "\n", options);
}

export async function atomicWrite(filename, content, { exclusive = false } = {}) {
  const tmp = filename + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, content, { flag: "wx", mode: 0o600 });
    if (exclusive) await fs.link(tmp, filename);
    else {
      // On Windows a reader may transiently deny replacement of the old
      // journal. Retry the same rename only. Never remove the previous file,
      // repeat the operation that produced the data, or retry an exclusive link.
      const backoff = [5, 10, 20, 40, 80, 160, 250, 350];
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(tmp, filename);
          break;
        } catch (error) {
          if (!IS_WINDOWS || attempt >= backoff.length ||
              !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
          await delay(backoff[attempt]);
        }
      }
    }
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

export async function readJson(filename, maxBytes = 65536) {
  try {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.size > maxBytes) throw new LlmRouterError("Invalid router record");
    return JSON.parse(await fs.readFile(filename, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
