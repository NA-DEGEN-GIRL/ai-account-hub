#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { hubSkills, readSkillFile } from "../src/hub/skills.js";

const marker = ".account-hub.json";
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const usage = "Usage: node scripts/install-skills.js --target <client-skills-directory>";

// Keep complete inventories here when a published release changes its files.
// A receipt may attest to old bytes, but cannot authorize new paths.
const shared = ["SKILL.md", "agents/openai.yaml"];
const previousLayouts = {
  "hub-videogen": [shared],
  "hub-imagegen": [
    [...shared, "references/hub-controls.md", "references/prompting.md", "references/sample-prompts.md"],
  ],
  "hub-video-understanding": [shared],
  "hub-soundgen": [
    shared, // 0.11
    [...shared, "references/voices.md", "references/continuations.md"], // 0.12
  ],
};

function targetDirectory(input) {
  if (!input?.trim() || /^~|^[\\/]{2}/.test(input)) throw Error(usage);
  const dir = path.resolve(input);
  const root = path.parse(dir).root;
  if (root === dir || (process.platform === "win32" && dir.slice(root.length).includes(":")))
    throw Error(usage);
  let current = root;
  for (const name of dir.slice(root.length).split(path.sep)) {
    current = path.join(current, name);
    const info = stat(current);
    if (info && !info.isDirectory()) throw Error("Refusing a link or non-directory in the target path");
  }
  if (stat(path.join(dir, "SKILL.md")))
    throw Error("Choose the parent skills directory, not an existing skill");
  return dir;
}

function receipt(name, contents) {
  const files = {};
  for (const file of Object.keys(contents).sort())
    files[file] = createHash("sha256").update(contents[file]).digest("hex");
  return JSON.stringify({ managedBy: "ai-account-hub", name, files }, null, 2) + "\n";
}

// Rebuild the receipt from the directory. Never follow a link or take a filename
// from a user-editable receipt. Unexpected files must survive an upgrade.
function inspect(dir, skill) {
  const info = stat(dir);
  if (!info) return null;
  const conflict = () =>
    Error(`Refusing to replace ${skill.name}. Check for local changes, links or a foreign skill.`);
  if (!info.isDirectory()) throw conflict();
  const owner = stat(path.join(dir, marker));
  if (!owner?.isFile() || owner.nlink !== 1) throw conflict();
  const layouts = [skill.files, ...(previousLayouts[skill.name] ?? [])];
  const allowed = layouts.flat();
  const contents = {};
  let previous;
  function scan(prefix) {
    const entries = fs.readdirSync(path.join(dir, prefix));
    if (!entries.length) throw conflict();
    for (const name of entries) {
      const file = prefix + name;
      const dest = path.join(dir, file);
      const s = fs.lstatSync(dest);
      if (s.isDirectory() && allowed.some((f) => f.startsWith(file + "/"))) scan(file + "/");
      else if (!s.isFile() || s.nlink !== 1) throw conflict();
      else if (file === marker) previous = fs.readFileSync(dest, "utf8");
      else if (allowed.includes(file)) contents[file] = fs.readFileSync(dest);
      else throw conflict();
    }
  }
  scan("");
  const installed = Object.keys(contents);
  const knownLayout = layouts.some(
    (layout) => layout.length === installed.length && layout.every((file) => Object.hasOwn(contents, file)),
  );
  if (!knownLayout || !contents["SKILL.md"] || previous !== receipt(skill.name, contents)) throw conflict();
  return previous;
}

function install(target) {
  // Check the entire bundle before making any changes.
  const plan = hubSkills
    .map((skill) => {
      const dir = path.join(target, skill.name);
      const contents = Object.fromEntries(skill.files.map((file) => [file, readSkillFile(skill.name, file)]));
      const before = inspect(dir, skill);
      const after = receipt(skill.name, contents);
      return { skill, dir, contents, before, after };
    })
    .filter(({ before, after }) => before !== after);
  if (!plan.length) return console.log("Account Hub skills are up to date.");

  fs.mkdirSync(target, { recursive: true });
  const stage = fs.mkdtempSync(path.join(target, ".account-hub-"));
  let clean = true;
  try {
    for (const item of plan) {
      item.next = path.join(stage, item.skill.name);
      item.backup = item.next + ".previous";
      for (const [file, data] of Object.entries({ ...item.contents, [marker]: item.after })) {
        const dest = path.join(item.next, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data, { flag: "wx" });
      }
    }
    for (const item of plan) {
      const { skill, dir, before, next, backup } = item;
      if (inspect(dir, skill) !== before) throw Error("Skill changed while installing");
      if (before) {
        fs.renameSync(dir, backup);
        item.moved = true;
        if (inspect(backup, skill) !== before) throw Error("Skill changed while installing");
      }
      if (stat(dir)) throw Error("Destination appeared while installing");
      fs.renameSync(next, dir);
      item.published = true;
    }
  } catch (err) {
    try {
      for (const item of plan.reverse()) {
        if (item.published) {
          if (inspect(item.dir, item.skill) !== item.after) throw Error("Cannot roll back a modified skill");
          fs.renameSync(item.dir, item.next);
        }
        if (item.moved) {
          if (stat(item.dir)) throw Error("Cannot restore over another directory");
          fs.renameSync(item.backup, item.dir);
        }
      }
    } catch (rollback) {
      clean = false;
      throw Error(`${rollback.message}. Recovery files retained at ${stage}`);
    }
    throw err;
  } finally {
    if (clean && path.dirname(stage) === target) fs.rmSync(stage, { recursive: true, force: true });
  }
  for (const { skill, before } of plan) console.log(before ? "Updated" : "Installed", skill.name);
}

try {
  const { values } = parseArgs({ options: { target: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) console.log(usage);
  else install(targetDirectory(values.target));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
