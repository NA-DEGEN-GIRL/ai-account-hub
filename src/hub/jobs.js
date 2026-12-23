import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { current } from "./context.js";
import { NotSubmitted } from "./accounts.js";

export const requestKey = z.string().trim().min(1).max(200);
export const jobQuery = { nonce: z.string().uuid().optional(), idempotencyKey: requestKey.optional() };
export function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}
export const fingerprint = (data) => digest(JSON.stringify(data));
const claimKey = (kind, key) => digest(kind + "\0" + requestKey.parse(key));

export function createJournal(db) {
  db.exec("CREATE TABLE IF NOT EXISTS recovery(nonce TEXT PRIMARY KEY, details TEXT NOT NULL) STRICT");
  db.exec(
    "CREATE TABLE IF NOT EXISTS job (nonce TEXT PRIMARY KEY, kind TEXT NOT NULL, claim TEXT UNIQUE, fingerprint TEXT NOT NULL, accountId TEXT NOT NULL REFERENCES account(id), state TEXT NOT NULL, owner INTEGER NOT NULL, started INTEGER NOT NULL, deadline INTEGER NOT NULL, finished INTEGER, result TEXT) STRICT",
  );
}
function describe(row) {
  const result = row.result ? JSON.parse(row.result) : {};
  let status = row.state;
  if (status === "running") {
    if (Date.now() > row.deadline) status = "unknown";
    else
      try {
        process.kill(row.owner, 0);
      } catch (e) {
        if (e.code === "ESRCH") status = "unknown";
      }
  }
  return {
    ...result,
    nonce: row.nonce,
    kind: row.kind,
    accountId: row.accountId,
    status,
    ok: ["running", "completed"].includes(status),
    retryable: status === "rejected",
    startedAt: new Date(row.started).toISOString(),
    finishedAt: row.finished ? new Date(row.finished).toISOString() : null,
  };
}
export function lookupJob(hub, kind, query) {
  const { nonce, idempotencyKey } = query;
  if (!!nonce === !!idempotencyKey) throw Error("Supply exactly one nonce or idempotencyKey");
  const row = nonce
    ? hub.db.prepare("SELECT * FROM job WHERE kind=? AND nonce=?").get(kind, nonce)
    : hub.db.prepare("SELECT * FROM job WHERE claim=?").get(claimKey(kind, idempotencyKey));
  if (!row) throw Error("No " + kind + " job found");
  return describe(row);
}
export function replayJob(hub, kind, key, hash, options = {}) {
  if (!key) return null;
  const row = hub.db.prepare("SELECT * FROM job WHERE claim=?").get(claimKey(kind, key));
  if (!row) return null;
  if (row.fingerprint !== hash) throw Error("This idempotency key belongs to different inputs");
  if (row.state === "rejected") return null;
  if (kind === "analysis" && options.retryFailed && ["failed", "unknown"].includes(describe(row).status))
    return null;
  if (options.account && options.account !== row.accountId)
    throw Error("Existing job belongs to a different account");
  return { ...describe(row), reused: true };
}

// An insert under BEGIN IMMEDIATE commits before the first possible network
// side effect. Only an explicit NotSubmitted can release a reservation.
export async function performJob(kind, key, hash, timeoutMs, execute, options = {}) {
  const { hub, account } = current();
  const db = hub.db;
  const nonce = randomUUID();
  const previous = hub.transaction(() => {
    const replay = replayJob(hub, kind, key, hash, options);
    if (replay) return replay;
    const claim = key ? claimKey(kind, key) : null;
    if (claim) {
      // replayJob was checked while holding this same write transaction.
      // A dead analysis owner cannot finish and block an explicit retry.
      if (kind === "analysis" && options.retryFailed) {
        db.prepare("UPDATE job SET state='unknown',finished=? WHERE claim=? AND state='running'").run(
          Date.now(),
          claim,
        );
      }
      db.prepare(
        "UPDATE job SET claim=NULL WHERE claim=? AND (state='rejected' OR (kind='analysis' AND state IN ('failed','unknown')))",
      ).run(claim);
    }
    db.prepare(
      "INSERT INTO job(nonce,kind,claim,fingerprint,accountId,state,owner,started,deadline) VALUES(?,?,?,?,?,'running',?,?,?)",
    ).run(nonce, kind, claim, hash, account.id, process.pid, Date.now(), Date.now() + timeoutMs + 120000);
    return null;
  });
  if (previous) return previous;
  const finish = (state, result) => {
    db.prepare("UPDATE job SET state=?,finished=?,result=? WHERE nonce=? AND state='running'").run(
      state,
      Date.now(),
      JSON.stringify(result),
      nonce,
    );
    return lookupJob(hub, kind, { nonce });
  };
  let result;
  try {
    result = await execute(nonce);
  } catch (e) {
    const cleanup =
      (e instanceof MediaError || e instanceof NotSubmitted) && e.cleanupWarning
        ? { warning: e.cleanupWarning }
        : {};
    if (e instanceof NotSubmitted) {
      finish("rejected", {
        error: "Provider did not accept the request",
        ...(e.safeCode ? { code: e.safeCode } : {}),
        ...cleanup,
      });
      throw e;
    }
    const failed = (kind === "analysis" && !e?.submissionUncertain) || e instanceof ProviderRefusal;
    return finish(failed ? "failed" : "unknown", {
      error: e instanceof MediaError ? e.message : "Execution interrupted. Inspect the job before retrying.",
      ...cleanup,
    });
  }
  try {
    return finish("completed", result);
  } catch {
    return {
      ...result,
      ok: true,
      nonce,
      kind,
      accountId: account.id,
      status: "completed",
      warning: "Result available but job journal could not be updated. Keep the result.",
    };
  }
}
export class MediaError extends Error {}
export class ProviderRefusal extends MediaError {}
