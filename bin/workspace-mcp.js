// Internal stdio endpoint for one managed workspace agent. Do not inherit
// the invoking account's login or inject its key into another provider.
import { realpathSync } from "node:fs";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { allowedPath } from "../src/hub/paths.js";
import { main } from "../src/server.js";

const [store, project, home, audit, execution = "sandbox", client] = process.argv.slice(2);
if (![store, project, home, audit].every((s) => s && path.isAbsolute(s)))
  throw Error("Missing Hub project context");
for (const key of Object.keys(process.env)) {
  if (execution === "host" && /^(?:DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/.test(key)) continue;
  if (
    !/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|TERM|COLORTERM|NO_COLOR|USER|USERNAME|LOGNAME|SHELL|TZ|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY)$/i.test(
      key,
    )
  )
    delete process.env[key];
}
process.env.HOME = process.env.USERPROFILE = home;
if (process.platform === "win32") {
  process.env.APPDATA = path.join(home, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  process.env.TEMP = process.env.TMP = path.join(process.env.LOCALAPPDATA, "Temp");
}
if (path.relative(realpathSync.native(project), project)) throw Error("Workspace path changed");
process.chdir(project);
const hub = new Hub(store);
if (hub.workspaceExecution !== execution)
  throw Error("Project execution setting changed. Restart Hub and start a new workspace session.");
const workspace = allowedPath(hub, project, false, true);
await main(hub, { workspace: { cwd: workspace, audit, local: client === "local" } });
