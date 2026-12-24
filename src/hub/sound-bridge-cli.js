const maxReceipt = 1024 * 1024;
const publicJobFields = [
  "nonce",
  "kind",
  "status",
  "ok",
  "retryable",
  "startedAt",
  "finishedAt",
  "pollAfterSeconds",
  "error",
  "warning",
  "warnings",
  "wavPath",
  "mp3Path",
  "seconds",
  "clipSeconds",
  "joined",
  "sampleRate",
  "channels",
  "peakDbfs",
  "rmsDbfs",
  "nearSilent",
  "quietTailSeconds",
];

async function readReceipt(input) {
  let size = 0;
  const chunks = [];
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxReceipt) throw Error();
    chunks.push(bytes);
  }
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !(
      Array.isArray(raw.content) ||
      (raw.structuredContent &&
        typeof raw.structuredContent === "object" &&
        !Array.isArray(raw.structuredContent))
    )
  )
    throw Error();
  return raw;
}

async function writeJson(output, value) {
  const data = JSON.stringify(value) + "\n";
  await new Promise((resolve, reject) => {
    // A disconnected host must not cause an uncaught EPIPE with diagnostics.
    const failed = () => reject(Error());
    output.once("error", failed);
    output.write(data, (error) => {
      if (error) return failed();
      output.removeListener("error", failed);
      resolve();
    });
  });
}

// Private handoff for the local native Sound host, never a web or MCP method.
// The only permitted command-line parameters are the operation and Hub nonce.
export async function runSoundBridge(
  hub,
  args,
  { input = process.stdin, output = process.stdout, service } = {},
) {
  try {
    const [operation, nonce] = args;
    if (
      args.length !== 2 ||
      !["prepare", "finish"].includes(operation) ||
      typeof nonce !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(nonce) ||
      output.isTTY ||
      input.isTTY
    )
      throw Error();
    const api = service ?? (await import("./sound-extension.js"));
    if (operation === "prepare") {
      const { sourceTask, arguments: params } = await api.prepareExtension(hub, nonce);
      if (!sourceTask || !params) throw Error();
      await writeJson(output, { sourceTask, arguments: params });
      return;
    }
    const job = await api.finishExtension(hub, nonce, await readReceipt(input));
    const result = Object.fromEntries(
      publicJobFields.filter((key) => Object.hasOwn(job, key)).map((key) => [key, job[key]]),
    );
    if (job.accountId) result.accountId = hub.callId(job.accountId);
    await writeJson(output, result);
  } catch {
    // JSON parser and transport errors can contain task IDs, prompts and URLs.
    throw Error("Sound bridge operation failed.");
  }
}
