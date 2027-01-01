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
          // Optional loopback extension. Plain OpenAI-compatible servers can
          // ignore it. Studio rechecks readiness when reserving the engine.
          ...(body ? { "x-local-llm-require-loaded": "1" } : { "x-local-llm-include-runtime": "1" }),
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
    // An unsupported protocol upgrade can close without a response or error.
    // Once response headers have arrived the promise is already settled.
    req.once("close", () => reject(Object.assign(Error("Connection closed"), { code: "ECONNRESET" })));
    req.end(body);
  }).catch((error) => {
    stop.throwIfAborted();
    if (/CERT|TLS|SSL|SELF_SIGNED/.test(error.code)) throw Error("Local model TLS verification failed");
    if (error.code?.startsWith("HPE_")) throw Error("Invalid HTTP from local model server");
    if (error.code === "ECONNREFUSED" && (!error.errors || error.errors.every((e) => e.code === "ECONNREFUSED"))) {
      const message = "Local model server unavailable. Check the Base URL and the running server.";
      if (data?.tools?.length)
        throw new LlmRouterError(message, { code: "LOCAL_SERVER_UNAVAILABLE", retryable: false });
      throw Error(message);
    }
    throw Error("Local model connection interrupted");
  });
  try {
    if (res.statusCode !== 200) {
      const status = "Local model server HTTP " + res.statusCode;
      if (data && res.statusCode === 409)
        throw new LlmRouterError(status + ". Check that the requested model is still loaded. No retry.", {
          code: "LOCAL_MODEL_CONFLICT",
          retryable: false,
        });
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
      if (data?.tools?.length && [400, 413, 415, 422].includes(res.statusCode))
        throw new LlmRouterError(status + ". Check Chat Completions function calling and server input limits. No retry.", {
          code: "LOCAL_TOOLS_REJECTED",
          retryable: false,
        });
      if (data?.tools?.length)
        throw new LlmRouterError(status, { code: "LOCAL_SERVER_HTTP", retryable: false });
      throw Error(status);
    }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of res) {
        if ((size += chunk.length) > limit) break;
        chunks.push(chunk);
      }
    } catch (error) {
      if (error.code?.startsWith("HPE_")) throw Error("Invalid HTTP from local model server");
      throw Error("Local model connection interrupted");
    }
    if (size > limit) throw Error("Local model response too large");
    if (!res.complete) throw Error("Local model connection interrupted");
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
  const ids = new Map();
  const hasRuntime = response.data.some((row) => row && Object.hasOwn(row, "loaded"));
  const modelDetails = [];
  for (const item of response.data) {
    let id;
    try {
      id = normalizeLocalModel(item?.id);
    } catch {
      // One malformed ID must not hide other usable models.
      continue;
    }
    if (id !== item.id) continue;
    // Only a catalog with no runtime information at all is a legacy list.
    // Conflicting duplicates or partial flags cannot prove readiness.
    if ((hasRuntime && typeof item.loaded !== "boolean") || (ids.has(id) && ids.get(id) !== item.loaded))
      throw Error("Expected an OpenAI-compatible model list with consistent load state");
    if (ids.has(id)) continue;
    ids.set(id, item.loaded);
    const levels = Array.isArray(item.reasoning_efforts) ? item.reasoning_efforts : [];
    const efforts = [
      ...new Set(
        levels.map((level) => level?.value ?? level).filter((level) => localEffort.options.includes(level)),
      ),
    ];
    const advertised = item.default_reasoning_effort;
    const defaultEffort = localEffort.options.includes(advertised) ? advertised : null;
    const context = item.max_model_len ?? item.context_length ?? item.max_context_length;
    modelDetails.push({
      id, efforts, defaultEffort,
      ...(hasRuntime ? { loaded: item.loaded } : {}),
      ...(Number.isSafeInteger(context) && context > 0 ? { contextTokens: context } : {}),
    });
  }
  return { models: [...ids.keys()], modelDetails };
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
  if (/^Invalid (JSON|HTTP)|^Expected an OpenAI-compatible|^Local model response too large/.test(error.message))
    return "local-invalid";
  if (error.message === "Local model connection interrupted" || error.code === "ECONNRESET")
    return "local-interrupted";
  return "probe-error";
}

export async function probeLocal(account, signal, selection, runtime) {
  try {
    const { modelDetails } = await localModelCatalog(account.baseUrl, signal);
    const item = modelDetails.find((row) => row.id === account.model);
    if (!item) return "model-missing";
    if (item.loaded === false) return "model-unloaded";
    if (selection) {
      // A second catalog may no longer justify the automatic choice. Only
      // compare IDs eligible on this endpoint, not every replica on disk.
      const ids = selection.modelsByUrl.get(account.baseUrl);
      if (selection.confirmed && item.loaded !== true) return "model-state-changed";
      const competing = modelDetails.some((row) => {
        if (row.id === item.id || !ids.has(row.id)) return false;
        return item.loaded === true ? row.loaded === true : row.loaded !== false;
      });
      if (competing) return "model-state-changed";
    }
    if (runtime && item.contextTokens) runtime.contextTokens = item.contextTokens;
    return "ready";
  } catch (error) {
    signal?.throwIfAborted();
    return localProbeFailure(error);
  }
}

function validToolCall(call) {
  return call?.type === "function" &&
    typeof call.id === "string" && call.id.length > 0 &&
    typeof call.function?.name === "string" && call.function.name.length > 0 &&
    typeof call.function.arguments === "string";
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
  const choice = Array.isArray(result?.choices) ? result.choices[0] : undefined;
  if (result?.model != null && result.model !== model)
    throw new LlmRouterError("Local server returned a different Model ID. Answer withheld. No retry.", {
      code: "LOCAL_MODEL_MISMATCH",
      retryable: false,
    });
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
  const finish = choice?.finish_reason;
  if ((requireStop && finish !== "stop") ||
      (finish != null && finish !== "stop" && !(tools?.length && finish === "tool_calls")))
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
  if (tools?.length) {
    const calls = message.tool_calls ?? [];
    if (message.function_call != null || !Array.isArray(calls) ||
        (finish === "tool_calls" && !calls.length) || !calls.every(validToolCall))
      throw new LlmRouterError("Invalid local tool request. Nothing executed.", {
        code: "CHAT_POLICY_MISMATCH",
        retryable: false,
      });
  }
  return {
    ...info,
    message,
    ...(["stop", "tool_calls"].includes(finish) ? { finishReason: finish } : {}),
  };
}

export function localUserMessage(account, input) {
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
  return { role: "user", content };
}

export async function askLocal(account, input, signal) {
  const { message, ...info } = await completeLocal(
    account,
    {
      messages: [...(input.history ?? []), localUserMessage(account, input)],
      requireStop: input.requireStop,
      effort: input.effort,
      timeoutMs: input.timeoutMs,
    },
    signal,
  );
  return { provider: "local", ...info, answer: message.content };
}
