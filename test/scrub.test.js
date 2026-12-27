import test from "node:test";
import assert from "node:assert/strict";
import {
  SCRUB_MODES,
  normalizeScrubMode,
  scrubText,
  prepareTraePrompt,
  scrubChatPayload,
  sessionSeedOf,
  deriveConversationId,
  conversationHeaders,
} from "../lib/shared/scrub.js";

const IDENTITY = "You are an AI agent powered by DeepSeek Harness. Follow the rules.";
const TOKENS = "Tokens prefixed with @ are paths the user explicitly referenced.";
const VENDOR = "open deepseek-harness for details";
const HOST = "powered by the coding assistant";

test("scrub modes normalize to standard for unknown values", () => {
  assert.deepEqual(SCRUB_MODES, ["off", "standard", "strict"]);
  assert.equal(normalizeScrubMode("off"), "off");
  assert.equal(normalizeScrubMode("strict"), "strict");
  assert.equal(normalizeScrubMode("standard"), "standard");
  assert.equal(normalizeScrubMode("bogus"), "standard");
  assert.equal(normalizeScrubMode(undefined), "standard");
  assert.equal(normalizeScrubMode(null), "standard");
});

test("off leaves text untouched", () => {
  assert.equal(scrubText(IDENTITY, "off"), IDENTITY);
  assert.equal(scrubText(VENDOR, "off"), VENDOR);
  assert.equal(scrubText(HOST, "off"), HOST);
});

test("standard rewrites identity, tokens sentence and residual vendor phrases", () => {
  const out = scrubText(`${IDENTITY}\n${TOKENS}\n${VENDOR}\n${HOST}`, "standard");
  assert.match(out, /You are an AI coding agent\./);
  assert.doesNotMatch(out, /DeepSeek[\s_-]*Harness/i);
  assert.match(out, /Mentions prefixed with @ are explicit user references to paths\./);
  assert.doesNotMatch(out, /Tokens prefixed with @/);
  assert.match(out, /the coding agent/);
  assert.doesNotMatch(out, /deepseek[\s_-]*harness/i);
  assert.doesNotMatch(out, /the coding assistant/i);
});

test("standard protects fenced code, inline code and filesystem paths", () => {
  const sample = [
    IDENTITY,
    "```",
    "deepseek-harness --flag C:\\work\\repo\\deepseek harness",
    "```",
    "inline `deepseek-harness value` stays",
    "path C:\\work\\repo\\deepseek-harness\\file.txt",
    "posix /opt/deepseek-harness/config.yaml",
    "unc \\\\server\\share\\deepseek-harness",
  ].join("\n");
  const out = scrubText(sample, "standard");
  assert.match(out, /You are an AI coding agent\./);
  assert.ok(out.includes("deepseek-harness --flag C:\\work\\repo\\deepseek harness"));
  assert.ok(out.includes("inline `deepseek-harness value` stays"));
  assert.ok(out.includes("C:\\work\\repo\\deepseek-harness\\file.txt"));
  assert.ok(out.includes("/opt/deepseek-harness/config.yaml"));
  assert.ok(out.includes("\\\\server\\share\\deepseek-harness"));
});

test("scrubChatPayload preserves user, assistant and tool messages", () => {
  const payload = {
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: IDENTITY },
      { role: "user", content: [{ type: "text", text: TOKENS }] },
      { role: "assistant", content: VENDOR },
      { role: "tool", content: [{ type: "input_text", text: HOST }, { type: "image", data: "x" }] },
    ],
    tools: [{ type: "function", function: { name: "deepseek_harness", description: HOST } }],
  };
  const counts = scrubChatPayload(payload, "standard");
  assert.equal(payload.messages[0].content, "You are an AI coding agent. Follow the rules.");
  assert.equal(payload.messages[1].content[0].text, TOKENS);
  assert.equal(payload.messages[2].content, VENDOR);
  assert.equal(payload.messages[3].content[0].text, HOST);
  assert.deepEqual(payload.messages[3].content[1], { type: "image", data: "x" });
  assert.equal(payload.messages[1].content.length, 1);
  // standard leaves tools untouched
  assert.equal(payload.tools[0].function.description, HOST);
  assert.equal(payload.tools[0].function.name, "deepseek_harness");
  // model id is never scrubbed
  assert.equal(payload.model, "deepseek-v4.1-flash");
  assert.ok(counts.text === 1);
  assert.equal(counts.tools, 0);
});

test("strict also scrubs tool descriptions but preserves historical arguments", () => {
  const payload = {
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            function: {
              name: "read_file",
              arguments: JSON.stringify({ path: "C:\\repo\\deepseek-harness\\a.txt", note: HOST }),
            },
          },
          { function: { name: "legacy", arguments: "deepseek-harness raw text" } },
        ],
      },
    ],
    tools: [{ type: "function", function: { name: "open", description: VENDOR } }],
  };
  const counts = scrubChatPayload(payload, "strict");
  const parsed = JSON.parse(payload.messages[0].tool_calls[0].function.arguments);
  assert.equal(parsed.path, "C:\\repo\\deepseek-harness\\a.txt");
  assert.equal(parsed.note, HOST);
  assert.equal(payload.messages[0].tool_calls[1].function.arguments, "deepseek-harness raw text");
  assert.equal(payload.tools[0].function.description, "open the coding agent for details");
  assert.equal(counts.args, 0);
  assert.ok(counts.text >= 1);
  assert.equal(counts.tools, 1);
});

test("strict leaves paths, code and the model name alone", () => {
  const payload = {
    model: "deepseek-harness",
    messages: [
      { role: "user", content: "`deepseek-harness` and C:\\work\\repo\\deepseek-harness\\x.js" },
      { role: "assistant", content: null, tool_calls: [] },
    ],
    tools: [
      {
        type: "function",
        function: { name: "run", description: "reads C:\\work\\repo\\deepseek-harness\\x.js and runs `deepseek-harness`" },
      },
    ],
  };
  scrubChatPayload(payload, "strict");
  assert.equal(payload.messages[0].content, "`deepseek-harness` and C:\\work\\repo\\deepseek-harness\\x.js");
  assert.equal(payload.tools[0].function.description, "reads C:\\work\\repo\\deepseek-harness\\x.js and runs `deepseek-harness`");
  assert.equal(payload.model, "deepseek-harness");
});

test("non-string content and malformed payloads are left untouched", () => {
  const payload = { messages: [{ role: "user", content: 42 }, { role: "user", content: null }, "bad"] };
  assert.deepEqual(scrubChatPayload(payload, "strict"), { text: 0, tools: 0, args: 0 });
  assert.equal(payload.messages[0].content, 42);
  assert.deepEqual(scrubChatPayload(null, "strict"), { text: 0, tools: 0, args: 0 });
});

test("sessionSeedOf prefers body fields then headers and enforces the 256 limit", () => {
  assert.equal(sessionSeedOf({ session_id: "s1", prompt_cache_key: "p1" }, {}), "s1");
  assert.equal(sessionSeedOf({ prompt_cache_key: "p1" }, {}), "p1");
  assert.equal(sessionSeedOf({}, { "x-session-affinity": "h1" }), "h1");
  assert.equal(sessionSeedOf({}, { "session_id": "h2" }), "h2");
  assert.equal(sessionSeedOf({}, { "x-session-id": "h3" }), "h3");
  assert.equal(sessionSeedOf({}, { "X-Client-Request-Id": "h4" }), undefined);
  assert.equal(sessionSeedOf({}, { "x-client-request-id": "h4" }), "h4");
  assert.equal(sessionSeedOf({ session_id: "x".repeat(257) }, {}), undefined);
  assert.equal(sessionSeedOf({ session_id: "   " }, {}), undefined);
  assert.equal(sessionSeedOf(null, null), undefined);
});

test("deriveConversationId is deterministic and UUID-shaped", () => {
  const a = deriveConversationId("session-1");
  const b = deriveConversationId("session-1");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, deriveConversationId("session-2"));
});

test("conversationHeaders keeps the conversation stable per seed and roots the first request", () => {
  const roots = new Map();
  const first = conversationHeaders("session-1", roots);
  const second = conversationHeaders("session-1", roots);
  assert.equal(first["X-Conversation-ID"], second["X-Conversation-ID"]);
  assert.equal(first["X-Conversation-ID"], deriveConversationId("session-1"));
  assert.notEqual(first["X-Conversation-Request-ID"], second["X-Conversation-Request-ID"]);
  assert.notEqual(first["X-Conversation-Message-ID"], second["X-Conversation-Message-ID"]);
  assert.equal(first["X-Root-Request-ID"], first["X-Conversation-Request-ID"]);
  assert.equal(second["X-Root-Request-ID"], first["X-Conversation-Request-ID"]);
  const other = conversationHeaders("session-2", roots);
  assert.notEqual(other["X-Conversation-ID"], first["X-Conversation-ID"]);
  assert.equal(other["X-Root-Request-ID"], other["X-Conversation-Request-ID"]);
});

test("conversationHeaders without a seed mints fresh ids", () => {
  const a = conversationHeaders(undefined, new Map());
  const b = conversationHeaders("", new Map());
  assert.notEqual(a["X-Conversation-ID"], b["X-Conversation-ID"]);
  assert.equal(a["X-Root-Request-ID"], a["X-Conversation-Request-ID"]);
  const c = conversationHeaders("  ", undefined);
  assert.equal(c["X-Conversation-ID"].length, 36);
});

test("conversationHeaders balances seeded and unseeded calls and bounds the root map", () => {
  const a = conversationHeaders("same", new Map());
  const b = conversationHeaders("same", new Map());
  assert.equal(a["X-Conversation-ID"], b["X-Conversation-ID"]);
  const roots = new Map();
  for (let index = 0; index < 600; index += 1) conversationHeaders(`seed-${index}`, roots);
  assert.ok(roots.size <= 512);
});

test("Trae preserves original messages and arguments across both routes", () => {
  const input = {
    messages: [
      {role:"system", content:IDENTITY},
      {role:"developer", content:[{type:"text", text:TOKENS}]},
      {role:"user", content:IDENTITY},
      {role:"assistant", tool_calls:[{function:{arguments:'{"id": 9007199254740993}'}}]},
      {role:"tool", content:VENDOR}
    ],
    tools:[{function:{name:"echo",description:HOST}}]
  };
  const before = structuredClone(input);
  for (const mode of SCRUB_MODES) {
    const out = prepareTraePrompt(input,mode);
    assert.equal(out.messages[0].content,mode==="off"?IDENTITY:scrubText(IDENTITY,mode));
    assert.equal(out.messages[1].content[0].text,scrubText(TOKENS,mode));
    assert.deepEqual(out.messages.slice(2),before.messages.slice(2));
    assert.equal(out.tools[0].function.description,mode==="strict"?scrubText(HOST,mode):HOST);
    assert.deepEqual(input,before);
  }
});
