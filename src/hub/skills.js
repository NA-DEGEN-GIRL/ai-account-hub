import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../skills", import.meta.url));
const standard = ["SKILL.md", "agents/openai.yaml"];

// The local installer and both MCP transports share one explicit release inventory.
// Never turn a resource URI or an unreviewed file in the checkout into a path.
export const hubSkills = [
  {
    name: "hub-x-search",
    description: "Find public X (Twitter) posts, reactions and media with native Grok search or Account Hub MCP.",
    files: standard,
  },
  {
    name: "hub-videogen",
    description: "Generate Muse or Grok video with matching native tools or Account Hub MCP.",
    files: standard,
  },
  {
    name: "hub-imagegen",
    description: "Generate and edit images with matching native tools or Account Hub MCP.",
    files: [
      ...standard,
      "references/hub-controls.md",
      "references/prompting.md",
      "references/sample-prompts.md",
    ],
  },
  {
    name: "hub-audio-understanding",
    description: "Compare speech, effects, ambience and music and locate changes over time with native audio or Account Hub MCP.",
    files: standard,
  },
  {
    name: "hub-video-understanding",
    description: "Inspect footage, timestamps and audio with matching native tools or Account Hub MCP.",
    files: standard,
  },
  {
    name: "hub-soundgen",
    description:
      "Make or extend effects, ambience and original instrumental music with OpenAI Sound or Account Hub MCP.",
    files: [...standard, "references/continuations.md"],
  },
];

export function readSkillFile(name, file) {
  if (!hubSkills.some((s) => s.name === name && s.files.includes(file)))
    throw Error("Unknown Hub skill file");
  let dir = root;
  for (const segment of [name, ...file.split("/")]) {
    if (!fs.lstatSync(dir).isDirectory()) throw Error("Expected a regular Hub skill directory");
    dir = path.join(dir, segment);
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Hub skill files must be regular files without links");
  return fs.readFileSync(dir);
}

export function registerHubSkills(server) {
  for (const { name, files, description } of hubSkills) {
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const uri = `account-hub://skills/${name}/${file}`;
      const mimeType = "text/markdown";
      server.registerResource(
        file === "SKILL.md" ? name : `${name}/${file}`,
        uri,
        { description: file === "SKILL.md" ? description : `${name} – ${file}`, mimeType },
        () => ({ contents: [{ uri, mimeType, text: readSkillFile(name, file).toString("utf8") }] }),
      );
    }
  }
}
