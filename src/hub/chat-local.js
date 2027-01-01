import { currentLocalAccount } from "../providers.js";
import { LlmRouterError, throwIfAborted } from "../runtime.js";
import { current } from "./context.js";
import { askLocal } from "./local-chat.js";
import { localWorkspace } from "./local-agent.js";

// Keep prose and compact receipts. Do not replay tool arguments, raw tool
// responses, images or reasoning across turns.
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
    async ask(prompt, signal, { images, mediaPaths, timeoutMs, beforeSubmit, replay }) {
      const active = AbortSignal.any([signal, stop.signal]);
      throwIfAborted(active);
      const live = currentLocalAccount(hub, account);
      // An edit's old file snapshot must not become a future edit target.
      const userText =
        (replay?.document
          ? JSON.stringify({ request: replay.request, readOnlyReferences: replay.readOnlyReferences })
          : prompt) + (images?.length ? "\n[Images supplied on this turn only.]" : "");
      const agent = policy.permissions === "workspace";
      if (size + Buffer.byteLength(prompt) > 8 * 1024 * 1024)
        throw new LlmRouterError("Local chat history is full. Start a new chat. No message sent.", {
          code: "CHAT_HISTORY_FULL",
          notSubmitted: true,
        });
      const input = {
        prompt,
        mediaPaths,
        images,
        history,
        timeoutMs,
        model: policy.model,
        effort: policy.effort,
        requireStop: true,
      };
      const remember = (answer, record) => {
        const reply =
          answer +
          (record.incompleteReads?.length
            ? "\n[Unread text in this turn. Check coverage before claiming a full review. " +
              JSON.stringify(record.incompleteReads) +
              "]"
            : "") +
          (record.toolCalls?.length
            ? "\n[Hub execution receipts: " + JSON.stringify(record.toolCalls) + "]"
            : "") +
          (record.skippedTools?.length ? "\n[Not executed: " + record.skippedTools.join(", ") + "]" : "");
        size += Buffer.byteLength(userText) + Buffer.byteLength(reply);
        history.push({ role: "user", content: userText }, { role: "assistant", content: reply });
      };
      let result;
      try {
        result = agent
          ? await localWorkspace(
              hub,
              account,
              {
                ...input,
                beforeSubmit,
                cwd: policy.cwd,
                hubMedia: policy.hubMedia,
                contextTokens: current().account.contextTokens,
              },
              active,
            )
          : await askLocal(live, input, active);
      } catch (error) {
        if (error.details?.preserveTurn && !stop.signal.aborted)
          remember(
            "[Turn timed out. Check pending job status. Do not repeat completed work.]",
            error.details,
          );
        throw error;
      }
      throwIfAborted(active);
      // The shared post-submission check verifies the registration, login
      // revision (including endpoint changes) and enabled state before use.
      remember(result.answer, result);
      return agent ? result : { ...result, policy: "no_tools_http", deniedToolCalls: 0 };
    },
  };
}
