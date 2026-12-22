#!/usr/bin/env node
import { unlinkSync } from "node:fs";
import path from "node:path";
import { refreshLimits } from "../src/hub/limits.js";
import { installVideo } from "../src/hub/plugins.js";
import { parseArgs } from "node:util";
import { Hub } from "../src/hub/store.js";
import { probe, adopt } from "../src/hub/accounts.js";
import { changeLogin } from "../src/hub/auth.js";
import { listen, serviceToken } from "../src/hub/web.js";
import { terminateChildren } from "../src/process.js";

const usage =
  "ai-account-hub [--home DIR] init [--adopt] | accounts | add PROVIDER ID [--system | --key-ref HUB_KEY_NAME] [--priority N] | login ID [--device] | relogin ID [--device] | logout ID | probe [ID] | limits ID | enable-video ID | enable ID | disable ID | priority ID N | route PROVIDER PURPOSE [ID ...] | status | web [--port 4765] | token [admin|mcp] | call TOOL < input.json | mcp | serve";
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
  let running = false;
  try {
    switch (cmd) {
      case "init":
        if (v.adopt) adopt(h);
        print({ home: h.home, accounts: h.list() });
        break;
      case "add":
        if (v.system && v["key-ref"]) throw Error("Choose one account mode");
        print({
          ...h.add({
            provider: first,
            id: second,
            mode: v.system ? "system" : v["key-ref"] ? "key" : "profile",
            keyRef: v["key-ref"],
            priority: Number(v.priority ?? 100),
          }),
          defaultBilling: h.defaultBilling(first),
        });
        break;
      case "accounts":
        print(h.list());
        break;
      case "status":
        print(h.snapshot());
        break;
      case "enable":
      case "disable":
        print(h.update(first, { enabled: cmd === "enable" }));
        break;
      case "priority":
        print(h.update(first, { priority: Number(second) }));
        break;
      case "route":
        print(h.setRoute({ provider: first, purpose: second, order: rest }));
        break;
      case "limits":
        print(await refreshLimits(h, h.get(first)));
        break;
      case "enable-video":
        print(await installVideo(h, h.get(first)));
        break;
      case "login":
      case "relogin":
      case "logout": {
        const cancel = () => h.stopping.abort();
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
        for (const signal of signals) process.once(signal, cancel);
        try {
          print({
            id: first,
            status: await changeLogin(h, h.get(first), cmd, { interactive: true, device: v.device }),
          });
        } finally {
          for (const signal of signals) process.off(signal, cancel);
        }
        break;
      }
      case "probe":
        print(
          await Promise.all(
            (first ? [h.get(first)] : h.list()).map(async (a) => ({ id: a.id, status: await probe(h, a) })),
          ),
        );
        break;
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
  console.error(
    e.name === "ZodError" ? "Invalid input. Check account ID, provider, mode and priority." : e.message,
  );
  process.exitCode = 1;
});
