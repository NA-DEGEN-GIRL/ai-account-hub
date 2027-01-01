import { z } from "zod";
import { current, withAccount } from "./context.js";
import { supports } from "./store.js";
import { NotSubmitted } from "./accounts.js";
import { serialized, withCliUse, withStableLogin } from "./locks.js";
import { fingerprint, IncompleteJob, performJob, requestKey } from "./jobs.js";
import { checkpoint, loginStamp, receipt, soundStatus } from "./sound.js";
import { preflightSoundFiles, resolveSoundSource } from "./sound-files.js";
import { openSound } from "./sound-rpc.js";
import { soundDuration } from "./sound-duration.js";

const defaults = { source: resolveSoundSource, open: openSound, prepare: preflightSoundFiles };
const uuid = z.string().uuid();
const text = z.string().trim().min(1);
const timing = { start: z.number().min(0), end: z.number().positive() };
const cue = { description: text.max(1600), label: text.max(100).optional() };
const tags = z.array(text.max(160)).max(5).optional();
export const extensionSchema = {
  sourceNonce: uuid.describe(
    "Nonce of completed instrumental music, effects or ambience on this host. Never supply a path or provider ID.",
  ),
  prompt: text.max(6000).describe("Describe the original recording and the desired continuation together."),
  seconds: soundDuration.describe(
    "New audio only, in 0.1-second increments. The source and continuation together may not exceed 180 seconds.",
  ),
  idempotencyKey: requestKey,
  genres: tags,
  instruments: tags,
  keywords: tags,
  seed: z.number().int().min(0).max(4294967295).optional(),
  sections: z
    .array(
      z.union([
        z.strictObject({ ...cue, ...timing }),
        z.strictObject({ ...cue, throughout: z.literal(true) }),
      ]),
    )
    .min(1)
    .max(120)
    .optional(),
};
const parse = z.strictObject({
  ...extensionSchema,
  account: z.string().optional(),
  stateDir: z.string().optional(),
});
export function extensionPlan(input) {
  const { sourceNonce, prompt, seconds, sections, seed, ...extra } = parse.parse(input);
  let previous = 0;
  for (const row of sections ?? []) {
    if (
      row.throughout
        ? sections.length !== 1
        : row.start < previous || row.end <= row.start || row.end > seconds
    )
      throw Error("Use ordered, non-overlapping times relative to the new audio.");
    previous = row.end;
  }
  const caption = { description: prompt };
  for (const key of ["genres", "instruments", "keywords"])
    if (extra[key] !== undefined) caption[key] = extra[key];
  return {
    sourceNonce,
    caption,
    seconds,
    ...(sections && { sections }),
    ...(seed !== undefined && { seed }),
  };
}

function record(hub, nonce) {
  const row = hub.db
    .prepare(
      "SELECT j.accountId,j.state,j.fingerprint,r.details FROM job j JOIN recovery r USING(nonce) WHERE j.kind='sound' AND j.nonce=?",
    )
    .get(uuid.parse(nonce));
  if (!row) throw Error("Sound recording unavailable.");
  return { ...row, proof: JSON.parse(row.details) };
}
// Older jobs can still be played and recovered. Never release their speech
// instructions or voice references to a new native continuation.
export function hasSpeech(proof) {
  const plan = proof.extensionPlan;
  return Boolean(
    proof.speech ||
    proof.voice ||
    proof.voice_id ||
    proof.transcript ||
    proof.language ||
    plan?.speech ||
    plan?.transcript ||
    plan?.language ||
    plan?.caption?.language ||
    plan?.voice ||
    plan?.voice_id,
  );
}
function requireNonSpeech(proof) {
  if (hasSpeech(proof)) throw Error("Speech continuations are unavailable.");
}
function sourceFor(hub, plan, accountId, io, receiving = false) {
  const src = record(hub, plan.sourceNonce);
  if (!receiving) requireNonSpeech(src.proof);
  const account = hub.get(src.accountId);
  const { id, login, identity } = src.proof;
  if (src.state !== "completed" || !identity || !/^(?:ag|audiogen)_[a-f0-9]{32}$/.test(id))
    throw Error("Use a completed Sound recording with a verified receipt.");
  if (
    (accountId && accountId !== account.id) ||
    !account.enabled ||
    !supports(account, "sound") ||
    login !== loginStamp(hub, account.id)
  )
    throw Error("Continuation requires the original enabled Sound login.");
  const { seconds, statePath } = io.source(hub, plan.sourceNonce);
  // The decoded source can have sub-tenth precision. Only the requested
  // extension is specified in tenths, so never round the source down.
  const remaining = (1800 - Math.round(plan.seconds * 10)) / 10;
  if (!(seconds > 0 && seconds <= remaining))
    throw Error("Sound source and extension exceed 180 seconds.");
  return { account, identity, login, id, statePath };
}

export function pinExtension(hub, args, io = defaults) {
  args.account = sourceFor(hub, extensionPlan(args), args.account, io).account.id;
}
async function verifyLogin(hub, source, signal, io) {
  signal?.throwIfAborted();
  const rpc = await io.open({ cwd: hub.exchange, signal, requiredTools: ["sound.get_audio_result"] });
  try {
    if (rpc.identity !== source.identity || loginStamp(hub, source.account.id) !== source.login)
      throw Error("Sound login or workspace changed.");
  } finally {
    await rpc.close();
  }
  signal?.throwIfAborted();
}

const handoff = "requires_native_sound";
const instructions =
  "Use the same-host hub-soundgen native extension bridge once with this nonce. Verify the original clip in native Sound before extending. Never resubmit or share private IDs or paths.";
const uncertain = "The native Sound continuation is unconfirmed. Do not submit it again.";
export async function extendSound(input, signal, io = defaults) {
  const { hub, account } = current();
  const plan = extensionPlan(input);
  return performJob(
    "sound",
    input.idempotencyKey,
    fingerprint(plan),
    120000,
    async (nonce) => {
      try {
        const source = sourceFor(hub, plan, account.id, io);
        await io.prepare(hub, nonce);
        await verifyLogin(hub, source, signal, io);
        checkpoint(hub, nonce, {
          extensionPlan: plan,
          sourceNonce: plan.sourceNonce,
          sourceKey: fingerprint(source.id),
          identity: source.identity,
          login: source.login,
          seconds: plan.seconds,
          started: Date.now(),
          state: handoff,
        });
      } catch {
        throw new NotSubmitted("Sound continuation requires the original recording and login.");
      }
      throw new IncompleteJob(handoff, { instructions });
    },
    input,
  );
}

function bridge(hub, nonce, claimed, io) {
  const row = record(hub, nonce);
  const { proof } = row;
  if (
    row.state !== (claimed ? "unknown" : handoff) ||
    !!proof.claimed !== claimed ||
    proof.received ||
    !proof.extensionPlan ||
    row.fingerprint !== fingerprint(proof.extensionPlan) ||
    proof.extensionPlan.sourceNonce !== proof.sourceNonce
  )
    throw Error("This Sound handoff is unavailable or has already been used.");
  if (!claimed) requireNonSpeech(proof);
  const source = sourceFor(hub, proof.extensionPlan, row.accountId, io, claimed);
  if (
    proof.identity !== source.identity ||
    proof.login !== source.login ||
    proof.sourceKey !== fingerprint(source.id)
  )
    throw Error("The original Sound recording or login changed.");
  return { source, proof };
}
function update(hub, nonce, proof, state, result) {
  checkpoint(hub, nonce, proof);
  hub.db
    .prepare("UPDATE job SET state=?,result=?,finished=? WHERE kind='sound' AND nonce=?")
    .run(state, JSON.stringify(result), state === "pending" ? null : Date.now(), nonce);
}

// Local non-terminal bridge only. Never expose this return value as an MCP
// response. The transaction consumes the handoff before any argument leaves.
export async function prepareExtension(hub, nonce, io = defaults) {
  const { source } = bridge(hub, nonce, false, io);
  const signal = hub.stopping.signal;
  return withCliUse(hub, "codex", () =>
    withStableLogin(hub, source.account, () =>
      withAccount(hub, source.account, async () => {
        await verifyLogin(hub, source, signal, io);
        return hub.transaction(() => {
          const { source: verified, proof } = bridge(hub, nonce, false, io);
          if (source.identity !== verified.identity || source.login !== verified.login)
            throw Error("The original Sound login changed.");
          proof.claimed = true;
          proof.state = "unknown";
          proof.started = Date.now();
          update(hub, nonce, proof, "unknown", { error: uncertain });
          const { sourceNonce, caption, ...args } = proof.extensionPlan;
          return {
            sourceTask: verified.id,
            arguments: {
              ...args,
              caption: {
                ...caption,
                description: "No speech, singing or intelligible words. " + caption.description,
              },
              source_state: verified.statePath,
            },
          };
        });
      }),
    ),
  );
}

const extensionLabel =
  "This WAV contains only the extension. Append it to the previous recording for full playback.";
export async function finishExtension(hub, nonce, raw, io) {
  const signal = hub.stopping.signal;
  // Only bind a fresh task from the native receipt. Never save its links or
  // pass them to the downloader. The original account must retrieve its own copy.
  await serialized(hub, "recovery:" + uuid.parse(nonce), signal, () =>
    hub.transaction(() => {
      const { proof, source } = bridge(hub, nonce, true, io ?? defaults);
      proof.received = true;
      const content = Array.isArray(raw?.content)
        ? raw.content.filter((block) => block?.type === "text" && typeof block.text === "string")
        : [];
      // Keep the completion signal without retaining a caller-supplied URI.
      const linked = Array.isArray(raw?.content) && raw.content.some((block) => block?.type === "resource_link");
      const r = receipt({
        content: linked ? [...content, { type: "resource_link" }] : content,
        isError: raw?.isError,
        structuredContent: raw?.structuredContent,
      });
      const blocked = ["moderation_blocked", "content_policy_violation"].includes(r.status);
      const duplicate =
        r.id &&
        hub.db
          .prepare(
            "SELECT 1 FROM recovery WHERE json_valid(details) AND json_extract(details,'$.id')=? LIMIT 1",
          )
          .get(r.id);
      if (
        r.error ||
        r.conflict ||
        !r.id ||
        r.id === source.id ||
        duplicate ||
        !["pending", "completed", "unknown"].includes(r.status)
      ) {
        proof.stopped = true;
        const failed =
          blocked ||
          ["failed", "duration_exceeded", "resource_exhausted", "task_not_found"].includes(r.status);
        proof.state = failed ? "failed" : "unknown";
        return update(hub, nonce, proof, proof.state, {
          error: blocked ? "Sound blocked this clip." : uncertain,
        });
      }
      proof.id = r.id;
      // A hint only. The authenticated lookup must corroborate this task
      // before the exporter may concatenate it with the original recording.
      proof.nativeExtensionClip = content.some((block) =>
        block.text.split(/\r?\n/).some((line) => line.trim().startsWith(extensionLabel)),
      );
      if (r.status === "pending") {
        proof.state = "pending";
        proof.pollAfterSeconds = r.wait;
        proof.nextCheck = Date.now() + r.wait * 1000;
        return update(hub, nonce, proof, "pending", { pollAfterSeconds: r.wait });
      }
      proof.state = "unknown";
      update(hub, nonce, proof, "unknown", { error: uncertain });
    }),
  );
  return soundStatus(hub, { nonce }, signal, io);
}
