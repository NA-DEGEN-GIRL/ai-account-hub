// Runs as a per-job Antigravity PreToolUse hook, never as a global hook.
const fs = require("node:fs");
const path = require("node:path");
let decision = "deny";
try {
  const { toolCall } = JSON.parse(fs.readFileSync(0, "utf8"));
  const { name, args } = toolCall;
  const allowed = JSON.parse(fs.readFileSync(path.join(__dirname, "allowed.json"), "utf8"));
  if (name === "read_file" && Object.keys(args).length === 1 && path.isAbsolute(args.Path)) {
    const file = allowed.find((p) => !path.relative(p, args.Path));
    if (file && !path.relative(file, fs.realpathSync.native(file)) && fs.lstatSync(file).nlink === 1) {
      fs.appendFileSync(path.join(__dirname, "reads.log"), path.basename(file) + "\n", { mode: 0o600 });
      decision = "allow";
    }
  }
} catch {
  /* Always return an explicit policy decision, even for bad input. */
}
process.stdout.write(JSON.stringify({ decision }));
