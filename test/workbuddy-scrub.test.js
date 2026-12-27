/**
 * Wire-level checks for the WorkBuddy provider after the layered scrub change.
 *
 * `variants-CnrmSn0Q.js` imports `@deepseek-ai/dsh-atomic-write`, which the
 * review checkout does not ship in node_modules (it is a host package). A
 * resolve hook swaps in a tiny stub so the real module can be imported and
 * exercised: encodeChatBody / prepareChatBody / chatHeaders.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const STUB = "data:text/javascript," + encodeURIComponent(`
export async function withFileLock(_file, run) { return typeof run === "function" ? run() : undefined; }
export async function writeFileAtomic(file, data) { const { writeFile } = await import("node:fs/promises"); await writeFile(file, data); }
export default { withFileLock, writeFileAtomic };
`);

registerHooks({
  resolve(name, context, next) {
    if (name === "@deepseek-ai/dsh-atomic-write") {
      return { url: STUB, shortCircuit: true };
    }
    return next(name, context);
  },
});

const variants = await import("../lib/providers/workbuddy/variants-CnrmSn0Q.js");
const { encodeChatBody } = variants;
const prepareChatBody = variants.M;
const prepareInternationalChatBody = variants.N;

const BS = String.fromCharCode(92);
const WIN_PATH = ["C:", "work", "deepseek-harness", "a.js"].join(BS);
const WIN_PATH_JSON = ["C:", "work", "deepseek-harness", "a.js"].join(BS + BS);

const IDENTITY = [
  "You are an AI agent powered by DeepSeek Harness.",
  "Follow the rules.",
].join(" ");
const TOKENS = "Tokens prefixed with @ are paths the user explicitly referenced.";
const VENDOR = "uses deepseek-harness";
const HOST = "the coding assistant";

const body = () => ({
  model: "deepseek-v4.1-flash",
  messages: [
    { role: "developer", content: IDENTITY },
    { role: "user", content: [{ type: "text", text: TOKENS }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          function: {
            name: "read",
            arguments: `{"p":"${WIN_PATH_JSON}","d":"${HOST}"}`,
          },
        },
      ],
    },
  ],
  tools: [{ type: "function", function: { name: "read", description: VENDOR } }],
});

test("encodeChatBody standard rewrites messages, keeps tools/args, normalises developer role", () => {
  const out = JSON.parse(encodeChatBody(body(), false, "standard"));
  assert.equal(out.stream, true);
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.messages[0].content, "You are an AI coding agent. Follow the rules.".replace(/^/, "\n"));
  assert.equal(out.messages[1].content[0].text, TOKENS);
  // standard leaves tool definitions but preserves arguments alone
  assert.equal(out.tools[0].function.description, VENDOR);
  const args = JSON.parse(out.messages[2].tool_calls[0].function.arguments);
  assert.equal(args.p, WIN_PATH);
  assert.equal(args.d, HOST);
});

test("encodeChatBody strict also scrubs tool descriptions and tool arguments", () => {
  const out = JSON.parse(encodeChatBody(body(), false, "strict"));
  assert.equal(out.tools[0].function.description, "uses the coding agent");
  const args = JSON.parse(out.messages[2].tool_calls[0].function.arguments);
  // path is protected, free-text argument is rewritten and JSON stays valid
  assert.equal(args.p, WIN_PATH);
  assert.equal(args.d, HOST);
});

test("encodeChatBody off skips fingerprint scrubbing but keeps protocol normalisation", () => {
  const out = JSON.parse(encodeChatBody(body(), false, "off"));
  assert.equal(out.messages[0].content, IDENTITY);
  assert.equal(out.messages[1].content[0].text, TOKENS);
  assert.equal(out.tools[0].function.description, VENDOR);
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.stream, true);
});

test("pattern matching is case-insensitive and covers variants", () => {
  const out = JSON.parse(
    encodeChatBody(
      {
        messages: [
          { role: "system", content: "You are an AI agent powered by the DEEPSEEK-HARNESS." },
          { role: "developer", content: "powered by the Coding Assistant" },
        ],
      },
      false,
      "standard",
    ),
  );
  assert.equal(out.messages[0].content, "\nYou are an AI coding agent.");
  assert.equal(out.messages[1].content, "powered by the coding agent");
});

test("prepareChatBody accepts strings and objects without mutating the input", () => {
  const source = body();
  const text = prepareChatBody(JSON.stringify(source), "standard");
  const parsed = JSON.parse(text);
  assert.equal(parsed.messages[0].role, "system");
  assert.match(parsed.messages[0].content, /^\n?You are an AI coding agent\. Follow the rules\.$/);
  // the caller's object is untouched
  assert.equal(source.messages[0].content, IDENTITY);
  const fromObject = prepareChatBody(source, "strict");
  assert.equal(JSON.parse(fromObject).tools[0].function.description, "uses the coding agent");
  assert.equal(source.tools[0].function.description, VENDOR);
  assert.equal(prepareChatBody("not json"), "not json");
});

test("prepareInternationalChatBody prepends the international system prompt after scrubbing", () => {
  const source = { messages: [{ role: "user", content: IDENTITY }] };
  const out = JSON.parse(prepareInternationalChatBody(JSON.stringify(source), "standard"));
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.messages[0].content, "You are a helpful assistant.");
  assert.equal(out.messages[1].content, IDENTITY);
  // an existing system message is kept as-is (only scrubbed), not duplicated
  const withSystem = JSON.parse(
    prepareInternationalChatBody(JSON.stringify({ messages: [{ role: "system", content: IDENTITY }] }), "standard"),
  );
  assert.equal(withSystem.messages.length, 1);
  assert.match(withSystem.messages[0].content, /^\n?You are an AI coding agent\. Follow the rules\.$/);
});

test("prepareInternationalChatBody with off still adds the international prompt", () => {
  const out = JSON.parse(prepareInternationalChatBody(JSON.stringify({ messages: [] }), "off"));
  assert.equal(out.messages[0].content, "You are a helpful assistant.");
});

test("chatHeaders adds conversation headers only for the international region", () => {
  const credential = {
    domain: "www.workbuddy.ai",
    uid: "u1",
    enterpriseId: "",
    accessToken: "t",
  };
  const roots = new Map();
  const first = variants.chatHeaders(credential, "WorkBuddy/5.5.2 WorkBuddy AI/5.5.2", "5.5.2", { seed: "session-a", roots });
  const second = variants.chatHeaders(credential, "WorkBuddy/5.5.2 WorkBuddy AI/5.5.2", "5.5.2", { seed: "session-a", roots });
  const conversationId = first["X-Conversation-ID"];
  assert.equal(second["X-Conversation-ID"], conversationId);
  assert.notEqual(first["X-Conversation-Request-ID"], second["X-Conversation-Request-ID"]);
  assert.notEqual(first["X-Conversation-Message-ID"], second["X-Conversation-Message-ID"]);
  assert.equal(first["X-Root-Request-ID"], first["X-Conversation-Request-ID"]);
  assert.equal(second["X-Root-Request-ID"], first["X-Conversation-Request-ID"]);
  assert.match(conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // CN keeps its header set without any conversation ids
  const cn = variants.chatHeaders({ domain: "", uid: "", enterpriseId: "", accessToken: "t" }, "WorkBuddy/5.5.2", "5.5.2", { seed: "session-a", roots });
  assert.equal(cn["X-Conversation-ID"], undefined);
  assert.equal(cn["X-Root-Request-ID"], undefined);
});

function stubFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return new Response("ok", { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function makeClient() {
  return new variants.D({ resolveChatIdentity: async () => ({ clientVersion: "5.5.2" }) });
}

test("chatStream scrubs a CN non-encoded body too", async () => {
  const fetcher = stubFetch();
  try {
    const client = makeClient();
    const credential = { domain: "", uid: "", enterpriseId: "", accessToken: "tok" };
    const result = await client.chatStream(credential, body(), undefined, false, { scrubMode: "standard" });
    assert.equal(result.ok, true);
    assert.equal(fetcher.calls.length, 1);
    const sent = JSON.parse(fetcher.calls[0].body);
    assert.equal(sent.messages[0].role, "system");
    assert.match(sent.messages[0].content, /^\n?You are an AI coding agent\. Follow the rules\.$/);
    assert.equal(sent.tools[0].function.description, VENDOR);
  } finally {
    fetcher.restore();
  }
});

test("chatStream leaves an already encoded body and its headers untouched", async () => {
  const fetcher = stubFetch();
  try {
    const client = makeClient();
    const credential = { domain: "", uid: "", enterpriseId: "", accessToken: "tok" };
    const prepared = encodeChatBody(body(), false, "off");
    await client.chatStream(credential, prepared, undefined, true, { scrubMode: "strict" });
    assert.equal(fetcher.calls[0].body, prepared);
    assert.equal(fetcher.calls[0].headers["X-Conversation-ID"], undefined);
  } finally {
    fetcher.restore();
  }
});

test("chatStream on the international gateway keeps one conversation id per session seed", async () => {
  const fetcher = stubFetch();
  try {
    const client = makeClient();
    const credential = { domain: "www.workbuddy.ai", uid: "u1", enterpriseId: "", accessToken: "tok" };
    await client.chatStream(credential, body(), undefined, false, { sessionSeed: "session-x", scrubMode: "standard" });
    await client.chatStream(credential, body(), undefined, false, { sessionSeed: "session-x", scrubMode: "standard" });
    const [first, second] = fetcher.calls.map((call) => call.headers);
    assert.equal(first["X-Conversation-ID"], second["X-Conversation-ID"]);
    assert.notEqual(first["X-Conversation-Request-ID"], second["X-Conversation-Request-ID"]);
    assert.equal(second["X-Root-Request-ID"], first["X-Conversation-Request-ID"]);
    const sent = JSON.parse(fetcher.calls[0].body);
    // developer role was normalised to system, so the international prompt is not duplicated
    assert.equal(sent.messages[0].role, "system");
    assert.match(sent.messages[0].content, /^\n?You are an AI coding agent\. Follow the rules\.$/);
  } finally {
    fetcher.restore();
  }
});

test("encoding is repeatable and preserves exact history and paths", () => {
  const input = body();
  const raw = '{"id": 9007199254740993, "query":"DeepSeek Harness"}';
  const path = "C:\\Program Files\\DeepSeek Harness\\app.exe";
  input.messages[2].tool_calls[0].function.arguments = raw;
  input.messages.push({role:"tool",content: path}, {role:"system",content:path},
    {role:"user",content:"请搜索 DeepSeek Harness"});
  const before = structuredClone(input);
  for (const mode of ["strict","standard","off"]) {
    const encoded = encodeChatBody(input, false, mode);
    assert.equal(encoded, encodeChatBody(input, false, mode));
    assert.deepEqual(JSON.parse(encoded).messages.slice(1), before.messages.slice(1));
    assert.deepEqual(input, before);
  }
});
