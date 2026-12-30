// Private, one-job stdio server. No user paths, Hub account tools or network.
// Validate the manifest and bytes before advertising the only allowed operation.
import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const dir = process.argv[2];
const manifest = z
  .array(
    z.strictObject({
      part: z.string().regex(/^A[1-9]\d?-[1-9]\d?$/),
      mimeType: z.enum(["audio/wav", "audio/mpeg"]),
      hash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  )
  .min(1)
  .max(52)
  .parse(JSON.parse(await readFile(path.join(dir, "parts.json"), "utf8")));
const clips = new Map();
for (const { part, mimeType, hash } of manifest) {
  const file = path.join(dir, part + (mimeType === "audio/wav" ? ".wav" : ".mp3"));
  const st = await lstat(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 590000) throw Error("Invalid audio part");
  const bytes = await readFile(file);
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw Error("Audio part changed");
  clips.set(part, { type: "audio", mimeType, data: bytes.toString("base64") });
}
const server = new McpServer({ name: "hub-listener", version: "1" });
server.registerTool(
  "listen",
  {
    description: "Hear one assigned audio part. Use its exact ID from the request.",
    inputSchema: z.strictObject({ part: z.enum([...clips.keys()]) }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  ({ part }) => ({ content: [{ type: "text", text: part }, clips.get(part)] }),
);
await server.connect(new StdioServerTransport());
