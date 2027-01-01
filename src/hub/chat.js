import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { LlmRouterError, makeNonce, normalizeTimeout, throwIfAborted } from "../runtime.js";
import { normalizeProvider, requestDirFor, resolveEffort, resolveModel } from "../providers.js";
import { trackRequest } from "../history.js";
import { writeResponseFile } from "../core.js";
import { current } from "./context.js";
import { prepareChatInput } from "./chat-files.js";
import { openChatStream } from "./chat-stream.js";
import { openLocalChat } from "./chat-local.js";
import { openReplayChat, usesReplayChat } from "./chat-replay.js";

const IDLE = 15 * 60 * 1000;
const keyOf = (id) => createHash("sha256").update(id).digest("hex");
const unavailable = () =>
  new LlmRouterError(
    "This chat ended, expired, or belongs to another Hub process. No message sent. Start a new chat explicitly.",
    { code: "SESSION_LOST", status: "session_lost", retryable: false },
  );

export const chatFields = {
  sessionId: z
    .string()
    .regex(/^[0-9a-f]{48}$/)
    .optional()
    .describe(
      "Use the private handle returned by llm_chat on this Hub to continue. Omit for a new conversation.",
    ),
  mode: z
    .enum(["chat", "review", "edit"])
    .optional()
    .describe(
      "chat uses the prompt and optional local images or video samples. Local workspace requires chat mode. review reads supplied text files. edit applies exact replacements to editPath only. Fixed per conversation.",
    ),
  files: z
    .array(z.string().min(1))
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Read-only UTF-8 files on the Hub host in caller order. Review or edit only. Send more files in later turns.",
    ),
  editPath: z
    .string()
    .min(1)
    .optional()
    .describe(
      "One existing UTF-8 file on the Hub host to update this turn, required in edit mode. Other files are read-only.",
    ),
  keepAlive: z
    .boolean()
    .optional()
    .describe("Default true on MCP. Set false for a single question or the final turn."),
  action: z
    .enum(["ask", "close"])
    .optional()
    .describe("Close requires sessionId and provider only. Idle chats expire after 15 minutes."),
};

function verify(hub, session, submitted = false) {
  const { id, registration, login } = session;
  if (
    session.closed ||
    hub.registration(id) !== registration ||
    hub.loginRevision(id) !== login ||
    !hub.get(id).enabled
  ) {
    session.stream.close();
    if (submitted)
      throw new LlmRouterError(
        "The turn was submitted, but the session or account changed. Answer withheld. Do not resend automatically.",
        { code: "CHAT_RESULT_WITHHELD", submitted: true, retryable: false, applied: false },
      );
    throw unavailable();
  }
}

// Resolve the opaque handle before account selection. Later turns use the
// pinned route and start options even if the user changed their defaults.
export function bindChat(hub, args) {
  if (args.provider !== "local") args.provider = normalizeProvider(args.provider);
  if (!args.sessionId) {
    if (args.action === "close") throw Error("Closing a chat requires sessionId");
    args.mode ??= args.editPath ? "edit" : args.files ? "review" : "chat";
    return;
  }
  const session = hub.chats.get(keyOf(args.sessionId));
  if (!session) throw unavailable();
  const { policy, id } = session;
  if (
    args.provider !== policy.provider ||
    (args.account && args.account !== id) ||
    (args.mode && args.mode !== policy.mode) ||
    (args.model !== undefined && args.model.trim() !== policy.model) ||
    (args.effort !== undefined && args.effort !== policy.effort)
  )
    throw new LlmRouterError("Provider, account, mode, model and effort are fixed for a conversation.", {
      code: "CHAT_MISMATCH",
    });
  if (session.busy)
    throw new LlmRouterError("The previous turn is still active. Do not resend.", { code: "CHAT_BUSY" });
  if (args.action === "close") {
    if (
      ["files", "images", "markdown", "inputPath", "editPath", "nonce"].some(
        (key) => args[key] !== undefined,
      )
    )
      throw Error("Close does not accept a message or files");
    session.stream.close();
    return { closed: true, provider: args.provider };
  }
  if (
    policy.provider === "local" &&
    ((args.permissions ?? "scoped") !== policy.permissions ||
      args.cwd !== policy.cwd ||
      Boolean(args.hubMedia) !== policy.hubMedia)
  )
    throw new LlmRouterError(
      "Repeat the same local permissions, absolute cwd and any media opt-out on each turn. Start a new chat to change access.",
      { code: "CHAT_MISMATCH" },
    );
  verify(hub, session);
  Object.assign(args, { account: id, ...policy });
}

function start(hub, id, policy, token) {
  const key = keyOf(token);
  if (hub.chats.size >= 16 || [...hub.chats.values()].filter((item) => item.id === id).length >= 6)
    throw new LlmRouterError("Close an idle chat before starting another.", { code: "CHAT_CAPACITY" });
  const session = {
    id,
    registration: hub.registration(id),
    login: hub.loginRevision(id),
    policy,
    busy: true,
  };
  const isLocal = policy.provider === "local";
  const open = isLocal ? openLocalChat : usesReplayChat(policy.provider) ? openReplayChat : openChatStream;
  session.stream = open(hub, policy, () => {
    session.closed = true;
    clearTimeout(session.timer);
    hub.chats.delete(key);
  });
  hub.chats.set(key, session);
  return session;
}

export async function chat(hub, args, { signal }, http, oneShot) {
  const { account } = current();
  const { provider, mode, sessionId, nonce = makeNonce() } = args;
  const local = provider === "local";
  const agent = local && args.permissions === "workspace";
  const localPolicy = local
    ? { permissions: args.permissions ?? "scoped", cwd: args.cwd, hubMedia: Boolean(args.hubMedia) }
    : {};
  const model = local ? account.model : resolveModel(provider, args.model);
  const effort = local
    ? (args.effort ?? account.effort ?? null)
    : resolveEffort(provider, args.effort, model);
  const timeoutMs = normalizeTimeout(args.timeoutMs, 1500000);
  const timeout = AbortSignal.timeout(timeoutMs);
  const active = AbortSignal.any([signal, timeout]);
  const interrupted = () =>
    active.aborted
      ? {
          timedOut: active.reason?.name === "TimeoutError",
          cancelled: active.reason?.name !== "TimeoutError",
        }
      : {};
  const input = await prepareChatInput(hub, args, http, active);
  const keep = !oneShot && args.keepAlive !== false;
  const token = sessionId ?? randomBytes(24).toString("hex");
  const metadata = {
    mode: "chat",
    permissions: agent ? "workspace" : mode,
    inputMode: local
      ? "http"
      : provider === "codex"
        ? "app-server"
        : usesReplayChat(provider)
          ? "replay"
          : "stream-json",
    ...(local ? { imageCount: args.images?.length ?? 0 } : {}),
    provider,
    model,
    effort,
    nonce,
    promptBytes: Buffer.byteLength(input.prompt),
  };
  return trackRequest(requestDirFor(provider, hub.state), metadata, async () => {
    throwIfAborted(active);
    const session = sessionId
      ? hub.chats.get(keyOf(token))
      : start(hub, account.id, { provider, mode, model, effort, ...localPolicy }, token);
    if (!session || session.id !== account.id) throw unavailable();
    if (sessionId) {
      verify(hub, session);
      if (session.busy) throw new LlmRouterError("Chat already in use", { code: "CHAT_BUSY" });
      session.busy = true;
      clearTimeout(session.timer);
    }
    function settle(preserveTimeout = false) {
      if (!keep || (active.aborted && !preserveTimeout)) session.stream.close();
      if (session.closed) return { closed: true };
      session.busy = false;
      session.timer = setTimeout(() => session.stream.close(), IDLE).unref();
      return { sessionId: token, idleTimeoutMs: IDLE };
    }
    let result, saved;
    try {
      result = await session.stream.ask(input.prompt, active, {
        images: args.images,
        mediaPaths: args.mediaPaths,
        replay: input.replay,
        timeoutMs,
        beforeSubmit: () => verify(hub, session),
      });
      throwIfAborted(active);
      verify(hub, session, true);
      // Do not mutate a working file until the raw response is recoverable.
      saved = await writeResponseFile({ provider, stateDir: hub.state, nonce, answer: result.answer });
    } catch (error) {
      const unsent = (local || usesReplayChat(provider)) && sessionId && error.details?.notSubmitted && !active.aborted;
      const interruptedTurn = agent && keep && error.details?.preserveTurn &&
        (!active.aborted || active.reason?.name === "TimeoutError");
      const keepHistory = agent && sessionId && error.details?.preserveHistory && !active.aborted;
      const recover = unsent || interruptedTurn || keepHistory;
      let withheld;
      if (recover) {
        try {
          verify(hub, session, !!(interruptedTurn || keepHistory));
        } catch (pinError) {
          // verify closes a changed session. Do not lose the original
          // receipts, especially a job nonce captured just before timeout.
          withheld = pinError;
        }
      } else session.stream.close();
      const state = recover && !withheld ? settle(interruptedTurn) : { closed: true };
      const { preserveTurn, preserveHistory, ...details } = error.details ?? {};
      throw new LlmRouterError(withheld?.message ?? error.message, {
        ...(agent && result?.toolCalls
          ? { toolCalls: result.toolCalls, deniedTools: result.deniedTools }
          : {}),
        ...details,
        ...withheld?.details,
        ...interrupted(),
        ...state,
        sessionClosed: !!state.closed,
        nonce,
        retryable: false,
      });
    }
    let reply;
    try {
      throwIfAborted(active);
      const verifySubmitted = () => verify(hub, session, true);
      verifySubmitted();
      reply = await input.finish(result.answer, verifySubmitted);
    } catch (error) {
      const state = settle();
      throw new LlmRouterError(error.message, {
        ...(agent && result?.toolCalls
          ? { toolCalls: result.toolCalls, deniedTools: result.deniedTools }
          : {}),
        ...error.details,
        ...interrupted(),
        ...state,
        sessionClosed: !!state.closed,
        nonce,
        applied: false,
        ...(error.details?.code === "CHAT_RESULT_WITHHELD" ? {} : { responsePath: saved.responsePath }),
        retryable: false,
      });
    }
    return {
      ...metadata,
      mode,
      ...result,
      ...reply,
      responsePath: saved.responsePath,
      shell: agent ? (hub.workspaceExecution === "host" ? "host" : "sandboxed") : "denied",
      ...settle(),
    };
  });
}
