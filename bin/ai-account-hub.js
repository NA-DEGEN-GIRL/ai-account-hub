#!/usr/bin/env node
import { unlinkSync } from "node:fs";
import path from "node:path";
import { refreshLimits } from "../src/hub/limits.js";
import { installVideo } from "../src/hub/plugins.js";
import { parseArgs } from "node:util";
import { Hub } from "../src/hub/store.js";
import { callIdView } from "../src/hub/call-id-view.js";
import { probe, adopt } from "../src/hub/accounts.js";
import { BusyError } from "../src/hub/locks.js";
import { changeLogin } from "../src/hub/auth.js";
import { listen, serviceToken } from "../src/hub/web.js";
import { terminateChildren } from "../src/process.js";

const usage =
  "ai-account-hub [--home DIR] init [--adopt] | accounts | add PROVIDER ID [--system | --key-ref HUB_KEY_NAME] [--priority N] | add local ID --base-url URL --model MODEL_ID [--model-alias NAME] [--effort LEVEL] [--priority N] | login ID [--device] | relogin ID [--device] | logout ID | probe [ID] | limits ID | enable-video ID | enable ID | disable ID | priority ID N | route PROVIDER PURPOSE [ID ...] | workspace-execution [host|sandbox] | status | web [--port 4765] | token [admin|mcp] | call TOOL < input.json | mcp | serve";
const print = (data) => console.log(JSON.stringify(data, null, 2));
async function start() {
  const {
    values: v,
    positionals: [cmd, ...args],
  } = parseArgs({
    allowPositionals: true,
    options: {
      home: { type: "string" },
      adopt: { type: "boolean" },
      system: { type: "boolean" },
      "key-ref": { type: "string" },
      "base-url": { type: "string" },
      model: { type: "string" },
      "model-alias": { type: "string" },
      effort: { type: "string" },
      priority: { type: "string" },
      device: { type: "boolean" },
      port: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (v.help || !cmd) {
    console.log(usage);
    return;
  }
  const h = new Hub(v.home);
  const [first, second, ...rest] = args;
  const account = () => h.get(h.resolveId(first));
  let running = false;
  try {
    switch (cmd) {
      case "init":
        if (v.adopt) adopt(h);
        print({ home: h.home, accounts: h.list().map(callIdView(h).account) });
        break;
      case "add":
        if (v.system && v["key-ref"]) throw Error("Choose one account mode");
        if (first === "local") {
          if (v.system || v["key-ref"] !== undefined || !v["base-url"] || !v.model)
            throw Error("Use add local ID --base-url URL --model MODEL_ID without login or key options");
        } else if (v["base-url"] !== undefined || v.model !== undefined || v.effort !== undefined || v["model-alias"] !== undefined) {
          throw Error("--base-url, --model, --model-alias and --effort are only supported for local accounts");
        }
        print({
          ...h.add({
            provider: first,
            id: second,
            mode: first === "local" ? "local" : v.system ? "system" : v["key-ref"] ? "key" : "profile",
            ...(first === "local" ? { baseUrl: v["base-url"], model: v.model, modelAlias: v["model-alias"], effort: v.effort } : {}),
            keyRef: v["key-ref"],
            priority: Number(v.priority ?? 100),
          }),
          defaultBilling: h.defaultBilling(first),
          // Explicit exclusions survive account deletion. Show them alongside
          // the default billing group so users can reset an empty order.
          excludedPurposes: h.routes().filter((r) => r.provider === first && !r.order.length).map((r) => r.purpose),
        });
        break;
      case "accounts":
        print(h.list().map(callIdView(h).account));
        break;
      case "workspace-execution":
        if (args.length > 1) throw Error("Use workspace-execution [host|sandbox]");
        if (first !== undefined) h.setWorkspaceExecution(first);
        print({ workspaceExecution: h.readWorkspaceExecution(), ...(first ? { restartServices: true } : {}) });
        break;
      case "status": {
        const data = h.snapshot();
        const view = callIdView(h);
        print({
          ...data,
          accounts: data.accounts.map(view.account),
          routes: data.routes.map(view.route),
          jobs: data.jobs.map(view.record),
          stats: data.stats.map(view.record),
          recent: data.recent.map(view.record),
        });
        break;
      }
      case "enable":
      case "disable":
        print(callIdView(h).account(h.update(h.resolveId(first), { enabled: cmd === "enable" })));
        break;
      case "priority":
        print(callIdView(h).account(h.update(h.resolveId(first), { priority: Number(second) })));
        break;
      case "route": {
        const order = rest.map((id) => h.resolveId(id));
        print(callIdView(h).route(h.setRoute({ provider: first, purpose: second, order })));
        break;
      }
      case "limits":
        print(await refreshLimits(h, account()));
        break;
      case "enable-video": {
        const result = await installVideo(h, account());
        print(callIdView(h).account(result));
        break;
      }
      case "login":
      case "relogin":
      case "logout": {
        const cancel = () => h.stopping.abort();
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
        for (const signal of signals) process.once(signal, cancel);
        try {
          const a = account();
          const status = await changeLogin(h, a, cmd, { interactive: true, device: v.device });
          print({ id: h.callId(a.id), status });
        } finally {
          for (const signal of signals) process.off(signal, cancel);
        }
        break;
      }
      case "probe": {
        const results = await Promise.all(
          (first ? [account()] : h.list()).map(async (a) => {
            try {
              return { id: a.id, status: await probe(h, a) };
            } catch (error) {
              if (first) throw error;
              return { id: a.id, status: error instanceof BusyError ? "busy" : "probe-error" };
            }
          }),
        );
        print(results.map(callIdView(h).account));
        break;
      }
      case "token":
        if (first && !["admin", "mcp"].includes(first)) throw Error("Expected admin or mcp");
        console.log(serviceToken(h, first));
        break;
      case "web":
      case "serve": {
        const port = Number(v.port ?? 4765);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid port");
        const mcp = cmd === "serve" ? (await import("../src/hub/mcp.js")).httpHandler(h) : undefined;
        const server = await listen(h, port, { mcp });
        const retention = mcp ? (await import("../src/server.js")).startRetention(h) : undefined;
        console.error("AI Account Hub http://127.0.0.1:" + server.address().port + "/");
        let control;
        const stop = async () => {
          if (h.draining) return;
          h.draining = true;
          h.stopping.abort();
          clearInterval(control);
          clearInterval(retention);
          const closed = new Promise((resolve) => server.close(resolve));
          // A disconnected HTTP client can still have a paid job committing.
          await Promise.allSettled([...h.activeRequests]);
          terminateChildren();
          await closed;
          h.close();
        };
        // Windows has no POSIX signal delivery. The launcher writes a
        // per-instance stop request in the owner's private state directory.
        const instance = process.env.AI_HUB_WINDOWS_INSTANCE;
        if (process.platform === "win32" && /^[a-f0-9]{32}$/.test(instance || "")) {
          const request = path.join(h.home, ".stop-" + instance);
          control = setInterval(() => {
            try {
              unlinkSync(request);
            } catch {
              return;
            }
            void stop();
          }, 1000).unref();
        }
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.once("SIGHUP", stop);
        running = true;
        break;
      }
      case "sound-bridge": {
        if (Object.keys(v).some((key) => key !== "home")) throw Error("Unexpected bridge option");
        const { runSoundBridge } = await import("../src/hub/sound-bridge-cli.js");
        await runSoundBridge(h, args);
        break;
      }
      case "call": {
        const { invoke, jsonInput } = await import("../src/hub/invoke.js");
        const interrupt = () => {
          terminateChildren();
          process.exit(130);
        };
        for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, interrupt);
        try {
          print(await invoke(h, first, await jsonInput()));
        } finally {
          for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(sig, interrupt);
        }
        break;
      }
      case "mcp":
        await (await import("../src/server.js")).main(h);
        running = true;
        break;
      default:
        throw Error(usage);
    }
  } finally {
    if (!running) h.close();
  }
}
start().catch((e) => {
  // Even failures during option parsing or opening the state directory must
  // not echo a private bridge parameter or local path.
  if (process.argv.slice(2).includes("sound-bridge")) {
    console.error("Sound bridge operation failed.");
    process.exitCode = 1;
    return;
  }
  console.error(
    e.name === "ZodError" ? "Invalid input. Check account ID, provider, mode and priority." : e.message,
  );
  process.exitCode = 1;
});
