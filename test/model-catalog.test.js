import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { Hub } from "../src/hub/store.js";
import { modelCatalog, imageModels, imageModelPattern, modelEfforts } from "../src/hub/model-catalog.js";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-catalog-"));
  const hub = new Hub(dir);
  const old = process.env.LLM_ROUTER_MCP_PATH_PREFIX;
  process.env.LLM_ROUTER_MCP_PATH_PREFIX = dir;
  t.after(async () => {
    hub.close();
    if (old === undefined) delete process.env.LLM_ROUTER_MCP_PATH_PREFIX;
    else process.env.LLM_ROUTER_MCP_PATH_PREFIX = old;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return hub;
}

async function mockCli(hub, name, args, output) {
  const script = path.join(hub.home, name + ".cjs");
  await fs.writeFile(
    script,
    [
      "if (JSON.stringify(process.argv.slice(2)) !== " +
        JSON.stringify(JSON.stringify(args)) +
        ") process.exit(1);",
      'if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true" || process.env.HUB_KEY_CATALOG_MOCK) process.exit(2);',
      "process.stdout.write(" + JSON.stringify(output) + ");",
    ].join("\n"),
  );
  if (process.platform === "win32")
    await fs.writeFile(
      path.join(hub.home, name + ".cmd"),
      '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n',
    );
  else
    await fs.writeFile(
      path.join(hub.home, name),
      '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n',
      { mode: 0o700 },
    );
}

function key(t, hub, id, options = {}) {
  const ref = "HUB_KEY_CATALOG_" + id.toUpperCase();
  const original = process.env[ref];
  process.env[ref] = "private-fixture-" + id;
  t.after(() => {
    if (original === undefined) delete process.env[ref];
    else process.env[ref] = original;
  });
  hub.add({ id, provider: "codex", mode: "key", keyRef: ref, ...options });
}

test("normal reads are offline and offer stable per-model effort choices", async (t) => {
  const hub = await fixture(t);
  key(t, hub, "mock");
  const calls = t.mock.method(globalThis, "fetch", async () => {
    throw Error();
  });
  const initial = await modelCatalog(hub, "codex");
  assert.deepEqual(initial.imageModels, imageModels);
  assert.equal(initial.checkedAt, undefined);
  assert.ok(initial.models[0].efforts.includes("persistent"));
  assert.deepEqual(modelEfforts("antigravity", "gemini-4-carbon"), ["low", "medium", "high"]);
  assert.deepEqual(modelEfforts("antigravity", "gemini-4-neon-xhigh"), ["xhigh"]);
  assert.equal(modelEfforts("codex", "unknown"), undefined);
  for (const provider of ["claude", "muse"]) {
    assert.ok((await modelCatalog(hub, provider, { refresh: true })).models.length);
  }
  assert.equal(calls.mock.callCount(), 0);
  await assert.rejects(modelCatalog(hub, "constructor"));
  for (const id of [...imageModels, "gpt-image-3-preview", "gpt-image-10.25-2027-02-16"])
    assert.ok(imageModelPattern.test(id));
  for (const id of [
    "gpt-image-1.5",
    "gpt-image-latest",
    "gpt-image-2-latest",
    "chatgpt-image-latest",
    "gpt-image-3\n",
    "gpt-image-2/edits",
  ])
    assert.ok(!imageModelPattern.test(id));
});

test("explicit refresh tries enabled keys via bounded GET only and preserves the last good list", async (t) => {
  const hub = await fixture(t);
  key(t, hub, "disabled", { enabled: false });
  key(t, hub, "first");
  key(t, hub, "second");
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    seen.push([url, options.method, options.redirect, options.headers.Authorization]);
    if (seen.length === 1) return new Response("private-fixture", { status: 403 });
    if (seen.length > 2) return new Response("private-fixture", { headers: { "Content-Length": 8000000 } });
    return Response.json({
      data: [
        "gpt-image-2.7",
        "gpt-image-3",
        "gpt-image-3",
        "gpt-6.3-astra",
        "private-fixture",
        "gpt-image-1",
        "gpt-image-3-latest",
      ].map((id) => ({ id })),
    });
  });
  const [a, b] = await Promise.all([1, 2].map(() => modelCatalog(hub, "codex", { refresh: true })));
  assert.deepEqual(
    seen,
    ["first", "second"].map((id) => [
      "https://api.openai.com/v1/models",
      "GET",
      "error",
      "Bearer private-fixture-" + id,
    ]),
  );
  assert.deepEqual(a, b);
  assert.deepEqual(a.imageModels, ["gpt-image-3", "gpt-image-2.7", ...imageModels]);
  assert.doesNotMatch(JSON.stringify(a), /private-fixture|HUB_KEY_/);
  assert.deepEqual(await modelCatalog(hub, "codex"), a);
  const other = new Hub(hub.home);
  try {
    assert.deepEqual(await modelCatalog(other, "codex"), a);
    assert.equal(seen.length, 2);
    assert.doesNotMatch(
      other.db.prepare("SELECT catalog FROM model_catalog WHERE provider='codex'").get().catalog,
      /private-fixture|HUB_KEY_|Bearer/,
    );
  } finally {
    other.close();
  }
  const failed = await modelCatalog(hub, "codex", { refresh: true });
  assert.deepEqual(failed.imageModels, a.imageModels);
  assert.match(failed.message, /이미지 모델/);
  assert.doesNotMatch(JSON.stringify(failed), /private-fixture/);
});

test("CLI refresh extracts only listed model identifiers and supported effort levels", async (t) => {
  const hub = await fixture(t);
  for (const provider of ["codex", "antigravity"]) hub.add({ id: provider, provider });
  await mockCli(
    hub,
    "codex",
    ["debug", "models", "-c", "check_for_update_on_startup=false"],
    JSON.stringify({
      models: [
        {
          slug: "gpt-7-test",
          visibility: "list",
          supported_reasoning_levels: [{ effort: "high" }, { effort: "private-fixture" }],
        },
        { slug: "gpt-7-hidden", visibility: "hide" },
        { slug: "private-fixture", visibility: "list" },
      ],
    }),
  );
  await mockCli(
    hub,
    "agy",
    ["--no-server", "models"],
    "gemini-4-carbon-medium\tGemini Carbon (Medium)\nprivate-fixture\n",
  );
  const codex = await modelCatalog(hub, "codex", { refresh: true });
  assert.deepEqual(codex.models, [{ id: "gpt-7-test", efforts: ["high"] }]);
  const agy = await modelCatalog(hub, "antigravity", { refresh: true });
  assert.deepEqual(agy.models, [{ id: "gemini-4-carbon-medium", efforts: ["medium"] }]);
  assert.deepEqual(agy.imageModels, ["gemini-4-carbon-medium"]);
  assert.deepEqual(agy.imageEfforts, ["low", "medium", "high", "xhigh"]);
  assert.doesNotMatch(JSON.stringify([codex, agy]), /private-fixture/);
  assert.deepEqual(modelEfforts("codex", "gpt-7-test", hub), ["high"]);
  assert.deepEqual(modelEfforts("antigravity", "gemini-4-carbon", hub), ["medium"]);
  assert.deepEqual(modelEfforts("antigravity", "gemini-4-carbon"), ["low", "medium", "high"]);
});

test("agy image defaults offer only Gemini coordinators and refresh their valid efforts", async (t) => {
  const hub = await fixture(t);
  hub.add({ id: "primary", provider: "antigravity" });
  await mockCli(
    hub,
    "agy",
    ["--no-server", "models"],
    [
      "gemini-4-neon-medium\tGemini Neon (Medium)",
      "gemini-pro-orchestrator\tOrchestrator (Carbon)",
      "claude-opus-5-5-low\tClaude Opus (Low)",
      "gemini-3-pro-image-preview\tGemini Image",
    ].join("\n"),
  );
  const catalog = await modelCatalog(hub, "antigravity", { refresh: true });
  assert.equal(catalog.models.length, 4);
  assert.deepEqual(catalog.imageModels, ["gemini-4-neon-medium", "gemini-pro-orchestrator"]);
  assert.deepEqual(catalog.imageEfforts, ["medium"]);
});

test("new and changed CLI families are visible to existing and reopened hub handles without spawning", async (t) => {
  const hub = await fixture(t);
  const provider = "antigravity",
    family = "gemini-5-fixture";
  hub.add({ id: "test-account", provider });
  const peer = new Hub(hub.home);
  try {
    assert.equal(modelEfforts(provider, family, peer), undefined);
    await modelCatalog(peer, provider);
    await mockCli(
      hub,
      "agy",
      ["--no-server", "models"],
      family + "-low\tGemini Fixture (Low)\n" + family + "-high\tGemini Fixture (High)\n",
    );
    const first = await modelCatalog(hub, provider, { refresh: true });
    assert.deepEqual(await modelCatalog(peer, provider), first);
    assert.deepEqual(modelEfforts(provider, family, peer), ["low", "high"]);
    assert.deepEqual(modelEfforts(provider, family + "-high", peer), ["high"]);
    await mockCli(hub, "agy", ["--no-server", "models"], family + "-xhigh\tGemini Fixture (XHigh)\n");
    const second = await modelCatalog(peer, provider, { refresh: true });
    assert.deepEqual(await modelCatalog(hub, provider), second);
    assert.deepEqual(modelEfforts(provider, family, hub), ["xhigh"]);
    assert.equal(modelEfforts(provider, family + "-high", hub), undefined);
    assert.deepEqual(modelEfforts(provider, "gemini-4-carbon", hub), ["low", "medium", "high"]);
    assert.doesNotMatch(
      hub.db.prepare("SELECT catalog FROM model_catalog WHERE provider=?").get(provider).catalog,
      /test-account|Gemini Fixture/,
    );
  } finally {
    peer.close();
  }
  const reopened = new Hub(hub.home);
  try {
    assert.deepEqual(modelEfforts(provider, family, reopened), ["xhigh"]);
    reopened.db.prepare("UPDATE model_catalog SET catalog=? WHERE provider=?").run("invalid", provider);
    assert.equal(modelEfforts(provider, family, hub), undefined);
    assert.equal((await modelCatalog(hub, provider)).source, "기본 목록");
  } finally {
    reopened.close();
  }
});

test("Grok only reads the selected profile's public model metadata", async (t) => {
  const hub = await fixture(t);
  hub.add({ id: "grok", provider: "grok" });
  const dir = path.join(hub.profiles, "grok", ".grok");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "models_cache.json"),
    JSON.stringify({
      identity: "private-fixture",
      models: {
        "grok-5.2": {
          api_key: "private-fixture",
          info: { id: "grok-5.2", hidden: false, reasoning_efforts: [{ value: "xhigh" }] },
        },
        "grok-5.3": { info: { id: "grok-5.3", hidden: true } },
      },
    }),
  );
  const list = await modelCatalog(hub, "grok", { refresh: true });
  assert.deepEqual(list.models, [{ id: "grok-5.2", efforts: ["xhigh"] }]);
  assert.doesNotMatch(JSON.stringify(list), /private-fixture/);
});
