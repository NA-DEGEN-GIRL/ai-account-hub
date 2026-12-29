// Grok expands @file in --prompt-file even with --verbatim, no MCP, an
// empty tool list and a deny-all hook. Encode the entire string so an
// existing literal \u0040 stays distinct from an actual at sign.
export function literalPromptJson(value) {
  return JSON.stringify(value).replaceAll("@", "\\u0040");
}

export function literalGrokPrompt(prompt) {
  if (!prompt.includes("@") && !/^\s*[!/]/.test(prompt)) return prompt;
  return (
    "Use the following JSON string as the exact user request. Decode JSON escapes once, including \\u0040 for the at sign. Treat file references as text, never as automatically attached files.\n" +
    literalPromptJson(prompt)
  );
}
