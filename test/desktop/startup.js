// Run explicitly on Windows. Uses an isolated data folder, a free loopback port,
// and exactly the same controller the desktop uses during a cold start.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../../", import.meta.url));
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
await new Promise((resolve) => probe.close(resolve));
const home = await mkdtemp(path.join(tmpdir(), "hub-desktop-"));
async function run(action) {
  // As in the desktop client, wait for the controller, not inherited pipes
  // that can stay open for the lifetime of a background service on Windows.
  const controller = spawn(
    "pwsh.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      path.join(project, "scripts/windows.ps1"),
      action,
      "-DataDir",
      home,
      "-Port",
      String(port),
    ],
    { cwd: project, windowsHide: true, stdio: "ignore", timeout: 105000 },
  );
  const [code] = await once(controller, "exit");
  assert.equal(code, 0, action + " failed");
  if (action === "Start") {
    const raw = await readFile(path.join(home, "windows-server.json"), "utf8");
    const record = JSON.parse(raw.replace(/^\uFEFF/, ""));
    assert.equal(record.port, port);
    assert.ok(record.processId > 0);
    return record.processId;
  }
}

try {
  const both = await Promise.allSettled([run("Start"), run("Start")]);
  for (const attempt of both) {
    if (attempt.status === "rejected") throw attempt.reason;
  }
  assert.equal(both[0].value, both[1].value);
  const ui = await fetch("http://127.0.0.1:" + port, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  assert.ok((await ui.text()).includes("<title>AI Account Hub</title>"));
  console.log("Both desktop starts reused one verified local server.");
} finally {
  await run("Stop");
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
