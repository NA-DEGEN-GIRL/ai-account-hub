import { randomUUID } from "node:crypto";
import { LlmRouterError, validateNonce } from "./runtime.js";

const OPTION = "@llm_router_active";

export function parseTurn(value) {
  if (!value) return null;
  const match = /^([a-z]+)\/([A-Za-z0-9_-]{6,96})\/([a-f0-9-]{36})$/.exec(value);
  if (!match) throw new LlmRouterError("Invalid tmux turn record. Inspect the session before continuing.");
  return { provider: match[1], nonce: match[2], token: value };
}

// tmux evaluates and assigns this format in a single set-option command on
// its server. A stale waiter can never clear a newer turn. Use a fresh token
// even when two MCP clients chose exactly the same provider and nonce.
async function compareAndSet(runTmux, sessionName, previous, next, option = OPTION) {
  const target = "=" + sessionName + ":";
  const current = "#{" + option + "}";
  const format = `#{?#{==:${current},${previous}},${next},${current}}`;
  const result = await runTmux([
    "set-option", "-t", target, "-F", option, format, ";",
    "display-message", "-t", target, "-p", current
  ]);
  return result.stdout.trim();
}

// Use runTmux's platform timeout. If the server applied the claim but its
// response was lost, undo only our own token before reporting the failure.
async function claimOption(runTmux, sessionName, previous, token, option) {
  try {
    return await compareAndSet(runTmux, sessionName, previous, token, option);
  } catch (error) {
    await compareAndSet(runTmux, sessionName, token, "", option).catch(() => {});
    throw error;
  }
}

export function busy(sessionName, active) {
  return new LlmRouterError("Session busy. Use llm_tmux_wait for the active request before sending another.", {
    code: "SESSION_BUSY", status: "busy", retryable: true, sessionName,
    activeNonce: active?.nonce ?? null, provider: active?.provider ?? null
  });
}

export async function claimTurn(runTmux, sessionName, provider, nonce) {
  validateNonce(nonce);
  const token = provider + "/" + nonce + "/" + randomUUID();
  const value = await claimOption(runTmux, sessionName, "", token, OPTION);
  if (value !== token) throw busy(sessionName, parseTurn(value));
  return parseTurn(value);
}

export async function releaseTurn(runTmux, sessionName, active) {
  if (!active) return;
  await compareAndSet(runTmux, sessionName, active.token, "");
}

// Several clients can observe the same startup dialog before any turn has
// been sent. Only the holder may move the selection or send confirmation.
export async function claimDialog(runTmux, sessionName) {
  const option = "@llm_router_dialog";
  const token = process.pid + "/" + randomUUID();
  const cas = (from, to) => compareAndSet(runTmux, sessionName, from, to, option);
  const current = await claimOption(runTmux, sessionName, "", token, option);
  if (current !== token) {
    const match = /^(\d+)\/[a-f0-9-]{36}$/.exec(current);
    if (!match) return null;
    try {
      process.kill(Number(match[1]), 0);
      return null;
    } catch (error) {
      if (error.code !== "ESRCH" || await claimOption(runTmux, sessionName, current, token, option) !== token) return null;
    }
  }
  return () => cas(token, "");
}
