import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAgentV5Body,
  buildAgentV5Headers,
  classifyV5Failure,
  createAgentV5Client,
  declaredToolsOf,
  estimateV5Tokens,
  flattenForV5,
  normalizeTraeToolSchema,
  sealAgentV5Body,
  translateV5Response,
  unsealAgentV5BodyForTest,
} from "../lib/providers/trae/agent-v5.js";
import { createFallbackChatClient, taskIdentity } from "../lib/providers/trae/agent-task.js";

const credential = {
  token: "fixture-token",
  userId: "1234567890",
  deviceId: "2147815329368816",
  appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
  gateway: "https://trae-api-cn.mchost.guru",
  appVersionCode: 1262701370370,
  product: { id: "cn" },
};

const identity = taskIdentity(credential);

const frame = (event, data) => `data: ${JSON.stringify({ event, ...data })}\n\n`;

function sse(text) {
  return new Response(new ReadableStream({
    start(c) {
      c.enqueue(Buffer.from(text, "utf8"));
      c.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function collectOpenAI(response) {
  const text = await new Response(response).text();
  return text
    .split("\n\n")
    .filter((line) => line && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
}

const messages = [{ role: "user", content: "Reply OK" }];

test("v5 seal/unseal round-trips with pin + requestedAt AAD", () => {
  const sealed = sealAgentV5Body('{"hello":"world"}');
  assert.match(sealed.pin, /^[0-9a-f]{16}$/);
  assert.match(sealed.requestedAt, /^\d+$/);
  assert.ok(!sealed.body.includes("world"));
  assert.equal(unsealAgentV5BodyForTest(sealed.body, sealed.pin, sealed.requestedAt), '{"hello":"world"}');
});

test("v5 headers mirror the official 3.4.44 client", () => {
  const raw = buildAgentV5Headers(credential, identity, { body: "x", pin: "00".repeat(8), requestedAt: "1700000000" });
  const headers = new Headers(raw);
  assert.equal(headers.get("authorization"), "Cloud-IDE-JWT fixture-token");
  assert.equal(headers.get("x-ide-token"), "fixture-token");
  assert.equal(headers.get("x-uid"), "1234567890");
  assert.equal(headers.get("x-app-version"), "3.4.44");
  assert.equal(headers.get("x-app-version-code"), "20261222");
  assert.equal(headers.get("x-ide-version-code"), "20261222");
  assert.equal(headers.get("x-device-id"), identity.deviceId);
  assert.equal(headers.get("x-machine-id"), identity.machineId);
  assert.equal(headers.get("x-request-pin"), "00".repeat(8));
  assert.equal(headers.get("x-requested-at"), "1700000000");
  assert.equal(headers.get("user-agent"), "TraeClient/TTNet");
  assert.equal(headers.has("x-plugin-channel"), false);
  assert.equal(headers.has("x-cloudide-token"), false);
  assert.equal(headers.has("request-traffic-type"), false);
});

test("v5 body carries prompt, MCP tools and no leftover placeholders", () => {
  const body = buildAgentV5Body({
    model: "deepseek-v4.1-flash",
    messages,
    tools: [{ type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string", required: true } } } } }],
  }, "deepseek-v4.1-flash", credential, identity, []);
  assert.equal(body.run_context.agent.model_name, "deepseek-v4.1-flash");
  assert.equal(body.run_context.agent.agent_type, "solo_agent");
  assert.deepEqual(body.run_context.capabilities.available_tool_list, ["ToolSearch", "DeferExecuteTool"]);
  assert.deepEqual(body.run_context.capabilities.mcp_tool_names, { client: ["read_file"] });
  const schema = JSON.parse(body.run_context.capabilities.mcp_tools[0].tools[0].input_schema);
  assert.deepEqual(schema.required, ["path"]);
  assert.equal(schema.properties.path.required, undefined);
  const text = body.input.user_message.messages[0].text_content;
  assert.match(text, /Reply OK/);
  assert.ok(!JSON.stringify(body).includes("PLACEHOLDER"));
});

test("v5 flattens tool transcripts and numbers only current-turn images", () => {
  const image = { type: "image_url", image_url: { url: "https://example.com/a.png" } };
  const flat = flattenForV5([
    { role: "system", content: "SYS" },
    { role: "user", content: [image] },
    { role: "assistant", content: null, tool_calls: [{ id: "t1", function: { name: "read", arguments: '{"p":1}' } }] },
    { role: "tool", tool_call_id: "t1", content: "tool-out" },
    { role: "user", content: [image] },
  ]);
  assert.match(flat, /^SYS\n\n/);
  assert.match(flat, /\[历史图片\]/);
  assert.match(flat, /\[Image #1\]/);
  assert.match(flat, /Assistant called tool read \(call_id=t1\)/);
  assert.match(flat, /Tool result \(call_id=t1, name=read\):\ntool-out/);
  assert.ok(!flat.includes("[Image #2]"));

  const transcript = flattenForV5([
    { role: "user", content: "Echo" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "echo", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", name: "echo", content: "hi" },
  ]);
  assert.match(transcript, /## Conversation Transcript/);
  assert.match(transcript, /Continue directly from the latest tool outputs above/);
});

test("v5 trims oversized conversations under budget but keeps system, first task and tail", () => {
  const longBlock = "详细说明文本段落。".repeat(2500);
  const big = [
    { role: "system", content: "SYSTEM_RULE_MARKER" },
    { role: "user", content: "FIRST_TASK_MARKER " + longBlock },
    ...Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `MSG_${i}_` + longBlock })),
    { role: "user", content: "LATEST_USER_MARKER" },
  ];
  const body = buildAgentV5Body({ model: "kimi-k3.2-flash", messages: big }, "kimi-k3.2-flash", credential, identity, []);
  const text = body.input.user_message.messages[0].text_content;
  assert.ok(text.length < 320_000, `got ${text.length}`);
  assert.match(text, /SYSTEM_RULE_MARKER/);
  assert.match(text, /FIRST_TASK_MARKER/);
  assert.match(text, /LATEST_USER_MARKER/);
  assert.match(text, /Earlier messages were omitted/);
});

test("v5 normalizes draft-3 schemas and reads string parameters", () => {
  const normalized = normalizeTraeToolSchema({ type: "object", properties: { p: { type: "string", required: true } } });
  assert.deepEqual(normalized.required, ["p"]);
  const tools = declaredToolsOf({
    tools: [{ type: "function", function: { name: "read", parameters: JSON.stringify({ type: "object", properties: { a: { type: "string", required: true } } }) } }],
    tool_choice: { type: "function", function: { name: "read" } },
  });
  assert.deepEqual([...tools.keys()], ["read"]);
  assert.deepEqual(JSON.parse(tools.get("read").parameters).required, ["a"]);
  assert.equal(declaredToolsOf({ tools: [{ function: { name: "x" } }], tool_choice: "none" }).size, 0);
});

test("v5 classifies upstream failures and distinguishes 404 from explicit refusal", () => {
  assert.equal(classifyV5Failure(404, ""), undefined);
  assert.equal(classifyV5Failure(400, '{"code":5900000}'), undefined);
  assert.equal(classifyV5Failure(403, '{"code":4011,"message":"access_rejected [U002]"}').kind, "trae_access_denied");
  assert.deepEqual(classifyV5Failure(401, ""), { status: 401, kind: "authentication" });
  assert.deepEqual(classifyV5Failure(429, ""), { status: 429, kind: "soft_rate" });
  assert.deepEqual(classifyV5Failure(403, '{"code":4011,"message":"slow down"}'), { status: 429, kind: "soft_rate" });
  assert.deepEqual(classifyV5Failure(402, '{"code":4008}'), { status: 402, kind: "hard_credit" });
  assert.deepEqual(classifyV5Failure(502, ""), { status: 502, kind: "server" });
  assert.deepEqual(classifyV5Failure(400, '{"code":4026}'), { status: 400, kind: "client" });
});

test("v5 chatStream streams text, skips sub-agent noise and reports usage", async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, init });
    return sse(
      frame("history", { parent_agent_run_id: "sub_1", history: { history_id: "hist_sub" } }) +
      frame("output_text_delta", { parent_agent_run_id: "sub_1", delta: "SUBAGENT_NOISE" }) +
      frame("token_usage", { parent_agent_run_id: "sub_1", prompt_tokens: 999, completion_tokens: 999 }) +
      frame("request_completion", { parent_agent_run_id: "sub_1", status: "completed", finish_reason: "stop" }) +
      frame("reasoning_delta", { delta: "想" }) +
      frame("output_text_delta", { delta: "parent answer" }) +
      frame("token_usage", { prompt_tokens: 5, completion_tokens: 1 }) +
      frame("request_completion", { status: "completed", finish_reason: "stop" }),
    );
  };
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, { model: "kimi-k3.2-flash", openAIMessages: messages, effort: "extra_high" }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  const frames = await collectOpenAI(result.response);
  const content = frames.map((f) => f.choices[0].delta.content).filter(Boolean).join("");
  assert.equal(content, "parent answer");
  assert.equal(frames.map((f) => f.choices[0].delta.reasoning_content).filter(Boolean).join(""), "想");
  assert.equal(frames.at(-1).choices[0].finish_reason, "stop");
  assert.equal(frames.at(-1).usage.total_tokens, 6);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://trae-api-cn.mchost.guru/api/agent/v5/generate");
  const sent = JSON.parse(unsealAgentV5BodyForTest(calls[0].init.body, calls[0].init.headers["x-request-pin"], calls[0].init.headers["x-requested-at"]));
  assert.equal(sent.options.reasoning_effort_level, "extra_high");
  assert.equal(sent.run_context.agent.model_name, "kimi-k3.2-flash");
  assert.match(calls[0].init.headers.Authorization, /^Cloud-IDE-JWT /);
});

test("v5 chatStream runs a ToolSearch continuation round and delivers the real tool call", async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      return sse(
        frame("context_config", { context_id: "ctx_demo_1" }) +
        frame("history", { history: { history_id: "h1", conversation_id: "conv_1", agent_run_id: "arun_1" } }) +
        frame("tool_call_delta", { tool_call_id: "ts1", tool_name: "ToolSearch", arguments_delta: '{"tool_names":["read"]}' }) +
        frame("request_completion", { status: "completed", finish_reason: "tool_calls" }),
      );
    }
    return sse(
      frame("tool_call_delta", { tool_call_id: "c1", tool_name: "DeferExecuteTool", arguments_delta: '{"toolName":"read","params":{"path":"a.txt"}}' }) +
      frame("request_completion", { status: "completed", finish_reason: "tool_calls" }),
    );
  };
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, {
    model: "kimi-k3.2-flash",
    openAIMessages: messages,
    tools: [{ type: "function", function: { name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  const frames = await collectOpenAI(result.response);
  const toolFrame = frames.find((f) => f.choices[0].delta.tool_calls?.length);
  assert.equal(toolFrame.choices[0].delta.tool_calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(toolFrame.choices[0].delta.tool_calls[0].function.arguments), { path: "a.txt" });
  assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls");
  assert.equal(calls.length, 2);
  const continuation = JSON.parse(unsealAgentV5BodyForTest(calls[1].init.body, calls[1].init.headers["x-request-pin"], calls[1].init.headers["x-requested-at"]));
  assert.equal(continuation.context_id, "ctx_demo_1");
  assert.deepEqual(continuation.history_id_list, ["h1"]);
  assert.equal(continuation.turn.conversation_id, "conv_1");
  assert.equal(continuation.turn.agent_run_id, "arun_1");
  const receipt = continuation.input.tool_results.results[0];
  assert.equal(receipt.tool_call_id, "ts1");
  assert.equal(receipt.tool_name, "ToolSearch");
  assert.match(receipt.content, /## read/);
});

test("v5 chatStream preserves the original 403 U002", async () => {
  const fetchMock = async () => new Response(JSON.stringify({ code: 4011, message: "access_rejected [U002]" }), { status: 403 });
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, { model: "m", openAIMessages: messages }, AbortSignal.timeout(5000));
  assert.equal(result.kind, "trae_access_denied");
  assert.match(result.message,/v5.*403.*4011.*U002/);
});

test("v5 chatStream retries 4026 once with half the budget", async () => {
  let n = 0;
  const fetchMock = async () => {
    n += 1;
    if (n === 1) return new Response(JSON.stringify({ code: 4026, message: "no consumed history prefix" }), { status: 400 });
    return sse(frame("output_text_delta", { delta: "ok" }) + frame("request_completion", { status: "completed" }));
  };
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, { model: "m", openAIMessages: messages }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  const frames = await collectOpenAI(result.response);
  assert.equal(frames.map((f) => f.choices[0].delta.content).filter(Boolean).join(""), "ok");
  assert.equal(n, 2);
});

test("v5 chatStream rejects an incomplete tool call instead of executing it", async () => {
  const fetchMock = async () => sse(
    frame("tool_call_delta", { tool_call_id: "c1", tool_name: "DeferExecuteTool", arguments_delta: '{"toolName":"read","params":' }) +
    frame("request_completion", { status: "completed", finish_reason: "tool_calls" }),
  );
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, {
    model: "m",
    openAIMessages: messages,
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
  }, AbortSignal.timeout(5000));
  // 首段即为错误：按 hub 现有约定返回失败结果（与任务通道一致），不进入工具执行。
  assert.equal(result.ok, false);
  assert.match(result.message, /incomplete tool call/);
});

test("CN fallback router tries v5 first, falls back to task on undefined, and stops on real failures", async () => {
  const calls = [];
  const legacy = async () => { calls.push("legacy"); return { ok: true, from: "legacy" }; };
  const task = { chatStream: async () => { calls.push("task"); return { ok: true, from: "task" }; } };
  const v5Ok = { chatStream: async () => { calls.push("v5"); return { ok: true, from: "v5" }; } };
  const v5Denied = { chatStream: async () => { calls.push("v5"); return undefined; } };
  const v5Auth = { chatStream: async () => { calls.push("v5"); return { ok: false, status: 401, kind: "auth", message: "bad token" }; } };

  const routeOk = createFallbackChatClient({ legacy, task, v5: v5Ok, env: {} });
  assert.equal((await routeOk(credential, {})).from, "v5");
  assert.deepEqual(calls, ["v5"]);

  calls.length = 0;
  const routeDenied = createFallbackChatClient({ legacy, task, v5: v5Denied, env: {} });
  assert.equal((await routeDenied(credential, {})).from, "task");
  assert.deepEqual(calls, ["v5", "task"]);

  calls.length = 0;
  const routeAuth = createFallbackChatClient({ legacy, task, v5: v5Auth, env: {} });
  const auth = await routeAuth(credential, {});
  assert.equal(auth.kind, "auth");
  assert.deepEqual(calls, ["v5"]);

  calls.length = 0;
  const routeNoV5 = createFallbackChatClient({ legacy, task, env: {} });
  assert.equal((await routeNoV5(credential, {})).from, "task");
  assert.deepEqual(calls, ["task"]);
});

test("v5 exposes a stream without a token_usage event as a normal stop", async () => {
  const fetchMock = async () => sse(frame("output_text_delta", { delta: "hi" }) + frame("request_completion", { status: "completed" }));
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, { model: "m", openAIMessages: messages }, AbortSignal.timeout(5000));
  const frames = await collectOpenAI(result.response);
  assert.equal(frames.at(-1).choices[0].finish_reason, "stop");
  assert.equal(frames.at(-1).usage, undefined);
});

test("v5 translateV5Response emits named events consumable by translateOutput", async () => {
  const body = buildAgentV5Body({ model: "m", messages }, "m", credential, identity, []);
  const resp = translateV5Response(sse(frame("output_text_delta", { delta: "x" }) + frame("request_completion", { status: "completed" })), {
    url: "https://trae-api-cn.mchost.guru/api/agent/v5/generate",
    credential, identity, tools: new Map(), baseTurn: body, signal: undefined, fetchImpl: async () => { throw new Error("unused"); }, modelLabel: "m",
  });
  const text = await resp.text();
  assert.match(text, /event: output\ndata: \{"response":"x"\}/);
  assert.match(text, /event: done\ndata: \{"finish_reason":"stop"\}/);
  assert.equal(estimateV5Tokens("你好"), 2);
});
test("v5 chatStream retries one unsent ToolSearch continuation round and delivers the real tool call", async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 2) throw Object.assign(new Error("DNS"), {code:"EAI_AGAIN"});
    if (calls.length === 1) {
      return sse(
        frame("context_config", { context_id: "ctx_demo_1" }) +
        frame("history", { history: { history_id: "h1", conversation_id: "conv_1", agent_run_id: "arun_1" } }) +
        frame("tool_call_delta", { tool_call_id: "ts1", tool_name: "ToolSearch", arguments_delta: '{"tool_names":["read"]}' }) +
        frame("request_completion", { status: "completed", finish_reason: "tool_calls" }),
      );
    }
    return sse(
      frame("tool_call_delta", { tool_call_id: "c1", tool_name: "DeferExecuteTool", arguments_delta: '{"toolName":"read","params":{"path":"a.txt"}}' }) +
      frame("request_completion", { status: "completed", finish_reason: "tool_calls" }),
    );
  };
  const client = createAgentV5Client({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, {
    model: "kimi-k3.2-flash",
    openAIMessages: messages,
    tools: [{ type: "function", function: { name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  const frames = await collectOpenAI(result.response);
  const toolFrame = frames.find((f) => f.choices[0].delta.tool_calls?.length);
  assert.equal(toolFrame.choices[0].delta.tool_calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(toolFrame.choices[0].delta.tool_calls[0].function.arguments), { path: "a.txt" });
  assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls");
  assert.equal(calls.length, 3);
  const continuation = JSON.parse(unsealAgentV5BodyForTest(calls[2].init.body, calls[2].init.headers["x-request-pin"], calls[2].init.headers["x-requested-at"]));
  assert.equal(continuation.context_id, "ctx_demo_1");
  assert.deepEqual(continuation.history_id_list, ["h1"]);
  assert.equal(continuation.turn.conversation_id, "conv_1");
  assert.equal(continuation.turn.agent_run_id, "arun_1");
  const receipt = continuation.input.tool_results.results[0];
  assert.equal(receipt.tool_call_id, "ts1");
  assert.equal(receipt.tool_name, "ToolSearch");
  assert.match(receipt.content, /## read/);
});

