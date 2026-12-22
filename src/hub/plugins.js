import fs from "node:fs";
import path from "node:path";
import { withStableLogin } from "./locks.js";
import { withAccount } from "./context.js";
import { runCommand } from "../process.js";
import { codexProbe } from "./app-server.js";

// A cached skill can remain on disk after the user disables the plugin.
// Prefer the local app-server inventory over a marketplace network refresh.
export function videoPluginStatus(inventory) {
  const marketplaces = inventory?.marketplaces;
  let rows;
  if (Array.isArray(marketplaces)) {
    if (marketplaces.some((m) => !Array.isArray(m?.plugins))) return null;
    rows = marketplaces.flatMap((m) => m.plugins);
  } else {
    rows = Array.isArray(inventory) ? inventory : (inventory?.installed ?? inventory?.plugins);
  }
  if (!Array.isArray(rows)) return null;
  const matches = rows.filter((p) =>
    [p?.name, p?.id, p?.pluginId].some((id) => typeof id === "string" && /^video-tool(?:@|$)/.test(id)),
  );
  if (matches.length)
    return matches.some(
      (p) =>
        p.enabled !== false &&
        p.installed !== false &&
        p.availability !== "DISABLED_BY_ADMIN" &&
        !p.disabledReason,
    );
  if (inventory?.marketplaceLoadErrors?.length) return null;
  if (rows.some((p) => ![p?.name, p?.id, p?.pluginId].some((id) => typeof id === "string"))) return null;
  return false;
}
export function cachedVideoPlugin(home) {
  if (typeof home !== "string" || !home) return false;
  try {
    const dir = path.join(home, "plugins", "cache", "openai-curated-remote", "video-tool");
    return fs
      .readdirSync(dir)
      .some((k) => fs.existsSync(path.join(dir, k, "skills", "video-understanding", "SKILL.md")));
  } catch {
    return false;
  }
}
export async function hasVideoPlugin(home, cwd, signal, readInventory = codexProbe) {
  try {
    const known = videoPluginStatus(await readInventory(cwd, "plugin/installed", signal));
    if (known !== null) return known;
  } catch {
    signal?.throwIfAborted();
  }
  // Older CLIs may lack plugin/installed. Lack of a response alone is not
  // proof of absence. A completed video_view call is still required.
  if (cachedVideoPlugin(home)) return true;
  try {
    const result = await runCommand("codex", ["plugin", "list", "--json"], {
      cwd,
      signal,
      timeoutMs: 30000,
      killTree: true,
    });
    return videoPluginStatus(JSON.parse(result.stdout));
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
export async function installVideo(hub, a) {
  if (a.provider !== "codex" || a.mode === "key") throw Error("Select a Codex login profile");
  return withStableLogin(hub, a, () =>
    withAccount(hub, a, async () => {
      const r = await runCommand("codex", ["plugin", "add", "video-tool@openai-curated-remote"], {
        cwd: hub.state,
        allowFailure: true,
        timeoutMs: 120000,
        killTree: true,
      });
      if (r.code !== 0)
        throw Error("Video Understanding installation failed. Check the Codex plugin marketplace and login.");
      return { id: a.id, installed: true };
    }),
  );
}
