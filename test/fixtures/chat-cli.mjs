#!/usr/bin/env node
import assert from "node:assert/strict";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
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
