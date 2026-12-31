#!/usr/bin/env node
// Operates only on loopback. Never print tokens, account identities or prompts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defaultHome } from "../src/hub/store.js";
import { hubSkills, readSkillFile } from "../src/hub/skills.js";

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    home: { type: "string" },
    probe: { type: "boolean" },
  },
});
const port = Number(values.port ?? (process.platform === "win32" ? 4765 : 4766));
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error("Provide a valid port");
const base = "http://127.0.0.1:" + port;
const home = values.home || defaultHome();
const token = async (name) => {
  const raw = await readFile(path.join(home, name + ".secret"), "utf8");
  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) throw Error("Invalid local service credentials");
  return { authorization: "Bearer " + raw };
};
const mcp = await token("mcp");
const ui = { "x-ai-hub": "local-ui", origin: base, "sec-fetch-site": "same-origin" };
const local = async (uri, headers, body) => {
  const res = await fetch(base + uri, {
    headers: { "content-type": "application/json", ...headers },
    signal: AbortSignal.timeout(60000),
    redirect: "error",
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  await res.body?.cancel();
  return res.status;
};
assert.equal(await local("/api/summary", {}), 401);
assert.equal(await local("/api/summary", mcp), 401);
assert.equal(await local("/mcp", {}, {}), 401);
assert.equal(await local("/mcp", ui, {}), 401);
assert.equal(await local("/api/summary", ui), 200);
// Exercise the browser write guards without modifying an account.
assert.equal(await local("/api/check-only", ui, {}), 404);
assert.equal(await local("/api/check-only", { "x-ai-hub": "local-ui" }, {}), 403);
assert.equal(await local("/api/summary", { ...ui, origin: "https://example.org" }), 403);
assert.equal(await local("/api/summary", { ...ui, ...mcp }), 401);
const client = new Client({ name: "account-hub-install-check", version: "1" });
try {
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: { headers: mcp, redirect: "error" },
    }),
  );
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(client.getServerVersion()?.version, version, "Restart the service to load this release");
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.equal(names.length, 30);
  assert.ok(names.includes("llm_chat"));
  assert.match(tools.find((t) => t.name === "llm_x_search")?.description, /searchEvidence/,
    "Restart the service to enable native X search receipts");
  const restricted = tools.find((t) => t.name === "llm_chat").inputSchema.properties;
  const listed = await client.callTool({ name: "llm_list_providers", arguments: {} });
  assert.ok(!listed.isError);
  const { providers } = JSON.parse(listed.content[0].text);
  for (const provider of ["codex", "claude", "antigravity", "grok", "muse", "local"]) {
    assert.ok(restricted.provider.enum.includes(provider), "Missing restricted provider " + provider);
    const policy = providers.find((entry) => entry.id === provider)?.restrictedChat;
    assert.equal(policy?.shell, "denied", "Missing restricted chat policy for " + provider);
    assert.deepEqual(policy.modes, ["chat", "review", "edit"]);
  }
  assert.equal(restricted.images?.type, "array");
  assert.deepEqual(names.filter((n) => n.startsWith("sound_")).sort(), [
    "sound_extend",
    "sound_generate",
    "sound_status",
  ]);
  assert.ok(!names.some((name) => name.startsWith("workspace_")), "Private agent tools exposed to clients");
  assert.match(restricted.permissions?.description, /Local only/);
  const local = providers.find((p) => p.id === "local");
  assert.equal(local.workspaceMediaDefault, true);
  assert.equal(local.videoInput, undefined);
  for (const name of ["llm_chat", "llm_headless_ask", "llm_tmux_start", "llm_tmux_send", "llm_tmux_ask"]) {
    const schema = tools.find((t) => t.name === name)?.inputSchema;
    assert.deepEqual(
      schema?.properties?.permissions?.enum,
      ["scoped", "workspace"],
      "Missing policy on " + name,
    );
    assert.ok(!schema.required?.includes("permissions"), "Agent permissions must remain opt-in");
    if (local.workspaceEntryPoints.includes(name)) {
      for (const key of ["videoPath", "frameCount", "startSeconds", "endSeconds"])
        assert.ok(!(key in schema.properties), "Restart to use the shared workspace interface");
      assert.equal(schema.properties.hubMedia?.type, "boolean");
      assert.ok(!schema.required?.includes("hubMedia"));
    }
  }
  const chat = tools.find((t) => t.name === "llm_headless_ask").inputSchema.properties;
  assert.equal(chat.images?.type, "array", "Restart the service to enable local image input");
  const audio = tools.find((t) => t.name === "audio_understand").inputSchema.properties;
  assert.equal(audio.timeline?.default, "auto", "Restart the service to enable audio timelines");
  const extension = tools.find((t) => t.name === "sound_extend").inputSchema.properties;
  assert.ok(!("transcript" in extension) && !("language" in extension));
  const { resources } = await client.listResources();
  assert.ok(!resources.some(({ uri }) => uri.endsWith("/hub-soundgen/references/voices.md")));
  // A process can still advertise the old descriptions after a skill upgrade.
  for (const { name, description, files } of hubSkills) {
    for (const file of files.filter((f) => f.endsWith(".md"))) {
      const uri = "account-hub://skills/" + name + "/" + file;
      const resource = resources.find((item) => item.uri === uri);
      assert.ok(resource, "Missing " + uri);
      if (file === "SKILL.md") assert.equal(resource.description, description, "Stale metadata for " + uri);
      const { contents } = await client.readResource({ uri });
      assert.ok(
        contents.length === 1 &&
          contents[0].uri === uri &&
          contents[0].text === readSkillFile(name, file).toString("utf8"),
        "Unexpected skill contents for " + uri,
      );
    }
  }
  for (const required of [
    "video_generate",
    "video_status",
    "audio_understand",
    "video_understand",
    "llm_muse_video",
    "image_edit",
    "image_generate",
    "llm_headless_ask",
    "hub_accounts",
  ]) {
    assert.ok(names.includes(required), "Missing " + required);
  }
  const summary = async () => {
    const r = await client.callTool({ name: "hub_accounts", arguments: {} });
    assert.ok(!r.isError);
    return JSON.parse(r.content[0].text);
  };
  if (values.probe) {
    for (const { id, enabled } of (await summary()).accounts) {
      if (enabled) assert.equal(await local("/api/probe", ui, { id }), 200);
    }
  }
  const { accounts } = await summary();
  console.log(
    JSON.stringify(
      {
        url: base,
        version,
        tools: names.length,
        skills: hubSkills.map(({ name }) => name),
        localDashboard: true,
        mcpRequiresToken: true,
        accounts: accounts.length,
        statuses: accounts.map(({ provider, status }) => ({ provider, status })),
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
