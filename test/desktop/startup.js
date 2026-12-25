// Run explicitly on Windows. Uses an isolated data folder, a free loopback port,
// and exactly the same controller the desktop uses during a cold start.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = fileURLToPath(new URL("../../", import.meta.url));
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
await new Promise((resolve) => probe.close(resolve));
const sandbox = await mkdtemp(path.join(tmpdir(), "hub desktop-"));
const home = path.join(sandbox, "테스트 데이터");
const file = path.join(home, "windows-server.json");
const install = path.join(sandbox, "허브 설치");
const script = path.join(install, "scripts/windows.ps1");
const cli = path.join(install, "bin/ai-account-hub.js");
const modern = "pwsh.exe";
const legacy = "powershell.exe";
async function invoke(shell, args, expectFailure = false) {
  // As in the desktop client, wait for the controller, not inherited pipes
  // that can stay open for the lifetime of a background service on Windows.
  const controller = spawn(
    shell,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", ...args],
    {
      cwd: project,
      env: { ...process.env, AI_HUB_HOME: home, TEST_HUB_SCRIPT: script },
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 105000,
    },
  );
  let error = "";
  controller.stderr.on("data", (chunk) => (error += chunk.toString()));
  const [code, signal] = await once(controller, "exit");
  controller.stderr.destroy();
  assert.equal(signal, null, shell + " terminated unexpectedly");
  if (expectFailure) assert.notEqual(code, 0, shell + " accepted an unsafe start");
  else assert.equal(code, 0, shell + " failed: " + error);
}
async function run(action, shell = modern, expectFailure = false) {
  await invoke(shell, ["-File", script, action, "-DataDir", home, "-Port", String(port)], expectFailure);
  if (action === "Start" && !expectFailure) {
    const raw = await readFile(file, "utf8");
    const record = JSON.parse(raw.replace(/^\uFEFF/, ""));
    assert.equal(record.port, port);
    assert.ok(record.processId > 0);
    return record.processId;
  }
}

try {
  // Use the actual controller and entry point from paths with spaces and
  // non-ASCII characters, even on a developer's ASCII-only checkout.
  await mkdir(path.dirname(script), { recursive: true });
  await mkdir(path.dirname(cli));
  await copyFile(path.join(project, "scripts/windows.ps1"), script);
  const entry = pathToFileURL(path.join(project, "bin/ai-account-hub.js"));
  await writeFile(cli, "void import(" + JSON.stringify(entry.href) + ");\n");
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
  const stale = await readFile(file, "utf8");
  const oldRecord = JSON.parse(stale);
  // TEMP may be an 8.3 alias, while PowerShell records its long path.
  assert.equal(path.relative(await realpath(oldRecord.cliPath), await realpath(cli)), "");
  delete oldRecord.cliPath;
  delete oldRecord.executablePath;
  await writeFile(file, JSON.stringify(oldRecord));
  assert.equal(await run("Start", legacy), both[0].value);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), JSON.parse(stale));
  await run("Stop", legacy);

  // The old process has exited. A different listener on the same port must
  // neither be contacted during startup nor accepted because of its HTML.
  const requests = [];
  const other = createHttpServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/") res.writeHead(302, { location: "/lookalike" });
    res.end("<title>AI Account Hub</title>");
  }).listen(port, "127.0.0.1");
  await once(other, "listening");
  try {
    await writeFile(file, stale);
    await run("Start", modern, true);
    await run("Stop");
    assert.equal(await readFile(file, "utf8"), stale);
    const corrupt = '{"processId":';
    await writeFile(file, corrupt);
    await run("Start", legacy, true);
    assert.equal(await readFile(file, "utf8"), corrupt);
    assert.deepEqual(requests, []);
    for (const shell of [modern, legacy]) {
      await invoke(shell, [
        "-Command",
        ". $env:TEST_HUB_SCRIPT Status | Out-Null; " +
          `if (Test-HubReady ${process.pid} ${port}) { throw 'Accepted a redirect' }`,
      ]);
    }
    assert.deepEqual(requests, ["/", "/"]);
  } finally {
    await new Promise((resolve) => other.close(resolve));
  }
  const recovered = await run("Start", legacy);
  assert.equal(await run("Start"), recovered);
  await run("Stop");
  console.log("Both PowerShell versions rejected redirects and recovered safely from a damaged record.");

  // Force a publication failure after the child binds its socket. No unowned
  // service or half-written record may survive the failed startup.
  await mkdir(file);
  await run("Start", modern, true);
  assert.ok(!(await readdir(home)).some((name) => name.endsWith(".tmp")));
  const available = createServer().listen(port, "127.0.0.1");
  await once(available, "listening");
  await new Promise((resolve) => available.close(resolve));
  console.log("A failed record write left no child listening.");
} finally {
  await run("Stop");
  await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
}
