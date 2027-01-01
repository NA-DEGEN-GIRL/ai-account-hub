import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { current, noteJob } from "./context.js";
import { NotSubmitted } from "./accounts.js";

export const requestKey = z.string().trim().min(1).max(200);
export const jobQuery = {
  nonce: z.string().uuid().optional(),
  idempotencyKey: requestKey.optional(),
};
export function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}
export const fingerprint = (data) => digest(JSON.stringify(data));
const claimKey = (kind, key) => digest(kind + "\0" + requestKey.parse(key));

export function createJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sound_voice(
    ref TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    identity TEXT NOT NULL, providerId TEXT NOT NULL, name TEXT, source TEXT NOT NULL
  ) STRICT`);
  db.exec("CREATE TABLE IF NOT EXISTS recovery(nonce TEXT PRIMARY KEY, details TEXT NOT NULL) STRICT");
  db.exec(
    "CREATE TABLE IF NOT EXISTS job (nonce TEXT PRIMARY KEY, kind TEXT NOT NULL, claim TEXT UNIQUE, fingerprint TEXT NOT NULL, accountId TEXT NOT NULL REFERENCES account(id), state TEXT NOT NULL, owner INTEGER NOT NULL, started INTEGER NOT NULL, deadline INTEGER NOT NULL, finished INTEGER, result TEXT) STRICT",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS job_alias(claim TEXT PRIMARY KEY, nonce TEXT NOT NULL REFERENCES job(nonce)) STRICT",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS sound_incomplete_v2 ON job(fingerprint) WHERE kind='sound' AND state IN ('running','pending','unknown','unconfirmed','requires_native_sound')",
  );
}
function byClaim(hub, kind, key) {
  const claim = claimKey(kind, key);
  return hub.db
    .prepare("SELECT * FROM job WHERE claim=? OR nonce=(SELECT nonce FROM job_alias WHERE claim=?)")
    .get(claim, claim);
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
    ok: ["running", "pending", "completed", "requires_native_sound"].includes(status),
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
    : byClaim(hub, kind, idempotencyKey);
  if (!row) throw Error("No " + kind + " job found");
  return describe(row);
}
export function hasJobKey(hub, kind, key) {
  return !!key && !!byClaim(hub, kind, key);
}
export function replayJob(hub, kind, key, hash, options = {}) {
  if (!key) return null;
  const row = byClaim(hub, kind, key);
  if (!row) return null;
  if (row.fingerprint !== hash) throw Error("This idempotency key belongs to different inputs");
  if (row.state === "rejected") return null;
  if (kind === "analysis" && options.retryFailed && ["failed", "unknown"].includes(describe(row).status))
    return null;
  if (options.account && options.account !== row.accountId)
    throw Error("Existing job belongs to a different account");
  return { ...describe(row), reused: true };
}

// Run before an account is queued and again at reservation time. An earlier
// render might finish while a caller waits for the same login.
export function bindSoundJob(hub, key, hash, options = {}) {
  const kind = "sound",
    db = hub.db;
  const replay = replayJob(hub, kind, key, hash, options);
  if (replay) return replay;
  const claim = claimKey(kind, key);
  db.prepare(
    "DELETE FROM job_alias WHERE claim=? AND nonce IN (SELECT nonce FROM job WHERE state='rejected')",
  ).run(claim);
  db.prepare("UPDATE job SET claim=NULL WHERE claim=? AND state='rejected'").run(claim);
  // A model may pick a different key on reconnect. Bind that key to the
  // unresolved original under this same SQLite write lock.

  const prior = db
    .prepare(
      "SELECT * FROM job WHERE kind='sound' AND fingerprint=? AND state IN ('running','pending','unknown','unconfirmed','requires_native_sound') LIMIT 1",
    )
    .get(hash);
  if (prior) {
    if (options.account && prior.accountId !== options.account)
      throw Error("An identical Sound request is unresolved on another login. Check the original job.");
    db.prepare("INSERT INTO job_alias(claim,nonce) VALUES(?,?)").run(claim, prior.nonce);
    return { ...describe(prior), reused: true };
  }

  return null;
}

// An insert under BEGIN IMMEDIATE commits before the first possible network
// side effect. Only an explicit NotSubmitted can release a reservation.
export async function performJob(kind, key, hash, timeoutMs, execute, options = {}) {
  const { hub, account } = current();
  const db = hub.db;
  const nonce = randomUUID();
  const previous = hub.transaction(() => {
    const replay =
      kind === "sound" ? bindSoundJob(hub, key, hash, options) : replayJob(hub, kind, key, hash, options);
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
    const waiting = kind === "sound" && ["pending", "requires_native_sound"].includes(state);
    db.prepare("UPDATE job SET state=?,finished=?,result=? WHERE nonce=? AND state='running'").run(
      state,
      waiting ? null : Date.now(),
      JSON.stringify(result),
      nonce,
    );
    return lookupJob(hub, kind, { nonce });
  };
  let result;
  try {
    noteJob(nonce);
    result = await execute(nonce);
  } catch (e) {
    if (e instanceof IncompleteJob) return finish(e.status, e.result);
    if (e instanceof NotSubmitted) {
      finish("rejected", {
        error: "Provider did not accept the request",
        ...(e.safeCode ? { code: e.safeCode } : {}),
      });
      noteJob(nonce, true);
      throw e;
    }
    const failed = kind === "analysis" || e instanceof ProviderRefusal;
    return finish(failed ? "failed" : "unknown", {
      error: e instanceof MediaError ? e.message : "Execution interrupted. Inspect the job before retrying.",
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
// Only public, sanitized fields may enter a job result. Provider receipts
// stay in recovery and are never merged into describe().
export class IncompleteJob extends Error {
  constructor(status, result) {
    super("Incomplete job");
    this.status = status;
    this.result = result;
  }
}
export class MediaError extends Error {}
export class ProviderRefusal extends MediaError {}
