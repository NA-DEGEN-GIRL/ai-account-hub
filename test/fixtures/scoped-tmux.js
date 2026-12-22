// Invoked only inside a disposable systemd user service by service.test.js.
import { Hub } from "../../src/hub/store.js";
import { withAccount } from "../../src/hub/context.js";
import { runTmux } from "../../src/core.js";
const hub = new Hub(process.argv[2]);
try {
  await withAccount(hub, hub.get("scope-test"), async () => {
    await runTmux(["new-session", "-d", "-s", "check", "--", "/usr/bin/cat"]);
  });
} finally {
  hub.close();
}
