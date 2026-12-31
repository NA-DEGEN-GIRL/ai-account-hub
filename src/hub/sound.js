import { z } from "zod";
import { current, withAccount } from "./context.js";
import { NotSubmitted } from "./accounts.js";
import { supports } from "./store.js";
import { BusyError, serialized, withCliUse, withStableLogin } from "./locks.js";
import {
  fingerprint,
  requestKey,
  IncompleteJob,
  bindSoundJob,
  lookupJob,
  performJob,
  replayJob,
} from "./jobs.js";
import { openSound } from "./sound-rpc.js";
import { preflightSoundFiles, saveSoundFiles, soundFileState, exportSoundFiles } from "./sound-files.js";
import { extensionPlan, hasSpeech } from "./sound-extension.js";

const defaults = {
  open: openSound,
  prepare: preflightSoundFiles,
  save: saveSoundFiles,
  files: soundFileState,
  export: exportSoundFiles,
};
const tags = z.array(z.string().trim().min(1).max(160)).max(5).optional();
const cue = {
  description: z.string().trim().min(1).max(1600),
  label: z.string().trim().min(1).max(100).optional(),
};
export const soundSchema = {
  kind: z.enum(["music", "sfx", "ambience"]),
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(6000)
    .describe(
      "Original instrumental, effect or ambience. Describe what to hear, timing, perspective and transitions.",
    ),
  seconds: z
    .number()
    .min(0.1)
    .max(180)
    .multipleOf(0.1)
    .describe("Duration in tenths of a second, from 0.1 to 180 seconds."),
  idempotencyKey: requestKey.describe(
    "Unique stable key for this take. Use sound_status with this key to recover it.",
  ),
  genres: tags,
  instruments: tags,
  keywords: tags,
  seed: z.number().int().min(0).max(4294967295).optional(),
  sections: z
    .array(
      z.union([
        z.strictObject({
          ...cue,
          start: z.number().min(0),
          end: z.number().positive(),
        }),
        z.strictObject({ ...cue, throughout: z.literal(true) }),
      ]),
    )
    .min(1)
    .max(120)
    .optional()
    .describe(
      "Ordered non-overlapping intervals in seconds, or a single throughout:true annotation without times.",
    ),
};

const parse = z.strictObject({
  ...soundSchema,
  account: z.string().optional(),
  stateDir: z.string().optional(),
});
const instructions = {
  music: "Original instrumental music only. No vocals, speech or lyrics.",
  sfx: "Sound effects only. No music, words or narration.",
  ambience: "Environmental ambience only. No music, intelligible words or narration.",
};
export function soundPlan(input) {
  if (input.sourceNonce !== undefined) return extensionPlan(input);
  const { kind, prompt, seconds, genres, instruments, keywords, sections, seed } = parse.parse(input);
  let last = 0;
  for (const row of sections ?? []) {
    if (
      row.throughout ? sections.length !== 1 : row.start < last || row.end <= row.start || row.end > seconds
    )
      throw Error("Use one throughout section or ordered, non-overlapping intervals within the clip.");
    last = row.end;
  }
  return {
    caption: {
      description: instructions[kind] + " " + prompt,
      ...(genres && { genres }),
      ...(instruments && { instruments }),
      ...(keywords && { keywords }),
    },
    seconds,
    ...(sections && { sections }),
    ...(seed !== undefined && { seed }),
  };
}

// A v0.12 speech reservation may still carry instructions for a handoff that
// is no longer available. Keep the original job and its receipt intact.
function visibleJob(hub, job) {
  if (job?.status === "running") return { ...job, pollAfterSeconds: 5 };
  if (job?.status !== "requires_native_sound") return job;
  const row = hub.db.prepare("SELECT details FROM recovery WHERE nonce=?").get(job.nonce);
  if (!row || !hasSpeech(JSON.parse(row.details))) return job;
  const { instructions, ...rest } = job;
  return { ...rest, ok: false, status: "unavailable", error: "Speech continuations are unavailable." };
}

export function soundReplay(hub, input) {
  const hash = fingerprint(soundPlan(input));
  return hub.transaction(() => visibleJob(hub, bindSoundJob(hub, input.idempotencyKey, hash, input)));
}

// Never persist the raw plugin response. Its links grant temporary download
// access. A recovery checkpoint is private and separate from MCP job output.
export function checkpoint(hub, nonce, data) {
  hub.db
    .prepare("INSERT OR REPLACE INTO recovery(nonce,details) VALUES(?,?)")
    .run(nonce, JSON.stringify(data));
}
export function loginStamp(hub, id) {
  return fingerprint(
    hub.db
      .prepare(
        "SELECT registration, coalesce(revision,0) AS revision FROM account_registration LEFT JOIN login_revision USING(accountId) WHERE accountId=?",
      )
      .get(id),
  );
}
const generate = "sound.generate_audio",
  lookup = "sound.get_audio_result";
const unresolved = "Sound completion could not be confirmed. Do not generate a replacement.";
const states =
  /\b(moderation_blocked|content_policy_violation|duration_exceeded|resource_exhausted|unconfirmed|unknown|pending|failed|completed|task_not_found)\b/i;
export function receipt(raw) {
  const data = raw?.structuredContent ?? {};
  const content = Array.isArray(raw?.content) ? raw.content : [];
  const text = content
    .filter((x) => x.type === "text")
    .map((x) => x.text)
    .join("\n");
  const body = JSON.stringify(data) + "\n" + text;
  const ids = new Set(body.match(/\b(?:ag|audiogen)_[a-f0-9]{32}\b/g));
  const links = content.some((x) => x.type === "resource_link");
  const reason = body.match(
    /\b(moderation_blocked|content_policy_violation|duration_exceeded|resource_exhausted|task_not_found)\b/i,
  )?.[1];
  const status = String(
    reason ??
      String(data.status).match(states)?.[1] ??
      (links ? "completed" : text.match(states)?.[1]) ??
      "unknown",
  ).toLowerCase();
  const delay = Number(
    data.poll_after_seconds ??
      data.retry_after_seconds ??
      body.match(
        /(?:poll|retry|check|wait)(?:[_\s](?:after|again|in|for|seconds?|secs?|s)){0,5}[\s":=]*(\d+(?:\.\d+)?)/i,
      )?.[1],
  );
  return {
    id: ids.values().next().value,
    conflict: ids.size > 1,
    status,
    error: !!raw?.isError,
    wait: Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : 10,
  };
}

const blocked = "Sound blocked this clip.";
function failure(error = unresolved, status = "unknown") {
  return new IncompleteJob(status, { error });
}
function pending(seconds, warning) {
  return new IncompleteJob("pending", { pollAfterSeconds: seconds, ...(warning && { warnings: [warning] }) });
}
function interruptedLookup({ hub, nonce, proof }) {
  const delay = proof.pollAfterSeconds ?? 10;
  proof.checking = false;
  proof.nextCheck = Date.now() + delay * 1000;
  checkpoint(hub, nonce, proof);
  throw pending(delay, "Status check delayed. Wait and check the same Sound job again.");
}
async function deliver(ctx, files, warning) {
  const { io, hub, nonce, signal, proof } = ctx;
  if (!files.wav) throw failure("The original Sound WAV could not be saved. Do not regenerate.");
  const output = await io.export(hub, nonce, {
    signal,
    sourceNonce: proof.sourceNonce,
    extensionClip: proof.extensionClip,
  });
  // An optional MP3 encoder can return a WAV-only fallback on cancellation.
  // Do not replace an already published result with that incomplete export.
  signal?.throwIfAborted();
  if (proof.sourceNonce && !proof.extensionClip)
    warning = "No extension-only marker was confirmed. This WAV was left separate.";
  const warnings = new Set(output.warnings ?? []);
  if (!files.state && !output.warnings?.some((w) => w.includes("continuation")))
    warnings.add("The continuation file could not be saved.");
  if (Math.abs((output.clipSeconds ?? output.seconds) - proof.seconds) > 0.15)
    warnings.add("The measured duration differs from the requested duration.");
  if (warning) warnings.add(warning);
  return { ...output, warnings: [...warnings] };
}

// One query for an unknown outcome, one recovery of missing assets, and
// spaced checks only for a confirmed pending task. Write before each RPC.
async function check(ctx, reason) {
  ctx.signal?.throwIfAborted();
  const { hub, nonce, proof, rpc } = ctx;
  if (!proof.id || proof.stopped || proof.checking) throw failure();
  if (reason === "unknown" && proof.checkedUnknown) throw failure();
  if (reason === "missing" && proof.checkedFiles) throw failure();
  if (reason === "unknown") proof.checkedUnknown = true;
  if (reason === "missing") proof.checkedFiles = true;
  // A crash during an ordinary poll must still respect the last requested
  // interval. The one-shot unknown and missing-file checks stay consumed.
  if (reason === "pending") proof.nextCheck = Date.now() + (proof.pollAfterSeconds ?? 10) * 1000;
  proof.checking = true;
  checkpoint(hub, nonce, proof);
  let raw;
  try {
    raw = await rpc.call(lookup, { task_id: proof.id });
  } catch (error) {
    if (ctx.signal?.aborted) {
      // A cancelled read-only lookup cannot create a new recording. Keep
      // the original task ID and allow a subsequent explicit status check.
      proof.checking = false;
      if (reason === "unknown") proof.checkedUnknown = false;
      if (reason === "missing") proof.checkedFiles = false;
      checkpoint(hub, nonce, proof);
      ctx.signal.throwIfAborted();
    }
    if (reason === "pending") interruptedLookup(ctx);
    throw error;
  }
  proof.checking = false;
  return consume(ctx, raw, reason === "unknown" ? ctx.original : undefined);
}
async function consume(ctx, raw, original) {
  const { hub, nonce, proof, rpc, io, signal } = ctx;
  const r = receipt(raw);
  if (r.conflict || (r.id && proof.id && r.id !== proof.id)) {
    proof.stopped = true;
    checkpoint(hub, nonce, proof);
    throw failure();
  }
  // A failed status RPC without a terminal receipt cannot invalidate the
  // last confirmed pending task. Back off and only look up that same ID.
  if (proof.state === "pending" && r.error && ["unknown", "pending"].includes(r.status))
    interruptedLookup(ctx);
  proof.id ??= r.id;
  proof.state = r.status;
  if (
    proof.sourceNonce &&
    r.status === "completed" &&
    proof.nativeExtensionClip &&
    r.id &&
    r.id === proof.id &&
    !r.conflict
  )
    proof.extensionClip = true;
  if (
    proof.sourceNonce &&
    r.status === "completed" &&
    Array.isArray(raw?.content) &&
    raw.content.some(
      (b) =>
        b.type === "text" &&
        typeof b.text === "string" &&
        b.text
          .split(/\r?\n/)
          .some((line) =>
            line
              .trim()
              .startsWith(
                "This WAV contains only the extension. Append it to the previous recording for full playback.",
              ),
          ),
    )
  )
    proof.extensionClip = true;
  if (r.status === "pending") proof.pollAfterSeconds = r.wait;
  proof.nextCheck = Date.now() + r.wait * 1000;
  checkpoint(hub, nonce, proof);
  if (r.status === "unconfirmed") {
    if (original && proof.id && !proof.resumed && Date.now() - proof.started < 600000) {
      proof.resumed = true;
      checkpoint(hub, nonce, proof);
      return consume(ctx, await rpc.call(generate, { ...original, retry_task_id: proof.id }));
    }
    throw failure("Sound has not confirmed this request. Do not resubmit.", "unconfirmed");
  }
  if (r.error || !["unknown", "pending", "completed"].includes(r.status)) {
    proof.stopped = true;
    checkpoint(hub, nonce, proof);
    const message = {
      moderation_blocked: blocked,
      content_policy_violation: blocked,
      resource_exhausted: "Sound is busy or rate limited for this clip.",
      duration_exceeded: "The clip exceeded the Sound duration limit.",
      task_not_found: "Sound could not find this task.",
    }[r.status];
    throw failure(message ?? "Sound reported a task error. Do not resubmit.", "failed");
  }
  if (r.status === "pending") {
    if (!proof.id) throw failure();
    throw pending(r.wait);
  }
  if (r.status === "unknown") return check(ctx, "unknown");
  let saved;
  try {
    saved = await io.save(hub, nonce, raw, { signal });
  } catch {
    signal?.throwIfAborted();
    throw failure("Could not verify the Sound download. Check saved files before taking any further action.");
  }
  // A cancelled download can return no files. Preserve the one permitted
  // missing-file lookup for a fresh client instead of calling a closed RPC.
  signal?.throwIfAborted();
  if ((!saved.wav || !saved.state) && proof.id && !proof.checkedFiles) {
    try {
      return await check(ctx, "missing");
    } catch (error) {
      if (!saved.wav || (error instanceof IncompleteJob && error.result.error === blocked)) throw error;
      return deliver(ctx, await io.files(hub, nonce), "Could not confirm recovery of the continuation file.");
    }
  }
  return deliver(ctx, saved);
}

// Dispatch retains the leases and tracks the underlying promise on shutdown.
// Only acknowledge a committed reservation, never a speculative queued request.
export async function soundReply(hub, input, work, waitMs = 30000) {
  let timer;
  try {
    const early = new Promise((resolve) => {
      const inspect = () => {
        try {
          const account = input.account ? hub.resolveId(input.account) : undefined;
          const job = replayJob(hub, "sound", input.idempotencyKey, fingerprint(soundPlan(input)), {
            account,
          });
          if (job?.status === "running") {
            // This is a progress report, not a second call reusing the job.
            delete job.reused;
            return resolve({
              ...job,
              accountId: hub.callId(job.accountId),
              pollAfterSeconds: 5,
            });
          }
        } catch {}
        // Preflight or an account queue may outlast the first check.
        timer = setTimeout(inspect, Math.min(1000, Math.max(1, waitMs)));
      };
      timer = setTimeout(inspect, waitMs);
    });
    return await Promise.race([work, early]);
  } finally {
    clearTimeout(timer);
  }
}
export async function generateSound(input, signal, io = defaults) {
  const { hub, account } = current();
  const plan = soundPlan(input);
  if (plan.sourceNonce) throw Error("Invalid Sound render operation");
  const timeout = 20 * 60000;
  return performJob(
    "sound",
    input.idempotencyKey,
    fingerprint(plan),
    timeout,
    async (nonce) => {
      let rpc;
      // Preserve cancellation before submission. Once sent, keep the transport
      // alive even when a client closes so the private receipt can be saved.
      const limit = AbortSignal.timeout(timeout);
      const setup = new AbortController();
      const cancel = () => setup.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        let proof;
        try {
          signal?.throwIfAborted();
          await io.prepare(hub, nonce);
          rpc = await io.open({
            cwd: hub.exchange,
            signal: AbortSignal.any([limit, setup.signal]),
          });
          if (!rpc.identity) throw Error();
          proof = {
            identity: rpc.identity,
            login: loginStamp(hub, account.id),
            started: Date.now(),
            seconds: plan.seconds,
          };
          checkpoint(hub, nonce, proof);
          signal?.throwIfAborted();
        } catch {
          const error = new NotSubmitted("Sound is not ready on this login");
          error.safeCode = "SOUND_NOT_READY";
          throw error;
        } finally {
          signal?.removeEventListener("abort", cancel);
        }
        try {
          const raw = await rpc.call(generate, plan);
          return await consume({ hub, nonce, rpc, io, proof, signal: limit, original: plan }, raw, plan);
        } catch (e) {
          if (e instanceof IncompleteJob) throw e;
          throw failure();
        }
      } finally {
        try {
          await rpc?.close();
        } catch {}
      }
    },
    input,
  );
}

async function restore(hub, job, signal, io) {
  const { nonce, accountId } = job;
  const row = hub.db.prepare("SELECT details FROM recovery WHERE nonce=?").get(nonce);
  if (!row) return job;
  const proof = JSON.parse(row.details);
  const ctx = { hub, nonce, proof, io, signal };
  const files = await io.files(hub, nonce);
  if (files.wav && (files.state || proof.checkedFiles || !proof.id)) return deliver(ctx, files);
  // The per-nonce recovery lease is held. A previous reader may have died
  // between its checkpoint and RPC reply. Only confirmed pending polls repeat.
  if (proof.state === "pending") proof.checking = false;
  if (
    !proof.id ||
    proof.stopped ||
    proof.checking ||
    proof.state === "unconfirmed" ||
    (proof.state === "unknown" && proof.checkedUnknown) ||
    (proof.state === "completed" && proof.checkedFiles)
  )
    throw failure();
  const remaining = Math.ceil((proof.nextCheck - Date.now()) / 1000);
  if (proof.state === "pending" && remaining > 0) throw pending(remaining);
  const account = hub.get(accountId);
  if (!account.enabled || !supports(account, "sound") || proof.login !== loginStamp(hub, accountId))
    throw failure("Recovery requires the original enabled Sound login.");
  return withCliUse(hub, "codex", () =>
    withStableLogin(hub, account, () =>
      withAccount(hub, account, async () => {
        let rpc;
        try {
          rpc = await io.open({ cwd: hub.exchange, signal, requiredTools: [lookup] });
        } catch (error) {
          if (proof.state === "pending") interruptedLookup(ctx);
          throw error;
        }
        try {
          if (rpc.identity !== proof.identity || proof.login !== loginStamp(hub, accountId))
            throw failure("The original Sound login or workspace has changed.");
          const reason =
            proof.state === "completed" ? "missing" : proof.state === "pending" ? "pending" : "unknown";
          return await check({ ...ctx, rpc }, reason);
        } finally {
          try {
            await rpc.close();
          } catch {}
        }
      }),
    ),
  ).catch((error) => {
    // A CLI upgrade or login operation delays lookup without changing the
    // provider's last confirmed state. Never bypass a login stamp check.
    if (error instanceof BusyError && proof.state === "pending") interruptedLookup(ctx);
    throw error;
  });
}
export async function soundStatus(hub, query, signal, io = defaults) {
  const { nonce } = lookupJob(hub, "sound", query);
  return serialized(hub, "recovery:" + nonce, signal, async () => {
    const job = lookupJob(hub, "sound", { nonce });
    if (!["pending", "unknown", "completed"].includes(job.status)) return visibleJob(hub, job);
    let state = "completed",
      result;
    try {
      result = await restore(hub, job, signal, io);
      if (result === job) return job;
    } catch (e) {
      // A cancelled local read or export says nothing about the recording.
      // Preserve the last receipt unless we learned a new provider state.
      if (!(e instanceof IncompleteJob)) signal?.throwIfAborted();
      state = e instanceof IncompleteJob ? e.status : "unknown";
      result = e instanceof IncompleteJob ? e.result : { error: unresolved };
    }
    // Re-exporting an existing recording does not change when it finished.
    const finished = state === job.status && job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
    hub.db
      .prepare(
        "UPDATE job SET state=?,finished=?,result=? WHERE kind='sound' AND nonce=? AND state IN ('running','pending','unknown','completed')",
      )
      .run(state, state === "pending" ? null : finished, JSON.stringify(result), nonce);
    return lookupJob(hub, "sound", { nonce });
  });
}
