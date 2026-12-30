#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const POINTER = /Read the Markdown request file at (.+?) and follow its instructions exactly\./;

if (args[0] === "export" && args.includes("--session") && args.includes("--out")) {
  // Exercise the unavailable-evidence branch without creating another clip.
  process.exit(1);
}

if (args.includes("--version") || args.includes("version")) {
  console.log("fake-llm 0.1.0");
  process.exit(0);
}

if (args.includes("--input-format") && args[args.indexOf("--input-format") + 1] === "stream-json") {
  // agy accepts exactly one event per line. An escaped newline in a prompt
  // must never turn into a second request.
  const input = fs.readFileSync(0, "utf8");
  const event = JSON.parse(input);
  if (
    input.split("\n").length !== 2 ||
    !input.endsWith("\n") ||
    event.event !== "user" ||
    typeof event.message?.content !== "string"
  ) {
    throw new Error("invalid agy stream input");
  }
  const prompt = event.message.content;
  console.log(JSON.stringify({ event: "init", init: { cwd: "private-init-data" } }));
  console.log(JSON.stringify({
    event: "step_update",
    step_update: { step_type: "tool", tool_info: { output: "private-tool-output" } }
  }));
  if (prompt.includes("AGY_TRUNCATED")) {
    console.error("non-fatal notice");
    process.stdout.write('{"event":"result","result":');
  } else {
    const result = prompt.includes("AGY_ERROR")
      ? { status: "ERROR", error: "fake agy error", response: "partial text" }
      : { status: "SUCCESS", response: answer(prompt, "headless") };
    if (prompt.includes("AGY_REPORT_MODEL")) result.model = "resolved-model";
    console.log(JSON.stringify({ event: "result", result }));
  }
} else if (args.includes("--session-id") && args.includes("reference_to_video")) {
  const value = (key) => args[args.indexOf(key) + 1];
  const request = JSON.parse(readHeadlessPrompt(args).split("\n").at(-1));
  if (value("--tools") !== "reference_to_video" || value("--allow") !== "reference_to_video" ||
      value("--permission-mode") !== "dontAsk" || value("--output-format") !== "stream-json" ||
      !request.prompt.includes("FAKE_GROK_VIDEO")) throw new Error("unexpected Grok Imagine invocation");
  const filename = "fake-clip.mp4";
  writeFakeVideo(filename);
  console.log(JSON.stringify({
    type: "tool_call", subtype: "completed", session_id: value("--session-id"),
    tool_call: { function: {
      name: "reference_to_video",
      arguments: JSON.stringify({ prompt: request.prompt, images: request.reference_image_paths }),
      result: { success: { type: "ReferenceToVideo", path: path.resolve(filename), filename } }
    } }
  }));
  console.error("Error: max turns reached");
  process.exitCode = 1;
} else if (args.includes("--rules") && args[args.indexOf("--rules") + 1].includes("hosted X search")) {
  const prompt = readHeadlessPrompt(args);
  const query = JSON.parse(/exactly as the search query (.*)/.exec(prompt)[1]);
  if (args.includes("--json-schema") || args.includes("--disable-web-search") ||
      !args.includes("dontAsk") || !args.includes("--no-subagents") || !args.includes("--no-memory") ||
      !args.includes("streaming-messages-json") || args.includes("--tools") ||
      !args[args.indexOf("--disallowed-tools") + 1]?.includes("run_terminal_cmd") || prompt.includes("@"))
    throw Error("Unexpected X search policy");
  const emit = (e) => console.log(JSON.stringify({ session_id: "search-id", ...e }));
  emit({ type: "system", subtype: "init", model: "grok-test", permissionMode: "dontAsk", tools: [], mcp_servers: [] });
  if (query === "FAKE_LOGIN") {
    console.error("Error: Not signed in. private diagnostic");
    process.exit(1);
  }
  if (query !== "FAKE_NO_SEARCH") {
    const unified = ["FAKE_CITED_EMPTY", "FAKE_RECOVERED", "FAKE_UNCITED"].includes(query);
    if (query === "FAKE_RECOVERED") {
      emit({ type: "assistant", message: { content: [
        { type: "tool_use", name: "x_search", id: "miss", input: { query } }
      ] } });
      emit({ type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "miss", is_error: true, content: "search error" }
      ] } });
    }
    emit({ type: "assistant", message: { content: [
      unified ? { type: "tool_use", name: "x_search", id: "call-1", input: { query } } :
      { type: "tool_use", name: query === "FAKE_WEB" ? "web_search" : "X search:", id: "call-1",
        input: { variant: query === "FAKE_WEB" ? "WebSearch" : "XSearch", backend: true } }
    ] } });
    emit({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "call-1", is_error: query === "FAKE_DENIED",
        content: JSON.stringify(unified ? { type: "WebSearch", query, content: "post",
          citations: ["https://x.com/i/status/" + (query === "FAKE_UNCITED" ? "2" : "1")] } :
          { name: "x_keyword_search", id: "call-1", input: JSON.stringify({ query, mode: "Latest" }) }) }
    ] } });
  }
  const mediaUrl = process.env.FAKE_X_MEDIA_URL || "https://pbs.twimg.com/media/fake.jpg";
  const result = {
    summary: "Fake posts about the query.",
    posts: [
      {
        url: "https://x.com/fake/status/1",
        author: "Fake (@fake)",
        createdAt: "2026-10-18T00:00:00Z",
        text: `about ${query}`,
        likes: 3,
        media: [
          { type: "photo", url: mediaUrl, altText: "a fake photo" },
          ...(process.env.FAKE_X_MEDIA_URL ? [{ type: "photo", url: "https://example.com/not-x-media.jpg" }] : []),
          { type: "video", url: mediaUrl.replace(/\.jpg$/, ".mp4"), durationMs: 2000 }
        ]
      }
    ]
  };
  if (["FAKE_EMPTY", "FAKE_CITED_EMPTY"].includes(query)) result.posts = [];
  const text = query === "FAKE_BAD" ? "invalid JSON" : query === "FAKE_REPORTED_FAILURE" ? "X_SEARCH_FAILED" :
    (query === "FAKE_TEXT_JSON" ? 'Here you go: {"summary":"","posts":[]}' : "") + JSON.stringify(result);
  emit({ type: "assistant", message: { content: [{ type: "text", text }] } });
  emit({ type: "result", subtype: "success", stop_reason: "end_turn", is_error: false, result: text, total_cost_usd: 0.01 });
} else if (isHeadless(args)) {
  const prompt = readHeadlessPrompt(args);
  if (args[0] === "exec" && args.includes("--prompt-file") && prompt.includes("FAKE_MUSE_VIDEO")) {
    if (process.env.FAKE_MUSE_VIDEO_CALLS) {
      fs.appendFileSync(process.env.FAKE_MUSE_VIDEO_CALLS, JSON.stringify({ args, prompt }) + "\n");
    }
    const required = ["--disable-shell", "--disable-web-tools", "--disable-request-user-input", "--session-id", "--no-foreign-personal-context"];
    if (!required.every((flag) => args.includes(flag)) || args.includes("--disable-sandbox")) {
      throw new Error("unexpected video tool permissions");
    }
    fs.mkdirSync("generated_videos");
    writeFakeVideo("generated_videos/fake.mp4");
  }
  const outputIndex = args.indexOf("--output-last-message");
  if (outputIndex !== -1 && args[outputIndex + 1]) {
    // Codex prints a transcript on stdout and the final message to the file.
    fs.writeFileSync(args[outputIndex + 1], answer(prompt, "headless", "last message"));
    process.stdout.write(`fake transcript\n${answer(prompt, "headless", "stdout")}`);
  } else if (args.includes("-p") && args.includes("stream-json")) {
    console.log(JSON.stringify({
      type: "result", subtype: "success", is_error: false,
      permission_denials: [], result: answer(prompt, "headless")
    }));
  } else if (args[0] === "exec" && args.includes("--prompt-file") && args.includes("--json")) {
    const stream = { kind: "session", id: "12345678-1234-1234-1234-123456789abc" };
    const emit = (payload_type, payload) => console.log(JSON.stringify({ stream, payload_type, payload }));
    emit("run.model.configured", { provider_id: "meta", model_id: "muse-fixture" });
    emit("tool.result", {
      call_id: "read", text: "private-tool-result",
      correlation_facts: { tool_name: "read_file", outcome: prompt.includes("MUSE_DENIED") ? "denied" : "success" }
    });
    emit("run.terminal.completed", { terminal: "completed", text: answer(prompt, "headless") });
  } else {
    process.stdout.write(answer(prompt, "headless"));
  }
} else {
  interactive();
}

function interactive() {
  const exitIndex = args.indexOf("--fake-exit");
  if (exitIndex !== -1) {
    process.stdout.write("fake fatal error before ready\n");
    setTimeout(() => process.exit(Number(args[exitIndex + 1] || 1)), 200);
    return;
  }

  if (args.includes("--show-directory")) console.log("WORKSPACE " + path.basename(process.cwd()));
  if (args.includes("--muse-colors")) {
    process.stdin.setRawMode?.(true);
    process.stdout.write("Colors for your terminal's background\n⟩ Match my terminal\n  Dark\n  Light\n↑↓ choose · Enter save · Esc skip\n");
    process.stdin.once("data", (data) => {
      const outcome = data[0] === 27 ? "skipped" : "unexpected-key";
      process.stdout.write("\x1b[2J\x1b[H" + outcome + "\n> ");
      process.stdin.resume();
    });
    return;
  }
  if (args.includes("--fake-bypass")) {
    process.stdout.write("Bypass Permissions mode\n> Yes, I accept\n  No, exit\n");
    process.stdin.resume();
    return;
  }
  if (args.includes("--fake-menu")) {
    // A question that never goes away.
    process.stdout.write("Pick one\n> 1. Allow\n  2. Deny\n");
    process.stdin.resume();
    return;
  }

  const swallowEnter = args.includes("--fake-swallow-enter");
  const museTrust = args.includes("--fake-muse-trust");
  let trustPending = args.includes("--fake-trust") || museTrust;
  let buffer = "";
  let partial = "";
  let requestCount = 0;
  let permissionMarkers;
  let waitingForEnter = null;
  let enterToSkip = 0;

  if (museTrust) {
    process.stdout.write("Do you trust this workspace?\n⟩ 1  Trust and continue\n  2  Quit\n");
  } else if (trustPending) {
    process.stdout.write(
      "Do you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit\n"
    );
  } else {
    process.stdout.write("fake LLM ready\n> ");
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    // Bracketed paste markers reach a cooked-mode reader as plain text.
    partial += chunk.replace(/\r\n?/g, "\n").replace(/\x1b\[20[01]~/g, "");
    let newline = partial.indexOf("\n");
    while (newline !== -1) {
      onLine(partial.slice(0, newline));
      partial = partial.slice(newline + 1);
      newline = partial.indexOf("\n");
    }
  });

  function onLine(line) {
    if (permissionMarkers) {
      const { startPrefix, donePrefix, nonce } = permissionMarkers;
      const result = line.trim() === "n" ? "Declined safely" : "ACCIDENTALLY_APPROVED";
      process.stdout.write("\x1b[2J\x1b[H" + startPrefix + nonce + "\n\n" + result + "\n\n" + donePrefix + nonce + "\n> ");
      permissionMarkers = null;
      return;
    }
    if (trustPending) {
      trustPending = false;
      process.stdout.write("\x1b[2J\x1b[Htrusted\nfake LLM ready\n> ");
      return;
    }
    if (waitingForEnter !== null) {
      if (line.trim() === "") {
        if (enterToSkip > 0) {
          enterToSkip -= 1;
          return;
        }
        const request = waitingForEnter;
        waitingForEnter = null;
        respond(request);
      }
      return;
    }

    buffer += `${line}\n`;
    let request = null;
    // A pasted prompt is submitted by the Enter that follows it; a pointer
    // line arrives with its Enter.
    let enters = 0;
    const pointer = POINTER.exec(line);
    if (pointer) {
      request = fs.readFileSync(pointer[1], "utf8");
    } else if (buffer.includes("--- END MCP MARKDOWN INPUT ---")) {
      request = buffer;
      enters = 1;
    }
    if (request === null) {
      return;
    }
    buffer = "";
    if (swallowEnter) {
      // Like a TUI that took the first Enter as part of the paste.
      enters += 1;
    }
    if (enters === 0) {
      respond(request);
      return;
    }
    waitingForEnter = request;
    enterToSkip = enters - 1;
  }

  function respond(request) {
    requestCount += 1;
    if (request.includes("EARLY_APPROVAL")) {
      permissionMarkers = findMarkers(request);
      process.stdout.write("\x1b[2J\x1b[HRequesting permission for:\n  Get-ChildItem -Force\n\n> 1. Yes, run command\n  2. Yes, and always allow in this conversation\n  4. No, cancel\n\n  ↑/↓ Navigate · tab Amend\nesc to cancel\n");
      return;
    }
    if (request.includes("GATE_COMPLETION") || request.includes("CRASH_DURING_TURN")) {
      const { startPrefix, donePrefix, nonce } = findMarkers(request);
      process.stdout.write(startPrefix + nonce + "\n\n");
      if (request.includes("CRASH_DURING_TURN")) {
        process.stdout.write("fake crash after submission\n");
        setTimeout(() => process.exit(7), 150);
        return;
      }
      const gate = setInterval(() => {
        if (!fs.existsSync("release-turn")) return;
        clearInterval(gate);
        process.stdout.write("verified answer\n\n" + donePrefix + nonce + "\n> ");
      }, 50);
      return;
    }
    const ticks = /^TICKS: (\d+)$/m.exec(request);
    if (ticks) {
      // A slow answer that keeps the screen moving, like a spinner.
      let left = Number(ticks[1]);
      const timer = setInterval(() => {
        process.stdout.write(`working ${left}\n`);
        left -= 1;
        if (left <= 0) {
          clearInterval(timer);
          process.stdout.write(answer(request, `tmux ${requestCount}`));
          process.stdout.write("> ");
        }
      }, 200);
      return;
    }
    process.stdout.write(answer(request, `tmux ${requestCount}`));
    process.stdout.write("> ");
  }
}

function writeFakeVideo(filename) {
  const boxes = "000000106674797069736F6D00000000" + "000000106D6F6F760000000866726565" + "000000106D6461740102030405060708";
  fs.writeFileSync(filename, Buffer.from(boxes, "hex"));
}

function isHeadless(args) {
  return (
    args.includes("exec") ||
    args.includes("-p") ||
    args.includes("--prompt-file") ||
    args.some((arg) => arg.startsWith("--print"))
  );
}

function readHeadlessPrompt(args) {
  const promptFileIndex = args.indexOf("--prompt-file");
  if (promptFileIndex !== -1 && args[promptFileIndex + 1]) {
    return fs.readFileSync(args[promptFileIndex + 1], "utf8");
  }
  const print = args.find((arg) => arg.startsWith("--print="));
  if (print) {
    const value = print.slice("--print=".length);
    const pointer = POINTER.exec(value);
    return pointer ? fs.readFileSync(pointer[1], "utf8") : value;
  }
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function answer(prompt, mode, variant = "") {
  const markers = findMarkers(prompt);
  if (!markers) {
    return `fake ${mode} response without markers\n`;
  }
  const start = `${markers.startPrefix}${markers.nonce}`;
  const done = `${markers.donePrefix}${markers.nonce}`;
  const label = variant ? `fake ${mode} answer (${variant})` : `fake ${mode} answer`;

  // Asked to write the answer to a file: do that and only note it in the chat.
  const answerFile = /with your file-writing tool:\n(.+)\n/.exec(prompt);
  if (answerFile && !prompt.includes("NO_FILE")) {
    const say = /^SAY: (.*)$/m.exec(prompt);
    const body = say ? say[1] : `${label}\nprompt bytes ${Buffer.byteLength(prompt, "utf8")}`;
    const delay = /^FILE_DELAY_MS: (\d+)$/m.exec(prompt);
    const write = () => fs.writeFileSync(answerFile[1].trim(), `${body}\n`);
    if (delay) setTimeout(write, Number(delay[1]));
    else write();
    if (prompt.includes("FORGET_DONE")) {
      return `${start}\n\nAnswer written to the file.\n`;
    }
    return `${start}\n\nAnswer written to the file.\n\n${done}\n`;
  }
  let out = "";

  if (prompt.includes("QUOTED_MARKER")) {
    out += `Thinking: I will print \`${start}\` and later \`${done}\` as asked.\n`;
  }
  if (prompt.includes("NO_DONE_MARKER")) {
    return `${out}${start}\n\nfake ${mode} started without done marker\n`;
  }
  if (prompt.includes("PROMPT_MENU")) {
    // Stops on a permission question, as a CLI asking to run a tool does.
    return `${out}${start}\n\nNeed permission to continue\n> 1. Yes, allow\n  2. No\n`;
  }
  const say = /^SAY: (.*)$/m.exec(prompt);
  if (say) {
    const receipt = !prompt.includes("OMIT_END") && /ROUTER_INPUT_END_[a-f0-9-]+/.exec(prompt)?.[0];
    return `${out}${start}\n\n${say[1]}\n\n${receipt ? receipt + "\n" : ""}${done}\n`;
  }
  if (prompt.includes("MERGED_MARKERS")) {
    // What a Markdown renderer shows when the model leaves no blank lines.
    return `${out}${start} ${label} first line\n  second line END ${done}\n`;
  }
  return `${out}${start}\n\n${label}\nprompt bytes ${Buffer.byteLength(prompt, "utf8")}\n\n${done}\n`;
}

function findMarkers(value) {
  const prefixes = [...value.matchAll(/- literal prefix:\s*([A-Z_]+_TMUX_(?:STARTED|DONE):)/g)].map(
    (match) => match[1]
  );
  const nonceMatch = /- nonce:\s*([A-Za-z0-9_.:-]{6,96})/.exec(value);
  if (prefixes.length < 2 || !nonceMatch) {
    return null;
  }
  return {
    startPrefix: prefixes[0],
    donePrefix: prefixes[1],
    nonce: nonceMatch[1]
  };
}
