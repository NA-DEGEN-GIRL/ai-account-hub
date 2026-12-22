import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { childEnv, findExecutable, resolveSpawn, killProcessTree } from "../process.js";

// The calling account owns the environment. No RPC transcript or login tokens
// are written to disk. Only allow the two read-only probes used by routing.
export function codexProbe(cwd, method, signal) {
  const plugins = method === "plugin/installed";
  if (!plugins && method !== "account/rateLimits/read") throw Error("Unknown Codex probe");
  const params = plugins ? {} : { excludeResetCreditDetails: true };
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const env = childEnv();
    if (!findExecutable("codex", env)) throw Error("Codex CLI missing");
    const launch = resolveSpawn("codex", ["app-server", "--listen", "stdio://"], env);
    const group = process.platform !== "win32";
    const child = spawn(launch.command, launch.args, {
      cwd,
      env,
      detached: group,
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    const cancel = () => finish();
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      const complete = () => {
        if (value !== undefined) resolve(value);
        else reject(signal?.reason ?? Error("Codex account information unavailable"));
      };
      if (!child.pid || child.exitCode !== null || child.signalCode) return complete();
      // taskkill runs asynchronously on Windows. Returning while it is still
      // pending leaves a locked working directory and overlaps the next probe.
      const onClosed = () => {
        clearTimeout(bound);
        child.off("close", onClosed);
        complete();
      };
      const bound = setTimeout(onClosed, 3000);
      child.once("close", onClosed);
      child.stdin.end();
      killProcessTree(child, group);
    };
    const timer = setTimeout(cancel, plugins ? 10000 : 20000);
    signal?.addEventListener("abort", cancel, { once: true });
    child.on("error", cancel);
    child.on("close", cancel);
    child.stdin.on("error", cancel);
    child.stdout.on("error", cancel);
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", cancel);
    lines.on("line", (line) => {
      if (settled) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message?.method) return;
      if (message?.id === 1) {
        if (message.error) return finish();
        send({ method: "initialized" });
        send({ id: 2, method, params });
      }
      if (message?.id === 2) finish(message.error ? undefined : message.result);
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "ai_account_hub", title: "AI Account Hub", version: "0.5.1" } },
    });
  });
}
