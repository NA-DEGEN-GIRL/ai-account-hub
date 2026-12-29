import path from "node:path";
import { runCommand } from "../process.js";

// Keep the CLI from discovering parent repositories, user templates or
// global Git settings. Only the private launcher is initialized.
export async function isolateWorkspaceProfile(run, profile) {
  await runCommand("git", ["init", "-q", "--template=", "."], {
    cwd: run,
    env: {
      HOME: profile,
      USERPROFILE: profile,
      XDG_CONFIG_HOME: path.join(profile, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      // Git for Windows cannot open Node’s device path for the null sink.
      GIT_CONFIG_GLOBAL: path.join(profile, "unused-global-gitconfig"),
      META_API_KEY: undefined,
      XAI_API_KEY: undefined,
      GROK_HOME: undefined,
      MUSE_AUTH_PATH: undefined,
    },
  });
}
