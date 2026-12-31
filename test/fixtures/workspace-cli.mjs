import assert from "node:assert/strict";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args.includes("status") || args.includes("--status")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
const grok = args.includes("streaming-messages-json");
const muse = args[0] === "exec" && args.includes("--json");
const prompt = fs.readFileSync(grok || muse ? args[args.indexOf("--prompt-file") + 1] : 0, "utf8");
const emit = (data) => console.log(JSON.stringify(data));
if (!muse) assert.ok(args.includes("--permission-mode") && args.includes("dontAsk"));
assert.ok(!args.includes("--dangerously-skip-permissions"));
const denied = prompt.includes("DENIED_TOOL");
if (!args.includes("--mcp-config")) assert.ok(!args.includes("--allowedTools"));
const session = "12345678-1234-4321-b321-123456789abc";
if (muse || grok || args.includes("--mcp-config")) {
  let config;
  if (grok) {
    const data = fs
      .readFileSync(process.env.GROK_HOME + "/config.toml", "utf8")
      .split("[mcp_servers.account_hub]")[1];
    config = {
      command: JSON.parse(/^command = (.*)$/m.exec(data)[1]),
      args: JSON.parse(/^args = (.*)$/m.exec(data)[1]),
    };
    if (!denied) assert.equal(args[args.indexOf("--resume") + 1], session);
  } else if (muse) {
    config = JSON.parse(fs.readFileSync(".mcp.json", "utf8")).mcpServers.account_hub;
    if (!denied) assert.equal(args[args.indexOf("--session-id") + 1], session);
  } else {
    assert.ok(args.includes("--restricted") && args.includes("--strict-mcp-config"));
    assert.equal(args[args.indexOf("--tools") + 1], "");
    config = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.account_hub;
  }
  const client = new Client({ name: "fixture", version: "1.0" });
  await client.connect(new StdioClientTransport({ ...config, stderr: "ignore" }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.some((n) => n.startsWith("llm_")));
  for (const name of [
    "hub_accounts",
    "sound_generate",
    "video_understand",
    "audio_understand",
    "image_generate",
    "video_generate",
    "workspace_run",
    "workspace_list",
    "workspace_read",
    "workspace_write",
    "workspace_skill",
  ])
    assert.ok(names.includes(name));
  if (muse)
    emit({
      stream: { kind: "session", id: session },
      payload_type: "run.model.configured",
      payload: { provider_id: "meta", model_id: "muse-fixture" },
    });
  else
    emit({
      type: "system",
      subtype: "init",
      ...(grok ? { session_id: session, permissionMode: "dontAsk", model: "grok-fixture" } : {}),
      tools: grok ? ["search_tool", "use_tool"] : names.map((n) => "mcp__account_hub__" + n),
      mcp_servers: [{ name: "account_hub", status: "connected" }],
    });
  await client.callTool({ name: "hub_accounts", arguments: {} });
  await client.callTool({
    name: "workspace_read",
    arguments: { path: denied ? "../unapproved.txt" : "source.txt" },
  });
  await client.close();
}
if (muse)
  emit({
    stream: { kind: "session", id: session },
    payload_type: "run.terminal.completed",
    payload: { terminal: "completed", text: "fixture reply" },
  });
else if (grok)
  emit({
    type: "result",
    subtype: "success",
    session_id: session,
    stop_reason: "end_turn",
    is_error: false,
    result: "fixture reply",
  });
else if (prompt.includes("MALFORMED_RECEIPT")) console.log("private malformed transcript");
else
  emit({
    type: "result",
    session_id: "session-12345",
    subtype: "success",
    is_error: false,
    result: "assistant partial text",
    permission_denials:
      denied && !args.includes("--mcp-config")
        ? [
            { tool_name: "Read", tool_input: { path: "never-log-denied-input" } },
            { tool_name: "Bash", tool_input: { command: "never-log-command" } },
          ]
        : [],
  });
