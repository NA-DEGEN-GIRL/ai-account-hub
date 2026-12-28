import assert from "node:assert/strict";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args.includes("status") || args.includes("--status")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
const prompt = fs.readFileSync(0, "utf8");
const emit = (data) => console.log(JSON.stringify(data));
assert.ok(args.includes("--permission-mode") && args.includes("dontAsk"));
assert.ok(!args.includes("--dangerously-skip-permissions"));
const denied = prompt.includes("DENIED_TOOL");
if (!args.includes("--mcp-config")) assert.ok(!args.includes("--allowedTools"));
if (args.includes("--mcp-config")) {
  assert.ok(args.includes("--restricted") && args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--tools") + 1], "");
  const { account_hub: config } = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers;
  const client = new Client({ name: "fixture", version: "1.0" });
  await client.connect(new StdioClientTransport({ ...config, stderr: "ignore" }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.some((n) => n.startsWith("llm_")));
  for (const name of [
    "hub_accounts",
    "sound_generate",
    "video_understand",
    "image_generate",
    "video_generate",
    "workspace_run",
    "workspace_read",
    "workspace_write",
    "workspace_skill",
  ])
    assert.ok(names.includes(name));
  emit({
    type: "system",
    subtype: "init",
    tools: names.map((n) => "mcp__account_hub__" + n),
    mcp_servers: [{ name: "account_hub", status: "connected" }],
  });
  await client.callTool({ name: "hub_accounts", arguments: {} });
  await client.callTool({
    name: "workspace_read",
    arguments: { path: denied ? "../unapproved.txt" : "source.txt" },
  });
  await client.close();
}
if (prompt.includes("MALFORMED_RECEIPT")) console.log("private malformed transcript");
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
