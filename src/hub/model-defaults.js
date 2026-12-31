import { z } from "zod";
import { EFFORT_LEVELS, agyEffortSuffix, resolveModel, resolveEffort } from "../providers.js";
import { cliProviders, purposes, supports } from "./store.js";
import {
  agyImageModel,
  agyImageModelPattern,
  analysisModel,
  audioModels,
  imageModelPattern,
  imageModels,
  modelEfforts,
} from "./model-catalog.js";
import { codexModel } from "./codex.js";

const choice = z
  .object({
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().min(1).max(16).optional(),
  })
  .strict();
const update = z
  .object({
    provider: z.enum(cliProviders),
    defaults: z.partialRecord(z.enum([...purposes, "imageApi"]), choice),
    expectedRevision: z.number().int().nonnegative().safe(),
  })
  .strict();

export class SettingsError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function features(provider) {
  // Sound has no selectable language model or reasoning effort.
  const result = purposes.filter(
    (purpose) => purpose !== "sound" && supports({ provider, mode: "profile" }, purpose),
  );
  if (provider === "codex") result.splice(result.indexOf("image") + 1, 0, "imageApi");
  return result;
}

function validate(hub, provider, defaults) {
  const result = {};
  for (const [purpose, entry] of Object.entries(defaults)) {
    if (!features(provider).includes(purpose))
      throw new SettingsError("이 서비스에서 지원하지 않는 기능입니다.");
    const { model, effort } = entry;
    if (!model && !effort) continue;
    if (purpose === "imageApi") {
      if (effort || !imageModelPattern.test(model || ""))
        throw new SettingsError("Images API에서는 버전이 지정된 GPT Image 모델만 선택하세요.");
    } else {
      if (purpose === "audio" && model && model !== audioModels[provider])
        throw new SettingsError("오디오 분석은 해당 공급자의 검증된 모델을 선택하세요.");
      if (purpose === "analysis" && model && model !== analysisModel)
        throw new SettingsError("영상 분석에서 확인된 모델은 GPT-6.3 Astra입니다.");
      if (model) {
        try {
          resolveModel(provider, model);
        } catch {
          throw new SettingsError("모델 ID 형식을 확인하세요.");
        }
        if (provider === "codex" && /^(gpt-image-|chatgpt-image-)/i.test(model))
          throw new SettingsError("GPT Image 모델은 Images API 항목에서 지정하세요.");
        if (provider === "antigravity" && purpose === "image" && !agyImageModelPattern.test(model))
          throw new SettingsError("Nano Banana를 호출할 agy의 Gemini 모델을 선택하세요.");
        const suffix = provider === "antigravity" && agyEffortSuffix(model);
        if (suffix) {
          const variants = modelEfforts(provider, model.slice(0, suffix.index), hub);
          if (variants && !variants.includes(suffix[1].toLowerCase()))
            throw new SettingsError("선택한 모델의 추론 강도를 확인하거나 모델 목록을 갱신하세요.");
        }
      }
      const base = inherited(provider, purpose);
      const selected = model || base.model;
      const implied =
        provider === "antigravity" && model ? agyEffortSuffix(model)?.[1]?.toLowerCase() : undefined;
      const effectiveEffort = effort ?? implied ?? base.effort;
      if (effectiveEffort) {
        try {
          resolveEffort(provider, effectiveEffort, selected);
        } catch {
          throw new SettingsError("선택한 모델과 추론 강도가 맞지 않습니다.");
        }
        const supported = modelEfforts(provider, selected, hub);
        if (
          (supported && !supported.includes(effectiveEffort)) ||
          (["analysis", "audio"].includes(purpose) && effectiveEffort === "minimal")
        )
          throw new SettingsError("선택한 모델에서 지원하는 추론 강도를 선택하세요.");
      }
    }
    result[purpose] = entry;
  }
  return result;
}

function stored(hub, provider) {
  return hub.db.prepare("SELECT settings, revision FROM model_defaults WHERE provider=?").get(provider);
}

export function readDefaults(hub, provider) {
  const row = stored(hub, provider);
  return row ? JSON.parse(row.settings) : {};
}

// Display the same inherited options as the runtime. Support hosts with an
// invalid legacy environment setting by keeping the editor accessible.
function inherited(provider, purpose) {
  if (purpose === "imageApi") return { model: imageModels[0] };
  if (provider === "antigravity" && purpose === "image") return { model: agyImageModel };
  if (purpose === "analysis") return { model: analysisModel };
  if (purpose === "audio") return { model: audioModels[provider], effort: "medium" };
  if (purpose === "image") return { model: codexModel() };
  try {
    const model = resolveModel(provider);
    return {
      model: model || undefined,
      effort: resolveEffort(provider, undefined, model) || undefined,
    };
  } catch {
    return {};
  }
}
export function readSettings(hub, provider) {
  z.enum(cliProviders).parse(provider);
  const row = stored(hub, provider);
  return {
    provider,
    revision: row?.revision ?? 0,
    defaults: row ? JSON.parse(row.settings) : {},
    features: features(provider).map((purpose) => ({
      purpose,
      inherited: inherited(provider, purpose),
      efforts:
        purpose === "imageApi"
          ? []
          : purpose === "audio"
            ? (modelEfforts(provider, audioModels[provider], hub) ?? EFFORT_LEVELS[provider])
                .filter((e) => e !== "minimal" && EFFORT_LEVELS[provider].includes(e))
            : EFFORT_LEVELS[provider].filter((e) => purpose !== "analysis" || e !== "minimal"),
    })),
  };
}

export function saveDefaults(hub, input) {
  const { provider, defaults, expectedRevision } = update.parse(input);
  return hub.transaction(() => {
    if ((stored(hub, provider)?.revision ?? 0) !== expectedRevision)
      throw new SettingsError("다른 창에서 설정을 변경했습니다. 최신 설정을 다시 불러오세요.", 409);
    const normalized = validate(hub, provider, defaults);
    hub.db
      .prepare(
        "INSERT INTO model_defaults(provider,revision,settings) VALUES(?,?,?) " +
          "ON CONFLICT(provider) DO UPDATE SET revision=excluded.revision, settings=excluded.settings",
      )
      .run(provider, expectedRevision + 1, JSON.stringify(normalized));
    return readSettings(hub, provider);
  });
}
