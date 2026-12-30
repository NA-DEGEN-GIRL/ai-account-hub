import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createServer } from "../src/server.js";
import { hubSkills, readSkillFile } from "../src/hub/skills.js";
import { soundPlan, soundSchema } from "../src/hub/sound.js";
import { extensionPlan, extensionSchema } from "../src/hub/sound-extension.js";
import { tempDir } from "./helpers.js";

async function clientFor(t, hub, http = false) {
  const server = createServer(hub, { http });
  const client = new Client({ name: "hub-skills-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(b);
  await client.connect(a);
  return client;
}

test("only managed MCP exposes the six Hub skills and their Markdown references", async (t) => {
  const legacy = await clientFor(t);
  assert.equal(legacy.getServerCapabilities()?.resources, undefined);
  const base = "account-hub://skills/";
  const names = ["hub-audio-understanding", "hub-imagegen", "hub-videogen", "hub-video-understanding", "hub-soundgen", "hub-x-search"];
  assert.deepEqual(hubSkills.map((s) => s.name).sort(), names.sort());
  const expected = [];
  for (const name of names) {
    const dir = path.join("skills", name);
    const files = await fs.readdir(dir, { recursive: true });
    for (const file of files.filter((f) => f.endsWith(".md")))
      expected.push(base + name + "/" + file.split(path.sep).join("/"));
    assert.match(readSkillFile(name, "SKILL.md").toString(), new RegExp("^name: " + name + "$", "m"));
    assert.match(readSkillFile(name, "agents/openai.yaml").toString(), new RegExp("\\$" + name));
  }
  assert.throws(() => readSkillFile("hub-imagegen", "../package.json"), /Unknown/);
  assert.throws(() => readSkillFile("hub-soundgen", "references/voices.md"), /Unknown/);
  for (const http of [false, true]) {
    const client = await clientFor(t, {}, http);
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => r.uri).sort(), expected.sort());
    assert.ok(!resources.some((r) => r.uri.endsWith("/references/voices.md")));
    for (const { name, description } of hubSkills) {
      const entry = resources.find((r) => r.uri === base + name + "/SKILL.md");
      assert.equal(entry.description, description);
    }
    for (const { uri, mimeType } of resources) {
      assert.equal(mimeType, "text/markdown");
      const { contents } = await client.readResource({ uri });
      const text = await fs.readFile(path.join("skills", uri.slice(base.length)), "utf8");
      assert.deepEqual(contents, [{ uri, mimeType, text }]);
      for (const [, ref] of text.matchAll(/\]\((references\/[^)]+)\)/g)) {
        const link = new URL(ref, uri).href;
        assert.ok(expected.includes(link), link);
        assert.equal((await client.readResource({ uri: link })).contents[0].uri, link);
      }
    }
    for (const rel of [
      "hub-imagegen/agents/openai.yaml",
      "hub-soundgen/references/voices.md",
      "../package.json",
      "hub-videogen/SKILL.md?path=x",
    ])
      await assert.rejects(client.readResource({ uri: base + rel }));
  }
});

test("published Sound examples preserve the requested timing in the native plan", async () => {
  for (const file of ["skills/hub-soundgen/SKILL.md", "docs/media.md"]) {
    const markdown = await fs.readFile(file, "utf8");
    let count = 0;
    for (const [, block] of markdown.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)) {
      if (!block.includes('"kind"')) continue;
      const input = z.strictObject(soundSchema).parse(JSON.parse(block));
      const plan = soundPlan(input);
      assert.equal(plan.seconds, input.seconds);
      assert.deepEqual(plan.sections, input.sections);
      assert.ok(plan.caption.description.includes(input.prompt));
      count++;
    }
    assert.ok(count > 0, "Missing a sound_generate example in " + file);
  }
});

test("continuation examples preserve the chosen source, prompt and timing", async () => {
  const sourceNonce = "00000000-0000-4000-8000-000000000001";
  for (const file of ["skills/hub-soundgen/references/continuations.md", "docs/media.md"]) {
    const markdown = await fs.readFile(file, "utf8");
    const blocks = [...markdown.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)];
    const block = blocks.find(([, json]) => json.includes('"sourceNonce"'));
    assert.ok(block, "Missing sourceNonce example in " + file);
    const input = z.strictObject(extensionSchema).parse({ ...JSON.parse(block[1]), sourceNonce });
    const args = extensionPlan(input);
    assert.equal(args.sourceNonce, sourceNonce);
    assert.equal(args.seconds, input.seconds);
    assert.equal(args.caption.description, input.prompt);
  }
});

async function fixture(t) {
  const cwd = await tempDir(t, "hub-skill-test-");
  const target = path.join(cwd, "client 폴더", "skills");
  for (const file of ["package.json", "src/hub/skills.js", "scripts/install-skills.js"]) {
    await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await fs.copyFile(file, path.join(cwd, file));
  }
  for (const { name, files } of hubSkills)
    for (const file of [...files, "unlisted.md"]) {
      const dest = path.join(cwd, "skills", name, file);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, name + "/" + file);
    }
  const run = (...args) => {
    const result = spawnSync(process.execPath, ["scripts/install-skills.js", ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    return result;
  };
  const install = (dest = target) => run("--target", dest);
  return { cwd, target, run, install };
}

test("explicit skill installs are idempotent, update release files and leave built-ins alone", async (t) => {
  const { cwd, target, run, install } = await fixture(t);
  assert.equal(run().status, 1);
  const builtin = path.join(target, "imagegen", "SKILL.md");
  await fs.mkdir(path.dirname(builtin), { recursive: true });
  await fs.writeFile(builtin, "system");
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  for (const { name, files } of hubSkills) {
    for (const file of files)
      assert.equal(await fs.readFile(path.join(target, name, file), "utf8"), name + "/" + file);
    await assert.rejects(fs.stat(path.join(target, name, "unlisted.md")), { code: "ENOENT" });
  }
  assert.match(install().stdout, /up to date/);
  const changed = "hub-imagegen/references/prompting.md";
  await fs.writeFile(path.join(cwd, "skills", changed), "release 2");
  const update = install();
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.stdout, /Updated hub-imagegen/);
  assert.equal(await fs.readFile(path.join(target, changed), "utf8"), "release 2");
  assert.equal(await fs.readFile(builtin, "utf8"), "system");
  assert.equal((await fs.readdir(target)).length, hubSkills.length + 1);
});

test("upgrading a three-skill client adds Sound without replacing its native plugin", async (t) => {
  const { cwd, target, install } = await fixture(t);
  const inventory = path.join(cwd, "src/hub/skills.js");
  const current = await fs.readFile(inventory, "utf8");
  await fs.appendFile(
    inventory,
    '\nhubSkills.splice(hubSkills.findIndex(s => s.name === "hub-soundgen"), 1);\n',
  );
  const native = path.join(target, "generate-audio", "SKILL.md");
  await fs.mkdir(path.dirname(native), { recursive: true });
  await fs.writeFile(native, "native Sound");
  assert.equal(install().status, 0);
  const sound = path.join(target, "hub-soundgen");
  await assert.rejects(fs.stat(sound), { code: "ENOENT" });
  await fs.writeFile(inventory, current);
  const upgrade = install();
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(upgrade.stdout.trim(), "Installed hub-soundgen");
  assert.equal(await fs.readFile(path.join(sound, "SKILL.md"), "utf8"), "hub-soundgen/SKILL.md");
  assert.equal(await fs.readFile(native, "utf8"), "native Sound");
  assert.match(install().stdout, /up to date/);
});

test("v0.11 Sound upgrades add the continuation guide only to an intact managed skill", async (t) => {
  const { cwd, target, install } = await fixture(t);
  const inventory = path.join(cwd, "src/hub/skills.js");
  const current = await fs.readFile(inventory, "utf8");
  await fs.appendFile(
    inventory,
    '\nhubSkills.find(s => s.name === "hub-soundgen").files = ["SKILL.md", "agents/openai.yaml"];\n',
  );
  const dir = path.join(target, "hub-soundgen");
  const entry = path.join(dir, "SKILL.md");
  const guide = path.join(dir, "references/continuations.md");
  assert.equal(install().status, 0);
  await assert.rejects(fs.stat(guide), { code: "ENOENT" });
  await fs.writeFile(inventory, current);
  const original = await fs.readFile(entry);
  await fs.writeFile(entry, "local changes");
  assert.match(install().stderr, /Refusing to replace hub-soundgen/);
  assert.equal(await fs.readFile(entry, "utf8"), "local changes");
  await fs.writeFile(entry, original);
  const upgraded = install();
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(upgraded.stdout.trim(), "Updated hub-soundgen");
  assert.equal(await fs.readFile(guide, "utf8"), "hub-soundgen/references/continuations.md");
  await assert.rejects(fs.stat(path.join(dir, "references/voices.md")), { code: "ENOENT" });
  assert.match(install().stdout, /up to date/);
});

test("v0.12 Sound upgrades retire only the unmodified managed voice guide", async (t) => {
  const { cwd, target, install } = await fixture(t);
  const inventory = path.join(cwd, "src/hub/skills.js");
  const current = await fs.readFile(inventory, "utf8");
  const oldGuide = "hub-soundgen/references/voices.md";
  await fs.writeFile(path.join(cwd, "skills", oldGuide), "old release");
  await fs.appendFile(
    inventory,
    '\nhubSkills.find(s => s.name === "hub-soundgen").files.push("references/voices.md");\n',
  );
  assert.equal(install().status, 0);
  const installed = path.join(target, oldGuide);
  const receipt = path.join(target, "hub-soundgen/.account-hub.json");
  const before = await fs.readFile(receipt, "utf8");
  assert.equal(await fs.readFile(installed, "utf8"), "old release");
  await fs.writeFile(inventory, current);
  await fs.writeFile(installed, "my notes");
  assert.match(install().stderr, /Refusing to replace hub-soundgen/);
  assert.equal(await fs.readFile(installed, "utf8"), "my notes");
  assert.equal(await fs.readFile(receipt, "utf8"), before);
  await fs.writeFile(installed, "old release");
  const update = install();
  assert.equal(update.status, 0, update.stderr);
  assert.equal(update.stdout.trim(), "Updated hub-soundgen");
  await assert.rejects(fs.stat(installed), { code: "ENOENT" });
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(receipt, "utf8")).files), [
    "SKILL.md",
    "agents/openai.yaml",
    "references/continuations.md",
  ]);
  assert.match(install().stdout, /up to date/);
});

// Simulate a future installer with a new release inventory. The test operates
// only on the separate copy of skills.js in the temporary checkout.
async function nextRelease(cwd) {
  const guide = path.join(cwd, "skills", "hub-imagegen", "guides", "new.md");
  await fs.mkdir(path.dirname(guide), { recursive: true });
  await fs.writeFile(guide, "replacement guide");
  await fs.appendFile(
    path.join(cwd, "src/hub/skills.js"),
    '\nhubSkills.find(s => s.name === "hub-imagegen").files = ["SKILL.md", "agents/openai.yaml", "guides/new.md"];' +
      '\nhubSkills.find(s => s.name === "hub-videogen").files = ["SKILL.md"];\n',
  );
}

test("an intact prior release can retire a directory and rename a managed file", async (t) => {
  const { cwd, target, install } = await fixture(t);
  assert.equal(install().status, 0);
  await nextRelease(cwd);
  const updated = install();
  assert.equal(updated.status, 0, updated.stderr);
  const image = path.join(target, "hub-imagegen");
  assert.equal(await fs.readFile(path.join(image, "guides", "new.md"), "utf8"), "replacement guide");
  await assert.rejects(fs.stat(path.join(image, "references")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(target, "hub-videogen", "agents")), { code: "ENOENT" });
  const receipt = JSON.parse(await fs.readFile(path.join(image, ".account-hub.json"), "utf8"));
  assert.deepEqual(Object.keys(receipt.files), ["SKILL.md", "agents/openai.yaml", "guides/new.md"]);
  assert.match(install().stdout, /up to date/);
});

test("retired files still reject edits, hard links, and forged receipts naming user files", async (t) => {
  const { cwd, target, install } = await fixture(t);
  assert.equal(install().status, 0);
  await nextRelease(cwd);
  const image = path.join(target, "hub-imagegen");
  const old = path.join(image, "references", "prompting.md");
  const original = await fs.readFile(old);
  await fs.writeFile(old, "local edit");
  assert.match(install().stderr, /Refusing to replace hub-imagegen/);
  assert.equal(await fs.readFile(old, "utf8"), "local edit");
  await fs.writeFile(old, original);
  const link = path.join(cwd, "linked.md");
  await fs.link(old, link);
  assert.match(install().stderr, /Refusing to replace hub-imagegen/);
  await fs.unlink(link);
  const marker = path.join(image, ".account-hub.json");
  const prior = JSON.parse(await fs.readFile(marker, "utf8"));
  for (const name of ["references/work.md", "../work.md"]) {
    const local = path.join(image, name);
    await fs.writeFile(local, "my notes");
    const hash = createHash("sha256").update("my notes").digest("hex");
    const files = Object.fromEntries([...Object.entries(prior.files), [name, hash]].sort());
    await fs.writeFile(marker, JSON.stringify({ ...prior, files }, null, 2) + "\n");
    assert.match(install().stderr, /Refusing to replace hub-imagegen/);
    assert.equal(await fs.readFile(local, "utf8"), "my notes");
    await fs.unlink(local);
  }
  assert.equal(
    await fs.readFile(path.join(target, "hub-videogen/agents/openai.yaml"), "utf8"),
    "hub-videogen/agents/openai.yaml",
  );
});

test("a foreign skill, local edits or extra files block the bundle before any replacement", async (t) => {
  const { cwd, target, install } = await fixture(t);
  const foreign = path.join(target, "hub-video-understanding");
  await fs.mkdir(foreign, { recursive: true });
  const file = path.join(foreign, "SKILL.md");
  await fs.writeFile(file, "local");
  assert.equal(install().status, 1);
  assert.deepEqual(await fs.readdir(target), ["hub-video-understanding"]);
  assert.equal(await fs.readFile(file, "utf8"), "local");
  await fs.rename(foreign, path.join(cwd, "preserved"));
  assert.equal(install().status, 0);
  const video = "hub-videogen/SKILL.md";
  await fs.writeFile(path.join(cwd, "skills", video), "next release");
  await fs.writeFile(file, "mine");
  assert.equal(install().status, 1);
  assert.equal(await fs.readFile(file, "utf8"), "mine");
  await fs.writeFile(file, "hub-video-understanding/SKILL.md");
  await fs.writeFile(path.join(foreign, "notes.md"), "private");
  assert.equal(install().status, 1);
  assert.equal(await fs.readFile(path.join(target, video), "utf8"), video);
});

test("installer refuses linked ancestors, skills, nested folders, and hard-linked files", async (t) => {
  const { cwd, target, install } = await fixture(t);
  const link = (src, dest) => fs.symlink(src, dest, process.platform === "win32" ? "junction" : "dir");
  const real = path.join(cwd, "outside");
  const ancestor = path.join(cwd, "alias");
  await fs.mkdir(real);
  await link(real, ancestor);
  assert.equal(install(path.join(ancestor, "skills")).status, 1);
  assert.equal(install().status, 0);
  const refs = path.join(target, "hub-imagegen", "references");
  const original = path.join(cwd, "original");
  await fs.rename(refs, original);
  await link(real, refs);
  assert.equal(install().status, 1);
  assert.deepEqual(await fs.readdir(real), []);
  await fs.rename(refs, path.join(cwd, "alias-refs"));
  await fs.rename(original, refs);
  await fs.link(path.join(refs, "hub-controls.md"), path.join(real, "linked.md"));
  assert.equal(install().status, 1);
  await fs.unlink(path.join(real, "linked.md"));
  const video = path.join(target, "hub-videogen");
  await fs.rename(video, path.join(cwd, "saved-video"));
  await link(real, video);
  assert.match(install().stderr, /hub-videogen/);
});

test("an allowlisted reference directory cannot be redirected outside the release", async (t) => {
  const { cwd, target, install } = await fixture(t);
  const refs = path.join(cwd, "skills", "hub-imagegen", "references");
  const foreign = path.join(cwd, "foreign");
  await fs.rename(refs, foreign);
  await fs.symlink(foreign, refs, process.platform === "win32" ? "junction" : "dir");
  const result = install();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /regular Hub skill directory/);
  await assert.rejects(fs.stat(target), { code: "ENOENT" });
});
