#!/usr/bin/env node
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
if (args.includes("--prompt-file")) {
  const grok = args.includes("--verbatim");
  const model = grok ? "grok-test" : "muse-test";
  const id = randomUUID();
  const prompt = readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8");
  assert.doesNotMatch(prompt, /@/);
  assert.ok(
    !args.includes("--trust-workspace") && !args.includes("--resume") && !args.includes("--session-id"),
  );
  assert.equal(existsSync(".mcp.json"), false);
  assert.equal(process.env[grok ? "XAI_API_KEY" : "META_API_KEY"], "synthetic-key");
  assert.equal(process.env[grok ? "META_API_KEY" : "XAI_API_KEY"], undefined);
  const history = JSON.parse(prompt.split("\n").at(-1));
  const request = history.at(-1).content.request;
  if (request.includes("FOLLOW_UP")) {
    assert.deepEqual(
      history.map((item) => item.role),
      ["user", "assistant", "user"],
    );
    assert.match(history[0].content.readOnlyReferences[0].content, /file-내용 @Image1/);
    assert.equal(history[1].content, "saw @Image1");
  } else assert.equal(history.length, 1);
  const answer = request.includes("REPLACE_TEXT")
    ? JSON.stringify({ answer: "done", changes: [{ before: "file-내용", after: "edited" }] })
    : request.includes("FOLLOW_UP")
      ? "remembered"
      : "saw @Image1";
  const send = (e) =>
    console.log(JSON.stringify(grok ? { ...e, session_id: id } : { ...e, stream: { kind: "session", id } }));
  send(
    grok
      ? { type: "system", subtype: "init", tools: [], mcp_servers: [], model, permissionMode: "dontAsk" }
      : { payload_type: "run.model.configured", payload: { provider_id: "meta", model_id: model } },
  );
  if (request.includes("BAD_JSON")) console.log("private-payload");
  if (request.includes("CLI_FAILURE"))
    send(
      grok
        ? { type: "result", subtype: "error", is_error: true, result: "private-payload" }
        : { payload_type: "run.terminal.failed", payload: { terminal: "failed", text: "private-payload" } },
    );
  if (request.includes("TOOL_ATTEMPT"))
    send(
      grok
        ? { type: "user", message: { content: [{ type: "tool_result" }] } }
        : { payload_type: "tool.result", payload: {} },
    );
  if (!grok) {
    const task_id = randomUUID();
    for (const kind of ["proposed", "accepted", "side_effect_intent", "started", "completed"])
      send({
        payload_type: "task.lifecycle." + kind,
        payload: {
          task_id,
          event: { task_id, kind, task_kind: "model.meta.response", operation: "model.meta.response" },
        },
      });
  }
  if (grok)
    send({
      type: "assistant",
      message: {
        role: "assistant",
        model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: answer }],
      },
    });
  const terminal = grok
    ? {
        type: "result",
        result: answer,
        num_turns: 1,
        subtype: "success",
        stop_reason: "end_turn",
        is_error: false,
      }
    : { payload_type: "run.terminal.completed", payload: { terminal: "completed", text: answer } };
  if (!request.includes("NO_RESULT")) send(terminal);
  if (request.includes("EXTRA_RESULT")) send(terminal);
  if (request.includes("FAILED_EXIT")) process.exitCode = 1;
  console.error("private-payload");
  process.exit(process.exitCode ?? 0);
}
if (args.includes("status") || args.includes("--status")) {
  console.log('{"loggedIn":true,"authMethod":"claude.ai"}');
  process.exit(0);
}
if (args.includes("app-server")) {
  assert.deepEqual(args, ["app-server", "--listen", "stdio://"]);
  const send = (value) => console.log(JSON.stringify(value));
  const threadId = "private-id";
  let n = 0,
    model;
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    if (method === "initialize") {
      assert.equal(params.capabilities.experimentalApi, true);
      send({ id, result: {} });
    } else if (method === "account/read") {
      send({ id, result: { account: { type: "chatgpt" } } });
    } else if (method === "thread/start") {
      model = params.model;
      assert.equal(params.isolatedDynamicTools, true);
      assert.equal(params.ephemeral, true);
      assert.equal(params.sandbox, "read-only");
      assert.equal(params.approvalPolicy, "never");
      assert.equal(params.allowProviderModelFallback, false);
      assert.deepEqual(params.dynamicTools, []);
      assert.deepEqual(params.environments, []);
      assert.ok(!JSON.stringify(params).includes("private-payload"));
      send({
        id,
        result: {
          model,
          thread: { id: threadId, ephemeral: true },
          ...(model === "old" ? {} : { isolatedDynamicTools: model !== "unsafe" }),
          approvalPolicy: "never",
          sandbox: { type: "readOnly" },
        },
      });
    } else if (method === "turn/start") {
      assert.equal(params.threadId, threadId);
      assert.equal(params.effort, "high");
      const prompt = params.input[0].text,
        turnId = String(++n);
      const started = { threadId, turn: { id: turnId, status: "inProgress" } };
      if (n === 1) send({ method: "turn/started", params: started });
      const queuedLoss = prompt.includes("QUEUED_LOSS");
      const confirm = () => send({ id, result: { turn: started.turn } });
      if (!queuedLoss) confirm();
      if (n !== 1) send({ method: "turn/started", params: started });
      if (prompt.includes("APPROVAL"))
        send({ id: 999, method: "item/commandExecution/requestApproval", params: {} });
      if (prompt.includes("TOOL"))
        send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution" } } });
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "private-payload",
          },
        },
      });
      const text = queuedLoss
        ? JSON.stringify({ answer: "updated", changes: [{ before: "test-content", after: "new-content" }] })
        : "reply " + n + " 안녕" + (prompt.includes("test-content") ? " read" : "");
      send({
        method: "item/completed",
        params: { threadId, turnId, item: { type: "agentMessage", phase: "final_answer", text } },
      });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: prompt.includes("STALE") ? "other" : turnId,
            status: prompt.includes("ABORT") ? "interrupted" : "completed",
          },
        },
      });
      if (queuedLoss) {
        // The turn RPC arrives last. Drain the result and a stale command
        // together to exercise loss of isolation before an edit is applied.
        send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution" } } });
        confirm();
      }
    } else assert.equal(method, "initialized");
  }
  process.exit(0);
}

const agy = args.includes("--no-server");
const arg = (key) => args[args.indexOf(key) + 1];
assert.equal(arg("--input-format"), "stream-json");
assert.equal(arg("--output-format"), "stream-json");
assert.ok(args.includes("--disable-slash-commands"));
assert.ok(!args.includes("--dangerously-skip-permissions"));
if (agy) {
  const { deny } = JSON.parse(arg("--settings")).permissions;
  for (const action of [
    "command",
    "unsandboxed",
    "mcp",
    "read_file",
    "write_file",
    "read_url",
    "execute_url",
    "download_url",
  ])
    assert.ok(deny.includes(action + "(*)"));
} else {
  assert.equal(arg("--tools"), "");
  assert.equal(arg("--permission-mode"), "dontAsk");
  assert.ok(args.includes("--safe-mode") && args.includes("--strict-mcp-config"));
  assert.equal(arg("--disallowedTools"), "mcp__*");
}
let turn = 0;
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const text = message.message.content;
  assert.equal(agy ? message.event : message.type, "user");
  const model = arg("--model");
  const id = text.includes("WRONG_ID") ? "other" : "private-id";
  if (!turn++)
    emit(
      agy
        ? { event: "init", init: { model } }
        : { type: "system", subtype: "init", model, tools: text.includes("BAD_POLICY") ? ["Bash"] : [] },
    );
  if (text.includes("DISCONNECT")) process.exit(1);
  if (text.includes("MALFORMED")) {
    process.stdout.write("bad-json\n");
    continue;
  }
  if (text.includes("SLOW")) await new Promise((resolve) => setTimeout(resolve, 600));
  if (text.includes("DENY") || text.includes("BAD_TOOL")) {
    const step = { step_index: 2, tool_name: "run_command", step_type: "tool" };
    emit({ event: "step_update", step_update: { ...step, state: "ACTIVE" } });
    emit({
      event: "step_update",
      step_update: {
        ...step,
        state: text.includes("DENY") ? "ERROR" : "DONE",
        tool_info: text.includes("DENY")
          ? {
              error: {
                type: "TOOL_ERROR",
                message: "permission check failed: Permission denied for command(private-payload)",
              },
            }
          : {},
      },
    });
  }
  let answer = "reply " + turn + " 안녕";
  if (text.includes("Read-only references") && text.includes("test-content")) answer += " read";
  if (text.includes("Only editable document") && !text.includes("TRUNCATED"))
    answer = JSON.stringify({
      answer: "updated",
      changes: [{ before: "test-content", after: "new-content" }],
    });
  const result = agy
    ? { event: "result", result: { status: "SUCCESS", conversation_id: id, response: answer } }
    : { type: "result", session_id: id, is_error: false, result: answer };
  if (text.includes("AFTER_RESULT")) {
    const late = agy
      ? { event: "step_update", step_update: { tool_name: "run_command", state: "DONE" } }
      : { type: "assistant", message: { content: [{ type: "tool_use" }] } };
    process.stdout.write(JSON.stringify(result) + "\n" + JSON.stringify(late) + "\n");
    continue;
  }
  const data = Buffer.from(JSON.stringify(result) + "\n");
  const cut = Math.max(1, data.indexOf(Buffer.from("안녕")) + 1);
  process.stdout.write(data.subarray(0, cut));
  process.stdout.write(data.subarray(cut));
  if (text.includes("LATE_CALL"))
    setTimeout(
      () =>
        emit(
          agy
            ? { event: "step_update", step_update: { tool_name: "run_command", state: "DONE" } }
            : { type: "assistant", message: { content: [{ type: "tool_use" }] } },
        ),
      40,
    );
}
