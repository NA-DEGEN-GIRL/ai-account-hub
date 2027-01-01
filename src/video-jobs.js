import { current, withAccount, noteJob } from "./hub/context.js";
import { withStableLogin } from "./hub/locks.js";
import { captureMuseSubmission } from "./muse-receipt.js";
import { readGrokNativeReceipt } from "./grok-native-receipt.js";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { constants, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  LlmRouterError,
  defaultStateDir,
  ensurePrivateDir,
  makeNonce,
  normalizeTimeout,
  readJson,
  throwIfAborted,
  validateNonce,
  writeJson,
} from "./runtime.js";
import { liveStatus, summary } from "./history.js";
import {
  createVideoWorkspace,
  findMuseVideo,
  saveGrokVideo,
  stageReferences,
  validateMp4,
  videoDigest,
} from "./video-files.js";

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function keyPath(stateDir, key) {
  if (typeof key !== "string" || !key.trim() || key.length > 200) {
    throw new LlmRouterError("idempotencyKey must contain 1 to 200 characters");
  }
  return path.join(stateDir, "video-jobs", digest(key.trim()) + ".key");
}

// Immutable, append-only reservation slots. After a proven non-submission
// only one process can publish the next slot using exclusive creation.
// A crash between the failure record and retry needs no pointer deletion.
async function latestSlot(first) {
  let slot = first;
  const seen = new Set();
  let pointer = null;
  for (;;) {
    const value = await readJson(slot);
    if (!value) return { pointer, next: slot };
    validateNonce(value.nonce);
    if (seen.has(value.nonce) || (pointer && pointer.fingerprint !== value.fingerprint))
      throw new LlmRouterError("Invalid video reservation chain");
    seen.add(value.nonce);
    pointer = value;
    slot = path.join(path.dirname(first), value.nonce + ".retry.key");
  }
}
export async function videoReservation(stateDir, key) {
  return (await latestSlot(keyPath(stateDir, key))).pointer;
}

// Managed calls that omit the optional client key share a durable reservation
// across accounts, processes and transports. Keep this namespace separate from
// explicit keys, so a new key always represents a separate intended render.
function automaticPath(stateDir, fingerprint) {
  return path.join(stateDir, "video-jobs", fingerprint + ".auto.key");
}
function videoFingerprint(provider, settings, hashes, options) {
  if (options.autoVideoIdentity) {
    // Grok stages the closing still before its timed frames. Muse stages
    // it last. Compare the same image roles, not the CLI staging order.
    const { last, times } = options.autoVideoIdentity;
    if (provider === "grok" && last && times.length) {
      hashes = [...hashes];
      hashes.push(...hashes.splice(hashes.length - times.length - 1, 1));
    }
    return digest(
      JSON.stringify({
        provider: "auto",
        settings: options.autoVideoIdentity,
        hashes,
      }),
    );
  }
  // A saved default affects this launch only. Changing the dashboard must
  // never turn a retry into another render or hide an existing paid job.
  if (options.videoIdentity) settings = { ...settings, ...options.videoIdentity };
  return digest(JSON.stringify({ provider, settings, hashes }));
}
export async function automaticVideo(stateDir, provider, { settings, references }, options) {
  const { hashes } = await stageReferences(references, null, options.signal, {
    hashOnly: true,
    ...(provider === "grok" && !options.autoVideoIdentity ? { minSide: 1 } : {}),
  });
  const fingerprint = videoFingerprint(provider, settings, hashes, options);
  const { pointer } = await latestSlot(automaticPath(stateDir, fingerprint));
  if (!pointer) return { fingerprint };
  if (pointer.fingerprint !== fingerprint) throw new LlmRouterError("Invalid automatic video reservation");
  const prior = await videoStatus({
    stateDir,
    nonce: pointer.nonce,
    account: options.account,
  });
  return { fingerprint, prior };
}
async function reserveVideo(key, stateDir, nonce, fingerprint, signal) {
  for (;;) {
    throwIfAborted(signal);
    const { pointer, next } = await latestSlot(key);
    if (pointer) {
      if (pointer.fingerprint !== fingerprint)
        throw new LlmRouterError("This idempotencyKey is already bound to a different video request.", {
          code: "IDEMPOTENCY_CONFLICT",
          nonce: pointer.nonce,
          retryable: false,
        });
      const file = jobPath(stateDir, pointer.nonce);
      const previous = await readJson(file);
      if (previous?.status === "failed_not_submitted") await mergeReceipt(file, previous);
      if (
        previous?.nonce !== pointer.nonce ||
        previous.fingerprint !== fingerprint ||
        previous.status !== "failed_not_submitted" ||
        hasSubmissionEvidence(previous)
      )
        return pointer;
    }
    try {
      await writeJson(next, { nonce, fingerprint }, { exclusive: true });
      return null;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

function jobPath(stateDir, nonce) {
  validateNonce(nonce);
  return path.join(stateDir, "video-jobs", nonce + ".json");
}

// The journal lives outside the agent's working directory. The key never
// reaches the CLI. File names are irrelevant, ordered content and roles count.
export async function beginVideo(options, provider, settings, references, sessionId) {
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const timeoutMs = normalizeTimeout(options.timeoutMs, 1_500_000);
  let key = options.idempotencyKey === undefined ? null : keyPath(stateDir, options.idempotencyKey);
  const nonce = makeNonce();
  const filename = jobPath(stateDir, nonce);
  throwIfAborted(options.signal);
  if (options.replayOnly) {
    const { hashes } = await stageReferences(references, null, options.signal, {
      hashOnly: true,
      ...(provider !== "muse" && !options.autoVideoIdentity ? { minSide: 1 } : {}),
    });
    const previous =
      typeof options.replayOnly === "object" ? options.replayOnly : key && (await latestSlot(key)).pointer;
    if (!previous || previous.fingerprint !== videoFingerprint(provider, settings, hashes, options))
      throw new LlmRouterError("Video replay key changed or is bound to a different video request.", {
        code: "IDEMPOTENCY_CONFLICT",
      });
    return {
      reused: {
        ...(await videoStatus({
          stateDir,
          nonce: previous.nonce,
          account: options.account,
        })),
        reused: true,
      },
    };
  }
  const cwd = await createVideoWorkspace(stateDir, nonce);
  const { filenames, hashes } = await stageReferences(
    references,
    cwd,
    options.signal,
    provider !== "muse" && !options.autoVideoIdentity ? { minSide: 1 } : {},
  );
  if (provider === "muse" && options.previous_video?.path) {
    const previous = path.join(cwd, "previous.mp4");
    try {
      await fs.copyFile(options.previous_video.path, previous, constants.COPYFILE_EXCL);
      await fs.chmod(previous, 0o600);
      if (!(await validateMp4(previous)) || (await videoDigest(previous)) !== settings.previousDigest)
        throw new LlmRouterError("Previous clip changed during staging");
    } catch (error) {
      await fs.unlink(previous).catch(() => {});
      for (const name of filenames) await fs.unlink(path.join(cwd, name)).catch(() => {});
      await fs.rmdir(cwd).catch(() => {});
      throw error;
    }
  }
  const fingerprint = videoFingerprint(provider, settings, hashes, options);
  const record = {
    mode: "video",
    provider,
    ...(options.autoVideoIdentity ? { requestedProvider: "auto" } : {}),
    ...(options.fallbackReason ? { fallbackReason: options.fallbackReason } : {}),
    nonce,
    accountId: current()?.account?.id,
    sessionId,
    cwd,
    model: settings.model || null,
    effort: settings.effort,
    status: "running",
    startedAt: new Date().toISOString(),
    deadline: Date.now() + timeoutMs + 60000,
    fingerprint,
    pid: process.pid,
    ...(provider === "muse"
      ? {
          expected: {
            previousPath: !!settings.previousDigest,
            previousId: settings.previousId,
          },
          filenames,
        }
      : {}),
    ...(provider === "muse"
      ? {
          nativeMuse: options.nativeMuse !== false,
          submission: {
            verified: false,
            source: null,
            prompt: null,
            imageOrder: null,
            reason: "No verified Muse tool call available",
          },
        }
      : {}),
  };
  let created = false;
  let prepared = false;
  try {
    if (!key && options.autoFingerprint) {
      if (options.autoFingerprint !== fingerprint)
        throw new LlmRouterError("Video inputs changed during staging. No request submitted.");
      key = automaticPath(stateDir, fingerprint);
    }
    await ensurePrivateDir(path.dirname(filename));
    throwIfAborted(options.signal);
    await writeJson(filename, record, { exclusive: true });
    created = true;
    if (key) {
      const previous = await reserveVideo(key, stateDir, nonce, fingerprint, options.signal);
      if (previous)
        return {
          reused: {
            ...(await videoStatus({
              stateDir,
              nonce: previous.nonce,
              account: options.account,
            })),
            reused: true,
          },
        };
    }
    noteJob(nonce);
    prepared = true;
    return { record, filename, filenames, stateDir, timeoutMs, key };
  } finally {
    if (!prepared) {
      if (created) await fs.unlink(filename).catch(() => {});
      if (settings.previousDigest) await fs.unlink(path.join(cwd, "previous.mp4")).catch(() => {});
      for (const name of filenames) await fs.unlink(path.join(cwd, name)).catch(() => {});
      await fs.rmdir(cwd).catch(() => {});
    }
  }
}

function frameDigest(args, checkAspect) {
  return digest(
    JSON.stringify([
      args.prompt,
      args.duration,
      checkAspect ? args.aspect_ratio : null,
      args.resolution,
      args.image_path,
      args.last_frame_path,
      args.reference_image_paths ?? [],
      (args.keyframes ?? []).map((frame) => [frame.image_path, frame.timestamp_s]),
    ]),
  );
}

// Checkpoint even a projected stream receipt before the CLI exits. Never
// put unverified media in the trusted media field or write the raw prompt.
export function noteGrokCompletion({ record, filename }, media, videoTool, projection) {
  if (
    typeof media.path !== "string" ||
    !path.isAbsolute(media.path) ||
    media.filename !== path.basename(media.path) ||
    !/\.mp4$/i.test(media.path)
  ) {
    throw new LlmRouterError("Grok returned no local MP4 asset");
  }
  const asset = { path: media.path, filename: media.filename };
  if (projection) {
    const checkAspect = projection.aspect_ratio != null;
    record.pendingGrok = {
      asset,
      checkAspect,
      digest: frameDigest(projection, checkAspect),
    };
  } else {
    record.media = asset;
    delete record.pendingGrok;
  }
  record.jobCompleted = true;
  record.videoTool = videoTool;
  const tmp = filename + "." + makeNonce() + ".tmp";
  try {
    // stdout can deliver the final line after a timeout rejected the run.
    // Keep this proof independent from any in-flight terminal journal write.
    const proof = {
      sessionId: record.sessionId,
      accountId: record.accountId,
      media: record.media,
      pendingGrok: record.pendingGrok,
      grokReceipt: record.grokReceipt,
      videoTool,
      jobCompleted: true,
    };
    writeFileSync(tmp, JSON.stringify(proof), { flag: "wx", mode: 0o600 });
    renameSync(tmp, filename + ".receipt");
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* already renamed */
    }
  }
}

// Recheck after the writer exits or on a later status lookup. The receipt
// must identify the same account, session, asset and complete frame plan.
export function verifyGrokCheckpoint(job, readReceipt = readGrokNativeReceipt) {
  const { record } = job;
  const pending = record.pendingGrok;
  if (!pending || record.videoTool !== "image_to_video" || record.media) return false;
  const ctx = current();
  if (record.accountId && (ctx?.account?.id !== record.accountId || ctx.account.provider !== "grok"))
    return false;
  if (record.accountId && ctx.account.mode !== "system" && !ctx.env?.GROK_HOME) return false;
  const grokHome =
    ctx?.env?.GROK_HOME || (!record.accountId && process.env.GROK_HOME) || path.join(homedir(), ".grok");
  const actual = readReceipt({
    grokHome,
    sessionId: record.sessionId,
    media: pending.asset,
  });
  if (!actual || frameDigest(actual, pending.checkAspect) !== pending.digest) return false;
  record.grokReceipt = { source: "grok.session", changedSettings: [] };
  noteGrokCompletion(job, pending.asset, record.videoTool);
  return true;
}

function hasSubmissionEvidence(record) {
  return !!(record.submission?.verified || record.jobCompleted || record.media || record.receiptDamaged);
}
async function mergeReceipt(filename, record) {
  const load = () =>
    readJson(filename + ".receipt").catch(() => {
      // A damaged sidecar cannot prove that a billable call was never made.
      record.receiptDamaged = true;
      return null;
    });
  if (record.provider === "muse") {
    if (!record.submission?.verified && record.sessionId) {
      const proof = await load();
      if (proof?.sessionId === record.sessionId && proof.submission) record.submission = proof.submission;
    }
    return;
  }
  if (record.provider !== "grok" || (record.media && record.jobCompleted && record.videoTool)) return;
  const receipt = await load();
  if (receipt?.sessionId && receipt.sessionId === record.sessionId && receipt.jobCompleted === true) {
    if (receipt.pendingGrok && receipt.accountId !== record.accountId) return;
    if (receipt.pendingGrok && !record.media) record.pendingGrok = receipt.pendingGrok;
    record.media ??= receipt.media;
    if (record.media) delete record.pendingGrok;
    if (receipt.grokReceipt) record.grokReceipt = receipt.grokReceipt;
    record.jobCompleted = true;
    record.videoTool ??= receipt.videoTool;
  }
}

async function locateVideo(record) {
  const { cwd, provider } = record;
  for (const dir of [path.dirname(cwd), cwd]) {
    if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) return null;
  }
  const startedAt = Date.parse(record.startedAt);
  if (!Number.isFinite(startedAt)) return null;
  if (provider === "muse") return findMuseVideo(cwd, startedAt, record.videoPath);
  if (provider !== "grok" || !record.media) return null;
  const videoPath = path.join(cwd, "grok.mp4");
  if (record.videoPath === videoPath) {
    const bytes = await validateMp4(videoPath);
    if (bytes && (await fs.lstat(videoPath)).mtimeMs >= startedAt - 2000) return { videoPath, bytes };
  }
  const hub = current()?.hub;
  const account = hub && record.accountId ? hub.get(record.accountId) : null;
  const grokHome =
    account && account.mode !== "system" ? path.join(hub.profiles, account.id, ".grok") : undefined;
  return saveGrokVideo(record.media, cwd, startedAt, grokHome);
}

async function recoverFile(record) {
  const file = await locateVideo(record);
  if (!file) return null;
  const checksum = await videoDigest(file.videoPath);
  if (record.checksum && record.checksum !== checksum) return null;
  return { ...file, checksum };
}

function describe(record) {
  const warnings = [];
  if (record.grokReceipt?.changedSettings?.length)
    warnings.push("Grok changed requested settings: " + record.grokReceipt.changedSettings.join(", "));
  if (record.grokReceipt?.unverifiedSettings?.length)
    warnings.push("Grok did not confirm these settings: " + record.grokReceipt.unverifiedSettings.join(", "));
  return {
    ...summary(record),
    ...(record.requestedProvider === "auto"
      ? { requestedProvider: "auto", fallbackUsed: record.provider === "grok" }
      : {}),
    ...(record.fallbackReason ? { fallbackReason: record.fallbackReason } : {}),
    success: record.status === "completed",
    retryable: record.status === "failed_not_submitted",
    ...(record.submission ? { submission: record.submission } : {}),
    ...(record.grokReceipt ? { grokReceipt: record.grokReceipt } : {}),
    ...(warnings.length ? { warning: warnings.join(". ") } : {}),
    ...(record.bytes ? { bytes: record.bytes } : {}),
    ...(record.videoTool ? { videoTool: record.videoTool } : {}),
    ...(record.jobCompleted ? { jobCompleted: true } : {}),
  };
}

export async function videoStatus(options = {}, recoverSubmission = captureMuseSubmission) {
  if ((options.nonce === undefined) === (options.idempotencyKey === undefined)) {
    throw new LlmRouterError("Supply exactly one of nonce or idempotencyKey");
  }
  const stateDir = path.resolve(options.stateDir || defaultStateDir());
  const nonce = options.nonce ?? (await videoReservation(stateDir, options.idempotencyKey))?.nonce;
  if (!nonce)
    throw new LlmRouterError("No video job for this key in this stateDir", {
      code: "VIDEO_NOT_FOUND",
    });
  const filename = jobPath(stateDir, nonce);
  const record = await readJson(filename);
  if (
    !record ||
    record.nonce !== nonce ||
    typeof record.cwd !== "string" ||
    path.relative(record.cwd, path.join(stateDir, "media", nonce)) !== ""
  ) {
    throw new LlmRouterError("No video job record in this stateDir", {
      code: "VIDEO_NOT_FOUND",
      nonce,
    });
  }
  const hub = current()?.hub;
  if (hub?.db && record.accountId) {
    // Never recover an old receipt using credentials from a reused account ID.
    // Take the same read lease as interactive login checks before looking up
    // the archive, so deletion cannot race recovery after this lookup.
    return withStableLogin(hub, { id: record.accountId }, () => {
      const archived = hub.db.prepare("SELECT accountId FROM archived_video WHERE nonce=?").get(nonce);
      if (archived) record.accountId = archived.accountId;
      return resolveVideoStatus(record, filename, options, recoverSubmission);
    });
  }
  return resolveVideoStatus(record, filename, options, recoverSubmission);
}

async function resolveVideoStatus(record, filename, options, recoverSubmission) {
  if (options.account && options.account !== record.accountId)
    throw new LlmRouterError("Existing video job belongs to a different account", {
      code: "ACCOUNT_MISMATCH",
    });
  const before = JSON.stringify(record);
  await mergeReceipt(filename, record);
  if (record.status === "failed_not_submitted" && hasSubmissionEvidence(record)) record.status = "unknown";
  const status = liveStatus(record);
  if (status === "running" || status === "failed_not_submitted") return describe(record);
  if (record.provider === "grok" && record.pendingGrok && !record.media) {
    const hub = current()?.hub;
    const recover = () => verifyGrokCheckpoint({ record, filename });
    try {
      if (!record.accountId && !hub) recover();
      if (record.accountId && hub) {
        const account = hub.get(record.accountId);
        if (account.provider === "grok") await withAccount(hub, account, recover, { localOnly: true });
      }
    } catch {
      // Leave the untrusted checkpoint available for a future lookup.
    }
  }
  const file = await recoverFile(record).catch(() => null);
  if (
    record.provider === "muse" &&
    !record.submission?.verified &&
    record.sessionId &&
    record.nativeMuse !== false
  ) {
    const hub = current()?.hub;
    const recover = () =>
      recoverSubmission({
        record,
        filename,
        filenames: record.filenames || [],
        expected: record.expected,
      });
    try {
      if (!hub && !record.accountId) await recover();
      if (hub && record.accountId) {
        const account = hub.get(record.accountId);
        if (account.provider === "muse") await withAccount(hub, account, recover, { localOnly: true });
      }
    } catch {
      /* A local export cannot prevent recovery of an otherwise valid file. */
    }
  }
  // Persist late evidence for terminal jobs only. Never overwrite a live
  // writer's running journal, even when its deadline just elapsed.
  if (
    record.status !== "running" &&
    JSON.stringify(record) !== before &&
    (!file || record.status === "completed")
  )
    await writeJson(filename, record);
  if (file) {
    if (record.status === "completed") return describe({ ...record, ...file });
    const updated = {
      ...record,
      ...file,
      status: "completed",
      recovered: true,
      finishedAt: new Date().toISOString(),
    };
    await writeJson(filename, updated);
    return describe(updated);
  }
  return {
    ...describe({
      ...record,
      status: "unknown",
      videoPath: undefined,
      bytes: undefined,
    }),
    warning: "No verified local MP4. Check the provider before requesting a different key.",
  };
}

// Called after both normal and exceptional CLI exits. A timeout after a paid
// render is not proof of failure. Never generate a second clip here.
export async function finishVideo(job, details, failure) {
  const { record, filename } = job;
  const completed = {
    ...record,
    ...summary(details),
    finishedAt: new Date().toISOString(),
    videoTool: details.videoTool ?? record.videoTool,
    jobCompleted: record.jobCompleted || details.jobCompleted,
    timedOut: failure?.details?.timedOut ?? details.timedOut,
    cancelled: failure?.details?.cancelled ?? details.cancelled,
  };
  let file;
  try {
    await mergeReceipt(filename, completed);
    file = await recoverFile(completed);
  } catch (error) {
    failure ??= error;
  }
  if (!file) {
    const notSubmitted = failure?.details?.notSubmitted === true && !hasSubmissionEvidence(completed);
    completed.status = notSubmitted ? "failed_not_submitted" : "unknown";
    await writeJson(filename, completed);
    if (notSubmitted) noteJob(completed.nonce, true);
    const missing =
      record.provider === "muse"
        ? "Muse Code produced no valid MP4 in generated_videos/"
        : "No verified MP4 found";
    throw new LlmRouterError(failure?.message || missing, {
      ...details,
      ...describe(completed),
      hint: failure?.details?.hint,
      ...(record.provider === "muse" && failure?.details?.stderr
        ? {
            stderr: String(failure.details.stderr)
              .replace(/https?:\/\/\S+/gi, "[url]")
              .slice(-1500),
          }
        : {}),
    });
  }
  Object.assign(completed, file, { status: "completed" });
  if (failure || details.exitCode) completed.recovered = true;
  const result = { ...details, ...describe(completed) };
  try {
    await writeJson(filename, completed);
  } catch {
    result.warning =
      "MP4 verified, but the final job record could not be saved. Keep the returned videoPath.";
  }
  return result;
}
