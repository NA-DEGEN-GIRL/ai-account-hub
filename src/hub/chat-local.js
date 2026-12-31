import { currentLocalAccount } from "../providers.js";
import { LlmRouterError, throwIfAborted } from "../runtime.js";
import { current } from "./context.js";
import { askLocal } from "./local-chat.js";
import { localWorkspace } from "./local-agent.js";
import { describeVideo } from "./local-video.js";

// Keep prose and compact receipts. Do not replay tool arguments, raw tool
// responses, frames or reasoning across turns.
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
    async ask(prompt, signal, { images, videoInput, mediaPaths, timeoutMs, beforeSubmit }) {
      const active = AbortSignal.any([signal, stop.signal]);
      throwIfAborted(active);
      const live = currentLocalAccount(hub, account);
      const userText =
        prompt +
        (videoInput
          ? "\n[Video samples without sound supplied on this turn only.]"
          : images?.length
            ? "\n[Images supplied on this turn only.]"
            : "");
      const agent = policy.permissions === "workspace";
      if (size + Buffer.byteLength(userText) > 8 * 1024 * 1024)
        throw new LlmRouterError("Local chat history is full. Start a new chat. No message sent.", {
          code: "CHAT_HISTORY_FULL",
          notSubmitted: true,
        });
      const input = {
        prompt: describeVideo(prompt, videoInput, mediaPaths),
        images,
        history,
        timeoutMs,
        model: policy.model,
        effort: policy.effort,
        requireStop: true,
      };
      const result = agent
        ? await localWorkspace(
            hub,
            account,
            { ...input, beforeSubmit, cwd: policy.cwd, hubMedia: policy.hubMedia },
            active,
          )
        : await askLocal(live, input, active);
      throwIfAborted(active);
      // The shared post-submission check verifies the registration, login
      // revision (including endpoint changes) and enabled state before use.
      const reply =
        result.answer +
        (result.toolCalls?.length
          ? "\n[Hub execution receipts: " + JSON.stringify(result.toolCalls) + "]"
          : "");
      size += Buffer.byteLength(userText) + Buffer.byteLength(reply);
      history.push({ role: "user", content: userText }, { role: "assistant", content: reply });
      return agent ? result : { ...result, policy: "no_tools_http", deniedToolCalls: 0 };
    },
  };
}
