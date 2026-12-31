import path from "node:path";
import { randomUUID } from "node:crypto";
import { prepareImage, imageProvider, imageReplay, imageStatus, readChatImages } from "./images.js";
import { pinExtension } from "./sound-extension.js";
import { soundReplay } from "./sound.js";
import { hasJobKey } from "./jobs.js";
import { audioProvider, audioReplay } from "./audio.js";
import { analysisReplay } from "./analysis.js";
import { accountId } from "./store.js";
import { readDefaults } from "./model-defaults.js";
import { modelEfforts } from "./model-catalog.js";
import { agyEffortSuffix, resolveModel, resolveEffort, workspaceProviders } from "../providers.js";
import { automaticVideo, videoReservation } from "../video-jobs.js";
import { museVideoPlan } from "../muse-video.js";
import { grokVideoPlan } from "../grok-video.js";
import { hasSession, normalizeProvider, resolveSessionName, validateSessionName } from "../core.js";
import { withAccount, withHub } from "./context.js";
import { NotSubmitted, route } from "./accounts.js";
import { routeVideo } from "./videos.js";
import { LlmRouterError, normalizeTimeout, throwIfAborted } from "../runtime.js";
import { acquire, pin, pinned, serialized, unpin, withCliUse } from "./locks.js";
import { bindChat } from "./chat.js";
import { scopedInput, checkProject, pathHelp } from "./paths.js";
import { localEffort, resolveLocalModel } from "./local-config.js";
import { sampleVideo } from "./local-video.js";

const direct = new Set([
  "llm_list_providers",
  "llm_requests",
  "llm_write_input",
  "llm_video_status",
  "video_status",
  "analysis_status",
  "sound_status",
  "image_status",
  "hub_accounts",
]);
const media = {
  llm_muse_video: ["muse", "video"],
  llm_grok_video: ["grok", "video"],
  llm_x_search: ["grok", "search"],
  video_understand: ["codex", "analysis"],
  sound_generate: ["codex", "sound"],
  sound_extend: ["codex", "sound"],
};

const purposeSound = (name) => name.startsWith("sound_");
function destination(name, input) {
  if ((name === "llm_headless_ask" || name === "llm_chat") && input.provider === "local") return ["local", "chat"];
  if (name === "audio_understand") return [audioProvider(input.provider), "audio"];
  if (name === "image_generate" || name === "image_edit") return [imageProvider(input.provider), "image"];
  return media[name] || [normalizeProvider(input.provider), "chat"];
}

// A suffixed agy ID is also an explicit effort selection. Only rewrite a
// saved ID, and only if the catalog actually contains that variant.
function launchOptions(hub, provider, input, saved) {
  let model = input.model ?? saved?.model;
  let effort = input.effort;
  const suffix = provider === "antigravity" && agyEffortSuffix(model);
  if (suffix) {
    const implied = suffix[1].toLowerCase();
    if (effort && implied !== effort) {
      const family = model.slice(0, suffix.index);
      if (input.model !== undefined || !modelEfforts(provider, family, hub)?.includes(effort))
        throw Error("effort conflicts with the agy model suffix. Specify a compatible model and effort.");
      model = family + "-" + effort;
    }
    effort ??= implied;
  }
  if (effort === undefined && saved?.effort) {
    // Unknown per-model limits inherit the provider's supported levels, just
    // like the editor. Only a known incompatibility suppresses a saved effort.
    const supported = modelEfforts(provider, model?.trim(), hub);
    if (!supported || supported.includes(saved.effort)) effort = saved.effort;
  }
  return { model, effort };
}

function applyDefaults(hub, name, provider, purpose, args) {
  const defaults = readDefaults(hub, provider);
  const saved = defaults[purpose];
  if (purpose === "image" || purpose === "analysis" || purpose === "audio") {
    // Keep implicit choices separate from caller input for replay and for
    // mixed Images API / login routes. An explicit image model is API-only.
    args.modelDefaults = saved;
    if (purpose === "image" && provider === "codex") args.imageApiModel = defaults.imageApi?.model;
  } else if (name.startsWith("llm_tmux_")) {
    // Resolve only after checking the live pane, under the session lock.
    args.launchDefaults = () => launchOptions(hub, provider, args, saved);
  } else {
    if (purpose === "video" && saved) {
      // Preserve pre-upgrade fingerprints for both keyed and keyless jobs.
      const model = resolveModel(provider, args.model);
      args.videoIdentity = {
        model,
        effort: resolveEffort(provider, args.effort, model),
      };
    }
    Object.assign(args, launchOptions(hub, provider, args, saved));
  }
}

export function managedSchema(name, spec) {
  if (direct.has(name)) return spec;
  return {
    ...spec,
    ...(media[name]?.[1] === "video"
      ? {
          description:
            spec.description +
            " The hub reuses an identical keyless request, including after completion. Use a fresh idempotencyKey only for an intentionally new render.",
        }
      : {}),
    inputSchema: {
      ...spec.inputSchema,
      account: accountId
        .optional()
        .describe(
          name === "video_understand" || purposeSound(name)
            ? "Pin a Codex login call ID from hub_accounts. Omit it to use the configured login order."
            : "Pin a call ID from hub_accounts. Omit it to use the configured route.",
        ),
    },
  };
}
export async function dispatch(hub, name, input, extra, handler, http = false) {
  if (hub.draining) throw Error("Service is stopping. No request submitted.");
  if (name === "video_generate") {
    return routeVideo(
      scopedInput(hub, input, http),
      (provider, args) => {
        const tool = "llm_" + provider + "_video";
        return dispatch(
          hub,
          tool,
          args,
          extra,
          async (scoped, context) => {
            try {
              return await handler({ ...scoped, provider }, context);
            } catch (error) {
              // Only a terminal journal record with proof of non-submission
              // may advance the account order. Never interpret CLI messages.
              if (
                !scoped.replayOnly &&
                !scoped.account &&
                error instanceof LlmRouterError &&
                error.details?.status === "failed_not_submitted" &&
                error.details.retryable &&
                !error.details.cancelled &&
                !error.details.timedOut
              )
                throw new NotSubmitted("Video was not submitted", 0, {
                  cause: error,
                });
              throw error;
            }
          },
          http,
        );
      },
      extra?.signal,
    );
  }
  const paid = name === "image_generate" || name === "image_edit" || media[name]?.[1] === "video";
  const localChat = (name === "llm_headless_ask" || name === "llm_chat") && input.provider === "local";
  const localCheck = name === "hub_accounts" && input.checkLocal === true;
  if (http || !direct.has(name) || name === "sound_status" || localCheck) {
    const signals = [hub.stopping.signal, extra?.signal].filter(Boolean);
    // Cover queued probes and fallback as well as the chat request itself.
    if (localChat && input.timeoutMs !== undefined)
      signals.push(AbortSignal.timeout(normalizeTimeout(input.timeoutMs)));
    extra = { ...extra, signal: AbortSignal.any(signals) };
  }
  // Controllers run outside this process. Make headless work, searches
  // and slow preflight checks visible to their stop/restart guard.
  const release =
    http && (!direct.has(name) || name === "sound_status") ? acquire(hub, "request:" + randomUUID()) : null;
  const run = () => dispatchRequest(hub, name, input, extra, handler, http, paid);
  const guarded = async () => {
    if (direct.has(name)) return run();
    const [provider] = destination(name, input);
    return provider === "local" ? run() : withCliUse(hub, provider, run);
  };
  const request = guarded().then((result) =>
    result?.accountId ? { ...result, accountId: hub.callId(result.accountId) } : result,
  );
  // Let cancelled analysis jobs and local requests finish recording status before closing SQLite.
  if (!http && !paid && name !== "video_understand" && name !== "audio_understand" && !purposeSound(name) && !localChat && !localCheck && name !== "llm_chat") return request;
  hub.activeRequests.add(request);
  try {
    return await request;
  } catch (error) {
    if (localChat && extra.signal.aborted && !error.details?.nonce) {
      if (extra.signal.reason?.name === "TimeoutError")
        throw new LlmRouterError("Local chat timed out", { timedOut: true });
      throwIfAborted(extra.signal);
    }
    throw error;
  } finally {
    hub.activeRequests.delete(request);
    release?.();
  }
}

// A failed client, busy socket or permission error is not evidence of exit.
async function confirmedGone(args) {
  return (await hasSession({ ...args, strict: true }).catch(() => true)) === false;
}

async function dispatchRequest(hub, name, input, extra, handler, http, paid) {
  const chatInput = name === "llm_headless_ask" || name === "llm_chat";
  const local = chatInput && input.provider === "local";
  if (chatInput && !local) {
    if (input.images !== undefined) throw Error(name + " images require provider=local");
    if (
      ["videoPath", "frameCount", "startSeconds", "endSeconds", "hubMedia"].some(
        (k) => input[k] !== undefined,
      ) ||
      (name === "llm_chat" && (input.cwd !== undefined || input.permissions !== undefined))
    )
      throw Error("Video attachments and chat workspace options require provider=local.");
  }
  if (local) {
    if (input.videoPath !== undefined && (!path.isAbsolute(input.videoPath) || input.images))
      throw Error("Use an absolute videoPath and do not combine it with images. " + pathHelp);
    if (!input.videoPath && ["startSeconds", "endSeconds", "frameCount"].some((k) => input[k] !== undefined))
      throw Error("Video sampling options require videoPath.");
    if (input.inputMode !== undefined) throw Error("inputMode is not supported for local chat");
    if (input.permissions !== "workspace" && (input.cwd !== undefined || input.hubMedia !== undefined))
      throw Error("cwd and hubMedia require permissions=workspace for local chat.");
    if (
      input.permissions === "workspace" &&
      (input.files || input.editPath || (input.mode && input.mode !== "chat"))
    )
      throw Error(
        "Local workspace requires chat mode without files or editPath. Use workspace_read and workspace_write.",
      );
  }
  const args = scopedInput(hub, input, http);
  if (input.permissions !== undefined) {
    if (
      !local &&
      (!workspaceProviders.includes(normalizeProvider(input.provider)) ||
        !["llm_headless_ask", "llm_tmux_start", "llm_tmux_send", "llm_tmux_ask"].includes(name))
    )
      throw Error("permissions is only available for managed CLI agents");
    if (input.permissions === "workspace") {
      args.cwd = checkProject(hub, args.cwd && path.isAbsolute(input.cwd) ? args.cwd : null);
      if (input.command !== undefined || input.inputMode === "file" || input.outputMode !== undefined)
        throw Error("Agent workspace uses the built-in launcher and its managed input and output");
      if (name.startsWith("llm_tmux_")) args.inputMode = "paste";
    }
  }
  if (["llm_tmux_start", "llm_tmux_send", "llm_tmux_ask"].includes(name))
    args.allowCustom = !http && process.env.AI_HUB_ALLOW_COMMANDS === "1";
  if (args.account) args.account = hub.resolveId(args.account);
  // Bind sessions, history and the HTTP request to the canonical ID, never a shortcut.
  if (args.provider === "local" && args.model !== undefined) args.model = resolveLocalModel(hub.list(), args.model);
  if (name === "llm_chat") {
    const closed = bindChat(hub, args);
    if (closed) return closed;
  }
  if (
    name === "video_understand" &&
    [input.videoPath, input.comparePath].some((file) => file && !path.isAbsolute(file))
  )
    throw Error("Provide an absolute video path on the MCP host. " + pathHelp);
  const call = () =>
    handler(
      args,
      paid
        ? {
            ...extra,
            signal: undefined,
            sendNotification: async (msg) => {
              if (hub.draining) return;
              try {
                await extra.sendNotification(msg);
              } catch {}
            },
          }
        : extra,
    );
  if (direct.has(name)) return withHub(hub, call);
  const [provider, purpose] = destination(name, args);
  if (provider === "local") {
    if (args.effort != null) args.effort = localEffort.parse(args.effort);
    if (args.hubMedia && (args.videoPath || args.images))
      args.mediaPaths = args.videoPath ? [args.videoPath] : args.images;
    if (args.images) args.images = await readChatImages(args.images, extra.signal);
  } else if (purpose === "sound") {
    const prior = soundReplay(hub, args);
    if (prior) return prior;
    if (name === "sound_extend") pinExtension(hub, args);
  } else if (name !== "llm_chat" || !args.sessionId) applyDefaults(hub, name, provider, purpose, args);
  if (purpose === "image") {
    const prior = imageReplay(hub, await prepareImage(args, name === "image_edit"), args);
    if (prior)
      return {
        ...(await imageStatus(hub, { nonce: prior.nonce })),
        reused: true,
      };
  }
  if (purpose === "audio" && hasJobKey(hub, "analysis", args.idempotencyKey)) {
    const prior = await audioReplay(hub, args);
    if (prior) return prior;
  }
  if (purpose === "analysis" && args.idempotencyKey) {
    const prior = await analysisReplay(hub, args);
    if (prior) return prior;
  }
  if (purpose === "video" && !args.idempotencyKey) {
    const plan = provider === "muse" ? await museVideoPlan(args) : grokVideoPlan(args);
    const { fingerprint, prior } = await withHub(hub, () =>
      automaticVideo(hub.state, provider, plan, {
        account: args.account,
        signal: extra?.signal,
        videoIdentity: args.videoIdentity,
      }),
    );
    if (prior && prior.status !== "failed_not_submitted") return { ...prior, reused: true };
    args.autoFingerprint = fingerprint;
  } else if (purpose === "video") {
    const reservation = await videoReservation(hub.state, args.idempotencyKey);
    if (reservation) {
      args.replayOnly = reservation;
      const previous = await withHub(hub, call);
      if (previous.status !== "failed_not_submitted") return previous;
      delete args.replayOnly;
    }
  }
  const signal = extra?.signal;
  async function invoke(account, session) {
    const grokFallback = !!args.autoVideoIdentity && provider === "grok" && !args.replayOnly;
    return route(hub, { provider, purpose, account, signal, grokFallback, model: args.model }, async (a) => {
      if (
        grokFallback &&
        a.mode === "key" &&
        !hub.routes().some((r) => r.provider === provider && r.purpose === "video" && r.order.includes(a.id))
      )
        throw new LlmRouterError(
          "Automatic fallback to a Grok API key requires an explicit Grok video account order. No Grok request submitted.",
          { code: "FALLBACK_BILLING_DISABLED" },
        );
      if (session) pin(hub, provider, session, a.id);
      try {
        // Wait for a usable local route before copying or decoding a video.
        // FFmpeg runs with Hub's filtered host environment, never a login profile.
        if (provider === "local" && args.videoPath) {
          Object.assign(args, await withHub(hub, () => sampleVideo(hub, args, extra.signal, http)));
          delete args.videoPath;
        }
        const body = await call();
        return { ...body, accountId: body.accountId ?? a.id };
      } catch (e) {
        if (session && !args.sent && (await confirmedGone(args)))
          unpin(hub, provider, session, a.id);
        throw e;
      }
    });
  }
  if (!name.startsWith("llm_tmux_")) return invoke(args.account);
  const session = resolveSessionName(provider, args.sessionName);
  validateSessionName(session);
  const manage = async (unlock) => {
    let bound = pinned(hub, provider, session);
    if (bound && name === "llm_tmux_start") {
      // A reboot may leave only the pin. Only an explicit start can switch
      // accounts, and only after querying the former account's own socket.
      let gone = false;
      try {
        gone = await withAccount(hub, hub.get(bound), () => confirmedGone(args), { localOnly: true });
      } catch {}
      if (gone) {
        unpin(hub, provider, session, bound);
        bound = undefined;
      }
    }
    if (unlock)
      args.onSent = () => {
        args.sent = true;
        unlock();
      };
    if (bound && args.account && bound !== args.account)
      throw Error("Session is pinned to a different account");
    if (["llm_tmux_start", "llm_tmux_send", "llm_tmux_ask"].includes(name)) {
      // Existing sessions never fall through to a fresh account after an error.
      return invoke(bound || args.account, session);
    }
    const id = bound || args.account;
    if (!id) throw Error("No managed session with this name. Start the session first.");
    const a = hub.get(id);
    if (a.provider !== provider) throw Error("Wrong account provider");
    // Only inspection, wait, release and kill reach this point. Let the
    // caller recover a submitted turn even if the account was disabled.
    const inspect = () =>
      withAccount(
        hub,
        a,
        async () => {
          const body = await call();
          if (name === "llm_tmux_kill") {
            if (body !== true && body.killed !== true && !(await confirmedGone(args)))
              throw new LlmRouterError("Could not confirm tmux session termination. Check llm_tmux_status.", {
                code: "TMUX_KILL_UNCONFIRMED",
                status: "unknown",
                provider,
                sessionName: session,
              });
            unpin(hub, provider, session, id);
          }
          return { ...body, accountId: id };
        },
        { localOnly: true },
      );
    return inspect();
  };
  return ["llm_tmux_start", "llm_tmux_send", "llm_tmux_ask", "llm_tmux_kill"].includes(name)
    ? serialized(hub, "session:" + provider + ":" + session, signal, manage)
    : manage();
}
