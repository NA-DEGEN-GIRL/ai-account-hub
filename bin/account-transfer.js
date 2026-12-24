import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Hub, defaultHome, cliProviders } from "../src/hub/store.js";
import {
  frames,
  send,
  messageSchema,
  runDesktop,
  serveTransfer,
  serviceKeyEnvironment,
} from "../src/hub/transfer-ssh.js";
import { TransferError } from "../src/hub/transfer.js";

const [action, pid] = process.argv.slice(2);
const timer = setTimeout(() => process.exit(1), 230000).unref();
process.stdout.on("error", () => process.exit(1));
let hub;
try {
  if (action === "desktop" && process.platform === "win32") {
    const message = messageSchema.parse((await frames(process.stdin).next()).value);
    const saved = JSON.parse(
      readFileSync(path.join(process.env.LOCALAPPDATA, "AI Account Hub", "desktop.json"), "utf8"),
    );
    if (saved.host !== message.host || saved.port !== message.port) throw new TransferError("changed");
    if (!existsSync(path.join(defaultHome(), "hub.sqlite"))) throw new TransferError("changed");
    hub = new Hub();
    await send(process.stdout, await runDesktop(hub, message));
  } else if (action === "receive" && process.platform === "linux" && /^[1-9][0-9]*$/.test(pid)) {
    // Honor custom hub storage and binaries without importing service keys.
    const env = readFileSync("/proc/" + pid + "/environ", "utf8").split("\0");
    // Validate partial model defaults against the running service's inherited
    // choices, even when the SSH shell uses different environment settings.
    const modelSettings = cliProviders.flatMap((id) =>
      ["MODEL", "EFFORT"].map((field) => `LLM_ROUTER_MCP_${id.toUpperCase()}_${field}`),
    );
    for (const name of ["AI_HUB_HOME", "PATH", "AI_HUB_CODEX_MODEL", ...modelSettings]) {
      const entry = env.find((s) => s.startsWith(name + "="));
      if (entry) process.env[name] = entry.slice(name.length + 1);
      else if (name === "PATH") throw Error("Missing service setting");
      else delete process.env[name];
    }
    if (!existsSync(path.join(defaultHome(), "hub.sqlite"))) throw Error("Unknown service");
    hub = new Hub();
    // Only compare the explicitly registered references from the running
    // service. Do not install its secrets in the SSH process environment.
    const keyEnvironment = serviceKeyEnvironment(hub, env);
    // Older desktops use a strict schema and do not request settings metadata.
    await serveTransfer(hub, process.stdin, process.stdout, keyEnvironment, process.argv[4] === "settings-v1");
  } else throw Error("Desktop or server required");
} catch (e) {
  // Diagnostics from SSH, validation and providers may contain private data.
  await send(process.stdout, { error: e instanceof TransferError ? e.message : "failed" });
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  hub?.close();
  process.stdin.destroy();
}
