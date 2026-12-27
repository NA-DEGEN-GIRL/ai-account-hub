import { currentLocalAccount } from "../providers.js";
import { LlmRouterError, throwIfAborted } from "../runtime.js";
import { current } from "./context.js";
import { askLocal } from "./local-chat.js";

// Only text survives a turn. Do not retain or retransmit image bytes on a
// follow-up. The Hub offers no tools and never executes returned tool calls.
export function openLocalChat(hub, policy, onClose) {
  const { account } = current();
  const history = [];
  const stop = new AbortController();
  let size = 0;
  const closed = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    history.length = 0;
    onClose();
  };
  return {
    close: closed,
    async ask(prompt, signal, { images, timeoutMs }) {
      const active = AbortSignal.any([signal, stop.signal]);
      throwIfAborted(active);
      const live = currentLocalAccount(hub, account);
      const userText = prompt + (images?.length ? "\n[Images supplied on this turn only.]" : "");
      if (size + Buffer.byteLength(userText) > 8 * 1024 * 1024)
        throw new LlmRouterError("Local chat history is full. Start a new chat. No message sent.", {
          code: "CHAT_HISTORY_FULL",
          notSubmitted: true,
        });
      const result = await askLocal(
        live,
        {
          prompt,
          images,
          history,
          timeoutMs,
          model: policy.model,
          effort: policy.effort,
          requireStop: true,
        },
        active,
      );
      throwIfAborted(active);
      // The shared post-submission check verifies the registration, login
      // revision (including endpoint changes) and enabled state before use.
      size += Buffer.byteLength(userText) + Buffer.byteLength(result.answer);
      history.push({ role: "user", content: userText }, { role: "assistant", content: result.answer });
      return { ...result, policy: "no_tools_http", deniedToolCalls: 0 };
    },
  };
}
