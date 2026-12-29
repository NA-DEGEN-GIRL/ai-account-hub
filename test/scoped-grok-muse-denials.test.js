import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { headlessAsk } from "../src/core.js";
import { providerConfig } from "../src/providers.js";
import { grokScopedOutput, museScopedReceipt } from "../src/hub/agent-events.js";
import { withHub } from "../src/hub/context.js";
import { Hub } from "../src/hub/store.js";
import { IS_WINDOWS, installFakeClis, npmShim, shellQuote, tempDir } from "./helpers.js";

const diagnostic = (tool) =>
  `permission required: ${tool} was not run, as a headless run cannot ask for approval`;

test("Grok scoped receipts preserve partial answers and publish only known tool identities", () => {
  const result = grokScopedOutput({
    stdout: "partial answer",
    stderr: [
      "\x1b[33m" + diagnostic("account-hub__hub_accounts") + ".\x1b[0m",
      diagnostic("account_hub__hub_accounts"),
      diagnostic("Write"),
      diagnostic("private-name"),
      "private-diagnostic",
    ].join("\r\n"),
    code: 0,
  });
  assert.deepEqual(result.permissionDenials, {
    count: 4,
    tools: ["hub_accounts", "Write", "other"],
  });
  assert.equal(result.stdout, "partial answer");
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test("Grok ignores prose, stdout, arguments and unrelated errors", () => {
  const denial = diagnostic("account-hub__hub_accounts");
  for (const stderr of [
    "",
    "Permission denied",
    "Example: " + denial,
    denial + " according to the assistant",
    diagnostic("Read(./private-name)"),
    JSON.stringify({ answer: denial }),
  ]) {
    const run = { code: 0, stdout: denial, stderr };
    assert.equal(grokScopedOutput(run), run);
  }
});

test("managed scoped Grok returns blocked for exit zero and no answer, without affecting Muse video", async (t) => {
  let hub;
  t.after(() => {
    delete process.env.LLM_ROUTER_MCP_PATH_PREFIX;
    hub?.close();
  });
  const dir = await tempDir(t, "hub-denied-");
  hub = new Hub(path.join(dir, "store"));
  const script = path.join(dir, "blocked.mjs");
  await fs.writeFile(script, `console.error(${JSON.stringify(diagnostic("account-hub__hub_accounts"))});`);
  if (IS_WINDOWS) await fs.writeFile(path.join(dir, "grok.cmd"), npmShim("blocked.mjs"));
  else
    await fs.writeFile(
      path.join(dir, "grok"),
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
      { mode: 0o755 },
    );
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = dir;
  assert.equal(providerConfig("grok").headless({ permissions: "scoped" }).parseOutput, undefined);
  await withHub(hub, async () => {
    const muse = providerConfig("muse").headless({
      permissions: "scoped",
      museVideo: true,
    });
    assert.equal(muse.parseOutput, undefined);
    assert.equal(muse.args.includes("--json"), false);
    const result = await headlessAsk({
      provider: "grok",
      cwd: hub.exchange,
      stateDir: hub.state,
      markdown: "Call hub_accounts",
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, "blocked");
    assert.equal(result.code, "PERMISSION_DENIED");
    assert.equal(result.success, false);
    assert.equal(result.retryable, false);
    assert.deepEqual(result.deniedTools, ["hub_accounts"]);
    assert.match(result.error, /hub_accounts/);
    assert.doesNotMatch(await fs.readFile(result.rawResponsePath, "utf8"), /permission required/);
  });
});

function museRun(lines) {
  const receipt = museScopedReceipt();
  for (const line of lines) receipt.onStdoutLine(line);
  return receipt.parseOutput({ code: 0, stdout: "private-transcript", stderr: "private-diagnostic" });
}
const stream = { kind: "session", id: "01234567-89ab-cdef-0123-456789abcdef" };
const line = (payload_type, payload, source = stream) =>
  JSON.stringify({ stream: source, payload_type, payload });
const model = line("run.model.configured", { provider_id: "meta", model_id: "muse-fixture" });
const terminal = line("run.terminal.completed", { terminal: "completed", text: "assistant answer" });
const result = (outcome, tool_name = "read_file", call_id = "1") =>
  line("tool.result", {
    call_id,
    text: "Permission denied private-data",
    correlation_facts: { outcome, tool_name },
  });

test("Muse scoped reads only explicit tool denials and the final answer from one session", () => {
  const output = museRun([
    model,
    result("success"),
    result("failure"),
    line("turn.input.user", { text: result("denied") }),
    line("run.output.delta", { text: "permission denied" }),
    line("run.usage", {}, { ...stream, kind: "exec.usage" }),
    terminal,
  ]);
  assert.equal(output.stdout, "assistant answer");
  assert.equal(output.protocolError, false);
  assert.equal(output.confirmedModel, "muse-fixture");
  assert.equal(output.permissionDenials, undefined);
  assert.doesNotMatch(JSON.stringify(output), /private-/);
  const denied = museRun([
    model,
    result("permission_denied"),
    result("permission_denied"),
    result("rejected", "mcp__account_hub__image_generate", "2"),
    result("blocked", "Edit(private-name)", "3"),
    terminal,
  ]);
  assert.deepEqual(denied.permissionDenials, { count: 3, tools: ["read_file", "image_generate", "other"] });
  assert.doesNotMatch(JSON.stringify(denied), /private-/);
});

test("Muse scoped rejects incomplete, duplicate and mixed-session responses", () => {
  for (const events of [
    [model],
    [terminal],
    [model, terminal, terminal],
    [model, "private-malformed", terminal],
    [model, line("run.terminal.failed", { text: "private-error" })],
    [model, line("tool.result", {}, { ...stream, id: "12345678-1234-1234-1234-123456789abc" }), terminal],
  ]) {
    const output = museRun(events);
    assert.equal(output.protocolError, true);
    assert.equal(output.stdout, "");
    assert.doesNotMatch(JSON.stringify(output), /private-/);
  }
});

test("managed scoped Muse answers normally and reports denied calls without logging tool payloads", async (t) => {
  let hub;
  t.after(() => hub?.close());
  hub = new Hub(await tempDir(t, "hub-muse-scoped-"));
  await installFakeClis(t);
  const standalone = providerConfig("muse").headless({ permissions: "scoped" });
  assert.equal(standalone.args.includes("--json"), false);
  await withHub(hub, async () => {
    for (const denied of [false, true]) {
      const response = await headlessAsk({
        provider: "muse",
        cwd: hub.exchange,
        stateDir: hub.state,
        markdown: (denied ? "MUSE_DENIED\n" : "") + "SAY: test-answer",
      });
      assert.equal(response.status, denied ? "blocked" : "completed");
      assert.equal(response.confirmedModel, "muse-fixture");
      assert.deepEqual(response.deniedTools, denied ? ["read_file"] : undefined);
      assert.match(response.answer, /test-answer/);
      assert.doesNotMatch(
        await fs.readFile(response.rawResponsePath, "utf8"),
        /private-tool-result|payload_type/,
      );
    }
  });
});
