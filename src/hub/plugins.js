import fs from "node:fs";
import path from "node:path";
import { withAccount } from "./context.js";
import { runCommand } from "../process.js";

// Fast positive check for an installed profile. When a profile lacks any
// evidence of installation, use the CLI's installed-plugin inventory.
export async function hasVideoPlugin(home, cwd, signal) {
  const dir = path.join(home, "plugins", "cache", "openai-curated-remote", "video-tool");
  if (
    fs.existsSync(dir) &&
    fs
      .readdirSync(dir)
      .some((k) => fs.existsSync(path.join(dir, k, "skills", "video-understanding", "SKILL.md")))
  )
    return true;
  try {
    const result = await runCommand("codex", ["plugin", "list", "--json"], {
      cwd,
      signal,
      timeoutMs: 30000,
      killTree: true,
    });
    const obj = JSON.parse(result.stdout);
    const rows = Array.isArray(obj) ? obj : obj.plugins;
    if (!Array.isArray(rows)) return null;
    return rows.some(
      (x) =>
        [x.name, x.id, x.pluginId].some((s) => typeof s === "string" && /^video-tool(?:@|$)/.test(s)) &&
        x.enabled !== false &&
        x.installed !== false,
    );
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
export async function installVideo(hub, a) {
  if (a.provider !== "codex" || a.mode === "key") throw Error("Select a Codex login profile");
  return withAccount(hub, a, async () => {
    const r = await runCommand("codex", ["plugin", "add", "video-tool@openai-curated-remote"], {
      cwd: hub.state,
      allowFailure: true,
      timeoutMs: 120000,
      killTree: true,
    });
    if (r.code !== 0)
      throw Error("Video Understanding installation failed. Check the Codex plugin marketplace and login.");
    return { id: a.id, installed: true };
  });
}
