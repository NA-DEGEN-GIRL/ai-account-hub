// Own the pane so structured permission denials survive a wait, disconnect
// or reattach. The CLI's conversation identifier stays in this process.
import { createInterface } from "node:readline";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { workspaceTurn, workspaceOutcome } from "../src/hub/workspace-agent.js";
import { removeAgentDirectory } from "../src/hub/workspace-lifecycle.js";
import { getRequest } from "../src/history.js";
import { atomicWrite, validateNonce, safeFilePart } from "../src/runtime.js";
import { providerConfig } from "../src/providers.js";
import { terminateChildren } from "../src/process.js";

const config = JSON.parse(Buffer.from(process.argv[2], "base64url").toString());
const { provider, sessionName, home } = config;
const dir = path.join(home, "state", "requests", provider);
const prefix = providerConfig(provider).envName + "_TMUX_";
const conversation = {};
let retired = false;
const cleanup = async () => {
  if (!conversation.base) return true;
  if (!(await removeAgentDirectory(conversation.base))) return false;
  delete conversation.base;
  return true;
};
const stop = async () => {
  terminateChildren();
  await cleanup();
  process.exit(0);
};
for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"]) process.once(sig, stop);
const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
console.log("Account Hub workspace ready");
for await (const line of input) {
  if (line.trim() === "#hub-close") {
    retired = true;
    console.log((await cleanup()) ? "Hub workspace cleaned" : "Hub workspace cleanup pending");
    continue;
  }
  const nonce = /^hub-turn ([\w-]{6,96})$/.exec(line.trim())?.[1];
  if (!nonce) continue;
  validateNonce(nonce);
  const file = path.join(dir, safeFilePart(nonce));
  const meta = await getRequest(dir, nonce);
  if (
    meta?.provider !== provider ||
    meta.sessionName !== sessionName ||
    meta.permissions !== "workspace" ||
    meta.status !== "running"
  )
    continue;
  // A second Enter or paste can never resubmit a paid request.
  try {
    await writeFile(file + ".workspace.started", "", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code === "EEXIST") continue;
    throw e;
  }
  console.log(prefix + "STARTED:" + nonce);
  const heartbeat = setInterval(() => console.log("Working " + new Date().toISOString()), 15000);
  let answer, outcome;
  try {
    if (retired) throw Error("Session unavailable");
    const prompt = await readFile(file + ".prompt.md", "utf8");
    const run = await workspaceTurn({ ...config, conversation, prompt, timeoutMs: 1500000 });
    outcome = workspaceOutcome(run);
    answer = run.stdout || outcome.error;
    if (!conversation.id || run.sessionLost || run.timedOut || run.cancelled || run.code !== 0)
      retired = true;
  } catch {
    retired = true;
    answer = "Workspace agent stopped. Inspect the last request and start a new session.";
    outcome = { status: "failed", success: false, ok: false, error: answer };
  } finally {
    clearInterval(heartbeat);
    if (retired && !(await cleanup())) outcome.cleanupPending = true;
  }
  await atomicWrite(file + ".workspace.json", JSON.stringify(outcome));
  await atomicWrite(file + ".answer.md", answer || "No answer returned.");
  console.log("Reply saved");
  console.log(prefix + "DONE:" + nonce);
  console.log("Account Hub workspace ready");
}
await cleanup();
