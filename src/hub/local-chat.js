import http from "node:http";
import https from "node:https";
import { LlmRouterError } from "../runtime.js";
import { localEffort, localTokenUsage, normalizeLocalBaseUrl, normalizeLocalModel } from "./local-config.js";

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
    if (res.statusCode !== 200) {
      const status = "Local model server HTTP " + res.statusCode;
      if (
        [400, 413, 415, 422].includes(res.statusCode) &&
        data?.messages?.some(
          (m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url"),
        )
      )
        throw new LlmRouterError(status + ". Check vision support and image limits. No text-only retry.", {
          code: "LOCAL_IMAGE_REQUEST_REJECTED",
          retryable: false,
        });
      throw Error(status);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      if ((size += chunk.length) > limit) throw Error("Local model response too large");
      chunks.push(chunk);
    }
    try {
      // Some compatible servers explicitly report a normalized effective effort.
      // Never copy arbitrary response headers or trust a value outside the enum.
      const applied = localEffort.safeParse(res.headers["x-local-llm-reasoning-effort"]);
      return {
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        appliedEffort: applied.success ? applied.data : undefined,
      };
    } catch {
      throw Error("Invalid JSON from local model server");
    }
  } finally {
    res.destroy();
    stop.throwIfAborted();
  }
}

export async function localModelCatalog(baseUrl, signal) {
  const { body: response } = await request(baseUrl, "/models", null, signal, 8000);
  if (!Array.isArray(response?.data)) throw Error("Expected an OpenAI-compatible model list");
  const ids = new Set();
  const modelDetails = [];
  for (const item of response.data) {
    try {
      const id = normalizeLocalModel(item?.id);
      if (!id || id !== item.id || ids.has(id)) continue;
      ids.add(id);
      const levels = Array.isArray(item.reasoning_efforts) ? item.reasoning_efforts : [];
      const efforts = [
        ...new Set(
          levels.map((level) => level?.value ?? level).filter((level) => localEffort.options.includes(level)),
        ),
      ];
      const advertised = item.default_reasoning_effort;
      const defaultEffort = localEffort.options.includes(advertised) ? advertised : null;
      modelDetails.push({ id, efforts, defaultEffort });
    } catch {
      // One malformed ID must not hide other usable models.
    }
  }
  return { models: [...ids], modelDetails };
}

export async function listLocalModels(baseUrl, signal) {
  return (await localModelCatalog(baseUrl, signal)).models;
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
export async function completeLocal(
  account,
  { messages, tools, maxTokens, effort, timeoutMs = 600000, requireStop = false },
  signal,
) {
  if (account?.provider !== "local" || account.mode !== "local" || account.enabled === false)
    throw Error("An enabled local model is required");
  const model = normalizeLocalModel(account.model);
  if (maxTokens != null && (!Number.isSafeInteger(maxTokens) || maxTokens < 1))
    throw Error("maxTokens must be a positive integer");
  const requestedEffort = localEffort.optional().parse(effort ?? account.effort ?? undefined);
  const { body: result, appliedEffort } = await request(
    account.baseUrl,
    "/chat/completions",
    {
      model,
      messages,
      stream: false,
      ...(requestedEffort ? { reasoning_effort: requestedEffort } : {}),
      ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
      ...(maxTokens != null ? { max_tokens: maxTokens } : {}),
    },
    signal,
    timeoutMs,
  );
  const choice = result?.choices?.[0];
  const info = {
    model,
    usage: localTokenUsage(result?.usage),
    ...(requestedEffort ? { requestedEffort } : {}),
    ...(appliedEffort ? { appliedEffort } : {}),
  };
  // A length stop may contain unfinished tool arguments. Never publish them,
  // resubmit the request or silently change the model's reasoning mode.
  if (choice?.finish_reason === "length")
    throw new LlmRouterError("Local model response truncated (finish_reason=length)", {
      ...info,
      provider: "local",
      code: "LOCAL_RESPONSE_TRUNCATED",
      finishReason: "length",
      maxTokens: maxTokens ?? null,
      retryable: false,
    });
  const message = choice?.message;
  if (
    !tools?.length &&
    (choice?.finish_reason === "tool_calls" ||
      choice?.finish_reason === "function_call" ||
      message?.function_call != null ||
      (message?.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length)))
  )
    throw new LlmRouterError("Unexpected tool request from a text-only model call. Nothing executed.", {
      code: "CHAT_POLICY_MISMATCH",
      retryable: false,
    });
  if (requireStop && choice?.finish_reason !== "stop")
    throw new LlmRouterError("The local server did not confirm a complete answer.", {
      code: "CHAT_INCOMPLETE",
      retryable: false,
    });
  if (
    message?.role !== "assistant" ||
    !(
      (typeof message.content === "string" && message.content.trim()) ||
      (tools?.length && Array.isArray(message.tool_calls) && message.tool_calls.length)
    )
  )
    throw Error("Missing assistant answer from local model");
  const finish = choice.finish_reason;
  return {
    ...info,
    message,
    ...(["stop", "tool_calls"].includes(finish) ? { finishReason: finish } : {}),
  };
}

export async function askLocal(account, input, signal) {
  if (input.model !== undefined && input.model !== account.model)
    throw Error("The requested model does not match this local account");
  if (typeof input.prompt !== "string" || !input.prompt.trim()) throw Error("Empty local prompt");
  const content = input.images?.length
    ? [
        { type: "text", text: input.prompt },
        ...input.images.map(({ data, format }) => ({
          type: "image_url",
          image_url: { url: "data:image/" + format + ";base64," + data.toString("base64") },
        })),
      ]
    : input.prompt;
  const { message, ...info } = await completeLocal(
    account,
    {
      messages: [...(input.history ?? []), { role: "user", content }],
      requireStop: input.requireStop,
      effort: input.effort,
      timeoutMs: input.timeoutMs,
    },
    signal,
  );
  return { provider: "local", ...info, answer: message.content };
}
