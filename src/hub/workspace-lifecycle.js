import path from "node:path";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { leaseAlive, ownerAlive } from "./locks.js";
import { privateDir } from "./store.js";

// Publish ownership with the directory itself. A separate marker could be
// lost on a partial Windows cleanup, or missing during a concurrent sweep.
const owned = /^agent-([1-9]\d{0,9})-([1-9]\d{12})-[a-zA-Z0-9]{6}$/;
const legacy = /^agent-[a-zA-Z0-9]{6}$/;
const pending = new Set();

export async function createAgentDirectory(parent) {
  if (!path.isAbsolute(parent) || path.basename(parent) !== "workspace-agents")
    throw Error("Invalid workspace agent parent");
  const root = privateDir(parent);
  return mkdtemp(path.join(root, `agent-${process.pid}-${Date.now()}-`));
}

async function safeParent(parent) {
  if (!path.isAbsolute(parent) || path.basename(parent) !== "workspace-agents") return false;
  const stat = await lstat(parent);
  return (
    stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    (process.platform === "win32" || stat.uid === process.getuid())
  );
}

async function discard(base) {
  try {
    const parent = path.dirname(base);
    if (!(await safeParent(parent))) return false;
    const stat = await lstat(base);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const expected = path.join(await realpath(parent), path.basename(base));
    if (path.relative(expected, await realpath(base))) return false;
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch (error) {
    return error.code === "ENOENT";
  }
}

// This process can retire its own directory immediately. If a CLI still
// holds a handle, the next sweep retries even while the Hub itself stays up.
export async function removeAgentDirectory(base) {
  const match = typeof base === "string" && owned.exec(path.basename(base));
  if (!match || Number(match[1]) !== process.pid) return false;
  const done = await discard(base);
  if (done) pending.delete(base);
  else pending.add(base);
  return done;
}

export async function pruneAgentDirectories(parent, pruneLegacy) {
  let entries;
  try {
    if (!(await safeParent(parent))) return 0;
    parent = await realpath(parent);
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const base = path.join(parent, entry.name);
    if (legacy.test(entry.name)) {
      // Older versions did not identify their owner. Preserve their
      // existing retention schedule and never assume that they have died.
      await pruneLegacy(base);
      continue;
    }
    const match = owned.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    const created = Number(match[2]);
    // A tmux pane can outlive the server and sleep for weeks. Its age is
    // never proof of exit. leaseAlive also checks for a reused process ID.
    if (pid > 2147483647) continue;
    if (!pending.has(base)) {
      // Avoid launching a process inspector for every short-lived turn at startup.
      if (Date.now() - created < 120000 ? ownerAlive(pid) : leaseAlive({ pid, expires: created })) continue;
    }
    if (await discard(base)) {
      pending.delete(base);
      removed++;
    }
  }
  return removed;
}
