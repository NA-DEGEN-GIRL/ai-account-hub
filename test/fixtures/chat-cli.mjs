#!/usr/bin/env node
import assert from "node:assert/strict";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("status") || args.includes("--status")) {
  console.log('{"loggedIn":true,"authMethod":"claude.ai"}');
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
  for (const action of ["command", "mcp", "read_file", "write_file", "read_url"])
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
  const data = Buffer.from(JSON.stringify(result) + "\n");
  const cut = Math.max(1, data.indexOf(Buffer.from("안녕")) + 1);
  process.stdout.write(data.subarray(0, cut));
  process.stdout.write(data.subarray(cut));
}
