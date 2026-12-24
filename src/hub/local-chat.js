import http from "node:http";
import https from "node:https";
import { normalizeLocalBaseUrl, normalizeLocalModel } from "./local-config.js";

// Talk only to the registered loopback server. In particular, never inherit
// proxy settings, send Hub credentials or follow a redirect from the model.
async function request(baseUrl, path, data, signal, timeoutMs) {
  const url = new URL(normalizeLocalBaseUrl(baseUrl) + path);
  const limit = data ? 4 * 1024 * 1024 : 1024 * 1024;
  const timer = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timer]) : timer;
  stop.throwIfAborted();
  const body = data ? Buffer.from(JSON.stringify(data)) : null;
  const client = url.protocol === "https:" ? https : http;
  const res = await new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: body ? "POST" : "GET",
        agent: false,
        signal: stop,
        ...(url.hostname === "localhost"
          ? {
              // Race only loopback TCP connections. Node writes the HTTP
              // request once on the winning socket and never retries a POST.
              autoSelectFamily: true,
              lookup: (_name, options, cb) =>
                options.all
                  ? cb(null, [
                      { address: "127.0.0.1", family: 4 },
                      { address: "::1", family: 6 },
                    ])
                  : cb(null, "127.0.0.1", 4),
            }
          : {}),
        headers: {
          accept: "application/json",
          ...(body
            ? {
                "content-type": "application/json",
                "content-length": body.length,
              }
            : {}),
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end(body);
  }).catch((error) => {
    stop.throwIfAborted();
    if (error.code === "ECONNRESET") throw Error("Local model connection interrupted");
    if (/CERT|TLS|SSL|SELF_SIGNED/.test(error.code)) throw Error("Local model TLS verification failed");
    throw Error("Local model server unavailable. Check the Base URL and the running server.");
  });
  try {
    if (res.statusCode !== 200) throw Error("Local model server HTTP " + res.statusCode);
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      if ((size += chunk.length) > limit) throw Error("Local model response too large");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw Error("Invalid JSON from local model server");
    }
  } finally {
    res.destroy();
    stop.throwIfAborted();
  }
}

export async function listLocalModels(baseUrl, signal) {
  const response = await request(baseUrl, "/models", null, signal, 8000);
  if (!Array.isArray(response?.data)) throw Error("Expected an OpenAI-compatible model list");
  const ids = new Set();
  for (const item of response.data) {
    try {
      const id = normalizeLocalModel(item?.id);
      if (id && id === item.id) ids.add(id);
    } catch {
      // One malformed ID must not hide other usable models.
    }
  }
  return [...ids];
}

// Never store or display arbitrary server bodies, request details or hostnames.
export function localProbeFailure(error) {
  if (error.name === "TimeoutError") return "local-timeout";
  if (error.message.startsWith("Local model server unavailable")) return "local-unreachable";
  if (/^Local model server HTTP \d{3}$/.test(error.message)) return "local-http-" + error.message.slice(-3);
  if (error.message === "Local model TLS verification failed") return "local-tls";
  if (/^Invalid JSON|^Expected an OpenAI-compatible|^Local model response too large/.test(error.message))
    return "local-invalid";
  if (error.message === "Local model connection interrupted" || error.code === "ECONNRESET")
    return "local-interrupted";
  return "probe-error";
}

export async function probeLocal(account, signal) {
  try {
    const models = await listLocalModels(account.baseUrl, signal);
    return models.includes(account.model) ? "ready" : "model-missing";
  } catch (error) {
    signal?.throwIfAborted();
    return localProbeFailure(error);
  }
}

// A caller running a tool loop supplies its own per-session messages. Nothing
// is shared across requests. No tool is executed by this transport.
export async function completeLocal(account, { messages, tools, maxTokens, timeoutMs = 600000 }, signal) {
  if (account?.provider !== "local" || account.mode !== "local" || account.enabled === false)
    throw Error("An enabled local model is required");
  const model = normalizeLocalModel(account.model);
  const result = await request(
    account.baseUrl,
    "/chat/completions",
    {
      model,
      messages,
      stream: false,
      ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
      ...(maxTokens != null ? { max_tokens: maxTokens } : {}),
    },
    signal,
    timeoutMs,
  );
  const choice = result?.choices?.[0];
  if (choice?.finish_reason === "length") throw Error("Local model response truncated");
  const message = choice?.message;
  if (
    message?.role !== "assistant" ||
    !(
      (typeof message.content === "string" && message.content.trim()) ||
      (tools?.length && Array.isArray(message.tool_calls) && message.tool_calls.length)
    )
  )
    throw Error("Missing assistant answer from local model");
  const usage = {};
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    const value = result?.usage?.[key];
    if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
  }
  return { model, message, usage };
}

export async function askLocal(account, input, signal) {
  if (input.model !== undefined && input.model !== account.model)
    throw Error("The requested model does not match this local account");
  if (typeof input.prompt !== "string" || !input.prompt.trim()) throw Error("Empty local prompt");
  const { model, message, usage } = await completeLocal(
    account,
    {
      messages: [{ role: "user", content: input.prompt }],
      timeoutMs: input.timeoutMs,
    },
    signal,
  );
  return { provider: "local", model, answer: message.content, usage };
}
