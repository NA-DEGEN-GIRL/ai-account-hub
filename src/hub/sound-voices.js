import { z } from "zod";
import { current } from "./context.js";
import { fingerprint, IncompleteJob, requestKey, performJob } from "./jobs.js";
import { openSound } from "./sound-rpc.js";
import { saveVoicePreview } from "./sound-files.js";

const list = "sound.list_voices",
  get = "sound.get_voice",
  create = "sound.create_voice";
const ref = z.string().regex(/^v_[a-f0-9]{64}$/);
export const voicesSchema = {
  source: z.enum(["personal", "voicecaster"]).optional(),
  after: z
    .string()
    .regex(/^c_[a-f0-9]{64}$/)
    .optional(),
  voice: ref
    .optional()
    .describe(
      "A Hub voice from this host. Omit source and after. Preview WAVs are available for VoiceCaster only.",
    ),
};
export const createVoiceSchema = {
  name: z.string().trim().min(1).max(80),
  description: z
    .string()
    .trim()
    .min(1)
    .max(1600)
    .describe("A fictional speaker, language, tone and delivery."),
  scriptHint: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe("A separate complete sentence lasting 8–12 seconds in the target language."),
  confirmed: z
    .literal(true)
    .describe("Only after explicit informed permission to keep a new private voice. No delete tool."),
  idempotencyKey: requestKey,
};
export const timedLines = z
  .array(
    z.strictObject({
      text: z.string().trim().min(1).max(6000),
      start: z.number().nonnegative(),
      end: z.number().positive(),
    }),
  )
  .min(1)
  .max(180);
export const speechSchema = {
  voice: ref,
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(1600)
    .describe("Performance, prosody and mic perspective only. No profile, music or sound effects."),
  seconds: z.number().min(0.1).max(180).multipleOf(0.1),
  text: z.string().trim().min(1).max(6000).optional(),
  transcript: timedLines.optional(),
  language: z.string().trim().min(1).max(80).optional(),
  seed: z.number().int().min(0).max(4294967295).optional(),
  idempotencyKey: requestKey,
};
export function speechPlan(input) {
  const { voice, prompt, seconds, text, transcript, language, seed } = z.object(speechSchema).parse(input);
  if (!!text === !!transcript) throw Error("Supply either text or a timed transcript for one voice.");
  const lines = transcript ?? [
    { text, start: 0, end: Math.round((seconds - Math.min(0.4, seconds / 5)) * 1000) / 1000 },
  ];
  let last = 0;
  for (const row of lines) {
    if (row.start < last || row.end <= row.start || row.end > seconds)
      throw Error("Speech must be ordered and timed within the new clip.");
    last = row.end;
  }
  return {
    voice,
    caption: { description: prompt, ...(language && { language }) },
    seconds,
    transcript: lines,
    ...(seed !== undefined && { seed }),
  };
}
export function voicePlan(input) {
  const { description, scriptHint } = z.object(createVoiceSchema).parse(input);
  return { description, script_hint: scriptHint };
}

// Native identifiers are meaningful only inside one authenticated workspace.
// Resolve handles before routing and verify the live identity again on use.
function record(hub, token) {
  const row = hub.db.prepare("SELECT * FROM sound_voice WHERE ref=?").get(token);
  if (!row) throw Error("Unknown Sound reference on this host. List voices in the original workspace.");
  return row;
}
export function pinVoice(hub, args) {
  if (!args.voice && !args.after) return;
  const row = record(hub, args.voice ?? args.after);
  if (args.account && args.account !== row.accountId)
    throw Error("This Sound reference belongs to a different account.");
  args.account = row.accountId;
}
function resolve(hub, account, rpc, token) {
  const row = record(hub, token);
  if (!rpc.identity || rpc.identity !== row.identity || row.accountId !== account.id)
    throw Error("This Sound reference requires the original account and workspace.");
  return row;
}
function save(hub, account, rpc, id, source, name) {
  if (!rpc.identity || typeof id !== "string" || !id.trim() || id.length > 4096)
    throw Error("Invalid Sound reference");
  const token = (source === "cursor" ? "c_" : "v_") + fingerprint([account.id, rpc.identity, id]);
  hub.db
    .prepare(
      "INSERT INTO sound_voice VALUES(?,?,?,?,?,?) ON CONFLICT(ref) DO UPDATE SET name=coalesce(excluded.name,sound_voice.name),source=excluded.source",
    )
    .run(token, account.id, rpc.identity, id, name ?? null, source);
  return token;
}
function data(raw) {
  if (raw?.isError) throw Error("Sound lookup failed");
  if (raw?.structuredContent?.voices || raw?.structuredContent?.voice_id) return raw.structuredContent;
  for (const block of raw?.content ?? [])
    if (block?.type === "text") {
      try {
        const value = JSON.parse(block.text);
        if (value?.voices || value?.voice_id) return value;
      } catch {}
    }
  throw Error("No verified Sound response");
}
async function personal(rpc, after) {
  const out = data(await rpc.call(list, { source: "personal", ...(after && { after }) }));
  if (!Array.isArray(out.voices) || (out.source && out.source !== "personal"))
    throw Error("Invalid personal library");
  return out;
}
function view(hub, account, rpc, item, source) {
  const voice = save(hub, account, rpc, item.voice_id, source);
  const name = record(hub, voice).name ?? item.name;
  return {
    voice,
    ...(typeof name === "string" && { name }),
    ...(typeof item.description === "string" && { description: item.description }),
  };
}
const defaults = { open: openSound, preview: saveVoicePreview };
export async function soundVoices(input, signal, io = defaults) {
  const { hub, account } = current();
  const { voice, source = "personal", after } = z.object(voicesSchema).parse(input);
  if ((voice && (input.source || after)) || (after && source !== "personal"))
    throw Error("Choose one voice preview, the full public catalog or a personal page.");
  let rpc;
  try {
    rpc = await io.open({
      cwd: hub.exchange,
      signal,
      requiredTools: [voice ? get : list, "sound.extend_audio"],
    });
    if (voice) {
      const row = resolve(hub, account, rpc, voice);
      const preview = row.source === "voicecaster";
      const raw = await rpc.call(get, { voice_id: row.providerId, include_preview: preview });
      const item = data(raw);
      if (item.voice_id !== row.providerId) throw Error();
      const previewPath = preview ? await io.preview(hub, voice.slice(2), raw, { signal }) : undefined;
      return {
        ok: true,
        source: row.source,
        ...view(hub, account, rpc, item, row.source),
        ...(previewPath && { previewPath }),
      };
    }
    const page =
      source === "personal"
        ? await personal(rpc, after ? resolve(hub, account, rpc, after).providerId : null)
        : data(await rpc.call(list, { source }));
    if (
      !Array.isArray(page.voices) ||
      new Set(page.voices.map((v) => v.voice_id)).size !== page.voices.length
    )
      throw Error();
    if (
      source === "voicecaster" &&
      (page.source !== source || page.next_after != null || page.total !== page.voices.length)
    )
      throw Error();
    return hub.transaction(() => ({
      ok: true,
      source,
      voices: page.voices.map((item) => view(hub, account, rpc, item, source)),
      total: page.total ?? page.voices.length,
      ...(page.next_after && { nextAfter: save(hub, account, rpc, page.next_after, "cursor") }),
    }));
  } catch {
    throw Error("Sound voice lookup failed. Check the original account, workspace and plugin.");
  } finally {
    try {
      await rpc?.close();
    } catch {}
  }
}
export async function speechArgs(hub, account, rpc, plan) {
  const { voice, ...args } = plan;
  const row = resolve(hub, account, rpc, voice);
  const item = data(await rpc.call(get, { voice_id: row.providerId, include_preview: false }));
  if (item.voice_id !== row.providerId) throw Error("Could not verify the selected voice.");
  return { ...args, voice_id: row.providerId };
}

export async function createSoundVoice(input, signal, io = defaults) {
  const args = voicePlan(input);
  const name = input.name.trim();
  const { hub, account } = current();
  const timeout = 20 * 60000;
  return performJob(
    "sound",
    input.idempotencyKey,
    fingerprint(args),
    timeout,
    async () => {
      let rpc;
      const limit = AbortSignal.timeout(timeout);
      try {
        let before;
        try {
          signal?.throwIfAborted();
          rpc = await io.open({
            cwd: hub.exchange,
            signal: limit,
            requiredTools: [create, list, get, "sound.extend_audio", "sound.get_audio_result"],
          });
          if (!rpc.identity) throw Error();
          before = await personal(rpc);
          signal?.throwIfAborted();
        } catch {
          throw new IncompleteJob("rejected", {
            error: "Sound voice creation was not submitted. Check the selected login and plugin.",
          });
        }
        let id;
        try {
          const raw = await rpc.call(create, args);
          try {
            id = data(raw).voice_id;
          } catch {}
          const marker = id
            ? ""
            : JSON.stringify(raw?.structuredContent ?? {}) +
              (raw?.content ?? [])
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join(" ");
          if (/\b(moderation_blocked|content_policy_violation)\b/i.test(marker))
            throw new IncompleteJob("failed", {
              error: "Sound's content policy prevented saving this voice.",
            });
          if (/\bresource_exhausted\b/i.test(marker))
            throw new IncompleteJob("failed", { error: "Sound is busy or rate limited." });
          if (/\bscript_hint_too_short\b/i.test(marker))
            throw new IncompleteJob("failed", { error: "Sound requires a longer sample sentence." });
        } catch (e) {
          if (e instanceof IncompleteJob) throw e;
        }
        // Never repeat an uncertain save. Reconcile only one unambiguous addition.
        if (!id) {
          try {
            const initialIdentity = rpc.identity;
            try {
              await rpc.close();
            } catch {}
            rpc = await io.open({ cwd: hub.exchange, signal: limit, requiredTools: [list] });
            if (rpc.identity !== initialIdentity) throw Error();
            const after = await personal(rpc);
            const added = after.voices.filter(
              (v) =>
                v.description === args.description && !before.voices.some((p) => p.voice_id === v.voice_id),
            );
            if (!before.next_after && !after.next_after && added.length === 1) id = added[0].voice_id;
          } catch {}
        }
        if (!id)
          throw new IncompleteJob("unknown", {
            error: "Voice save unconfirmed. Check the personal library. Do not create it again.",
          });
        return { voice: save(hub, account, rpc, id, "personal", name), name };
      } finally {
        try {
          await rpc?.close();
        } catch {}
      }
    },
    input,
  );
}
