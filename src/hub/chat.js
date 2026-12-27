import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { LlmRouterError, makeNonce, normalizeTimeout, throwIfAborted } from "../runtime.js";
import { normalizeProvider, requestDirFor, resolveEffort, resolveModel } from "../providers.js";
import { trackRequest } from "../history.js";
import { writeResponseFile } from "../core.js";
import { current } from "./context.js";
import { prepareChatInput } from "./chat-files.js";
import { openChatStream } from "./chat-stream.js";

const IDLE = 15 * 60 * 1000;
const keyOf = (id) => createHash("sha256").update(id).digest("hex");
const unavailable = () =>
  new LlmRouterError(
    "This chat ended, expired, or belongs to another Hub process. No message sent. Start a new chat explicitly.",
    { code: "SESSION_LOST", status: "session_lost", retryable: false },
  );

export const chatFields = {
  provider: z.enum(["claude", "antigravity", "gemini", "agy", "google"]),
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
      "chat uses only the prompt. review reads supplied text files. edit applies exact replacements to editPath only. Fixed per conversation.",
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

function revision(hub, id) {
  return hub.db.prepare("SELECT revision FROM login_revision WHERE accountId=?").get(id)?.revision ?? 0;
}

function verify(hub, session) {
  const { id, registration, login } = session;
  if (
    session.closed ||
    hub.registration(id) !== registration ||
    revision(hub, id) !== login ||
    !hub.get(id).enabled
  ) {
    session.stream.close();
    throw unavailable();
  }
}

// Resolve the opaque handle before account selection. Later turns use the
// pinned route and start options even if the user changed their defaults.
export function bindChat(hub, args) {
  args.provider = normalizeProvider(args.provider);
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
    if (["files", "markdown", "inputPath", "editPath", "nonce"].some((key) => args[key] !== undefined))
      throw Error("Close does not accept a message or files");
    session.stream.close();
    return { closed: true, provider: args.provider };
  }
  verify(hub, session);
  Object.assign(args, { account: id, ...policy });
}

function start(hub, id, policy, token) {
  const key = keyOf(token);
  if (hub.chats.size >= 16 || [...hub.chats.values()].filter((item) => item.id === id).length >= 6)
    throw new LlmRouterError("Close an idle chat before starting another.", { code: "CHAT_CAPACITY" });
  const session = { id, registration: hub.registration(id), login: revision(hub, id), policy, busy: true };
  session.stream = openChatStream(hub, policy, () => {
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
  const model = resolveModel(provider, args.model);
  const effort = resolveEffort(provider, args.effort, model);
  const timeout = AbortSignal.timeout(normalizeTimeout(args.timeoutMs, 1500000));
  const active = AbortSignal.any([signal, timeout]);
  const input = await prepareChatInput(hub, args, http, active);
  const keep = !oneShot && args.keepAlive !== false;
  const token = sessionId ?? randomBytes(24).toString("hex");
  const metadata = {
    mode: "chat",
    permissions: mode,
    inputMode: "stream-json",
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
      : start(hub, account.id, { provider, mode, model, effort }, token);
    if (!session || session.id !== account.id) throw unavailable();
    if (sessionId) {
      verify(hub, session);
      if (session.busy) throw new LlmRouterError("Chat already in use", { code: "CHAT_BUSY" });
      session.busy = true;
      clearTimeout(session.timer);
    }
    function settle() {
      if (!keep || active.aborted) session.stream.close();
      if (session.closed) return { closed: true };
      session.busy = false;
      session.timer = setTimeout(() => session.stream.close(), IDLE).unref();
      return { sessionId: token, idleTimeoutMs: IDLE };
    }
    let result, saved;
    try {
      result = await session.stream.ask(input.prompt, active);
      throwIfAborted(active);
      verify(hub, session);
      // Do not mutate a working file until the raw response is recoverable.
      saved = await writeResponseFile({ provider, stateDir: hub.state, nonce, answer: result.answer });
    } catch (error) {
      session.stream.close();
      throw new LlmRouterError(error.message, {
        ...error.details,
        sessionClosed: true,
        nonce,
        retryable: false,
      });
    }
    let reply;
    try {
      throwIfAborted(active);
      reply = await input.finish(result.answer);
    } catch (error) {
      const state = settle();
      throw new LlmRouterError(error.message, {
        ...error.details,
        ...state,
        sessionClosed: !!state.closed,
        nonce,
        applied: false,
        responsePath: saved.responsePath,
        retryable: false,
      });
    }
    return {
      ...metadata,
      mode,
      ...result,
      ...reply,
      responsePath: saved.responsePath,
      shell: "denied",
      policy: provider === "claude" ? "tools_disabled" : "permission_deny",
      ...settle(),
    };
  });
}
