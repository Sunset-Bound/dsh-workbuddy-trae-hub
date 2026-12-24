import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import {
  createAgentTaskClient,
  createFallbackChatClient,
  createTaskTranslator,
  flattenTaskMessages,
  mergeTaskArguments,
  sealPayload,
  taskIdentity,
} from "../lib/providers/trae/agent-task.js";

const KEY_HEX = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";

function unseal(sealed) {
  const key = Buffer.from(KEY_HEX, "hex");
  const salt = Buffer.from(sealed.pin, "hex");
  for (let i = 0; i < 8; i++) key[i] ^= salt[i];
  const raw = Buffer.from(sealed.body, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(String(sealed.at), "ascii"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8"));
}

function sse(text) {
  return new Response(new ReadableStream({
    start(c) {
      c.enqueue(Buffer.from(text, "utf8"));
      c.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const credential = {
  token: "fixture-token",
  userId: "1234567890",
  deviceId: "2147815329368816",
  appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
  gateway: "https://trae-api-cn.mchost.guru",
  appVersionCode: 1262701370370,
  product: { id: "cn" },
};

async function collectOpenAI(response) {
  const text = await new Response(response).text();
  return text
    .split("\n\n")
    .filter((line) => line && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
}

test("sealPayload encrypts with pin-derived AES-256-GCM key and unix-seconds AAD", () => {
  const sealed = sealPayload('{"hello":"世界"}', {
    salt: Buffer.from("0102030405060708", "hex"),
    nonce: Buffer.from("000102030405060708090a0b", "hex"),
    at: 1798100000,
  });
  assert.match(sealed.pin, /^[0-9a-f]{16}$/);
  assert.equal(sealed.at, "1798100000");
  assert.deepEqual(unseal(sealed), { hello: "世界" });
});

test("taskIdentity normalizes non-15-digit device ids deterministically", () => {
  const a = taskIdentity(credential);
  assert.match(a.deviceId, /^\d{15}$/);
  assert.match(a.machineId, /^[0-9a-f]{64}$/);
  assert.equal(a.deviceId, taskIdentity(credential).deviceId);
  assert.equal(taskIdentity({ ...credential, deviceId: "123456789012345" }).deviceId, "123456789012345");
});

test("flattenTaskMessages keeps system rules, tool pairing and only current-turn images", () => {
  const png = "data:image/png;base64," + Buffer.from("old-image").toString("base64");
  const png2 = "data:image/png;base64," + Buffer.from("new-image").toString("base64");
  const flat = flattenTaskMessages([
    { role: "developer", content: "Be concise" },
    { role: "user", content: [{ type: "text", text: "first" }, { type: "image_url", image_url: { url: png } }] },
    { role: "assistant", tool_calls: [{ id: "t1", function: { name: "read", arguments: '{"p":1}' } }] },
    { role: "tool", tool_call_id: "t1", content: "tool-output" },
    { role: "user", content: [{ type: "text", text: "second" }, { type: "image_url", image_url: { url: png2 } }] },
  ]);
  assert.equal(flat.system, "Be concise");
  assert.equal(flat.images.length, 1);
  assert.equal(flat.images[0].data.toString(), "new-image");
  assert.match(flat.prompt, /User: second\n\[Image #1\]/);
  assert.match(flat.prompt, /Assistant called tool read \(call_id=t1\) with arguments: \{"p":1\}/);
  assert.match(flat.prompt, /Tool result \(call_id=t1, name=read\):\ntool-output/);
  assert.match(flat.prompt, /\[历史图片/);
});

test("mergeTaskArguments handles string chunks, cumulative snapshots and plain strings", () => {
  assert.deepEqual(mergeTaskArguments(['{"city":"', 'Beijing"}']), { city: "Beijing" });
  assert.deepEqual(mergeTaskArguments(['{"args":{"city":"', 'Beijing"}}']), { args: { city: "Beijing" } });
});

test("task translator streams reasoning and thought-body text, unwraps run_mcp and aggregates usage", async () => {
  const translator = createTaskTranslator({ tools: [{ function: { name: "get_weather" } }], explain: (x) => x });
  const raw =
    frame("task_created", { task_id: "x" }) +
    frame("thought", { reasoning_content: "思考", thought: "" }) +
    frame("thought", { reasoning_content: "", thought: "先查天气" }) +
    frame("token_usage", { prompt_tokens: 100, completion_tokens: 10, reasoning_tokens: 5, cache_read_input_tokens: 40 }) +
    frame("token_usage", { prompt_tokens: 130, completion_tokens: 20, reasoning_tokens: 4, cache_read_input_tokens: 50 }) +
    frame("tool_call", { toolcall_id: "call_1", tool_name: "run_mcp", arguments: '{"args":{"city":"Beijing"},"server_name":"client","tool_name":"client_get_weather"}' }) +
    frame("turn_completion", { task_completion: false });
  const initial = translator.push(Buffer.from(raw));
  assert.equal(translator.state.failed, false);
  const tail = translator.end();
  assert.equal(translator.state.ended, true);
  const events = [...initial, ...tail];
  const outEvents = events.filter((e) => e.event === "output");
  assert.deepEqual(outEvents[0].data, { reasoning_content: "思考" });
  assert.deepEqual(outEvents[1].data, { response: "先查天气" });
  const calls = outEvents.at(-1).data.tool_calls;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, "get_weather");
  assert.equal(calls[0].function.arguments, '{"city":"Beijing"}');
  const usage = events.find((e) => e.event === "token_usage").data;
  assert.equal(usage.prompt_tokens, 100);
  assert.equal(usage.completion_tokens, 30);
  assert.equal(usage.reasoning_tokens, 9);
  assert.equal(events.at(-1).data.finish_reason, "stop");
});

test("task client posts sealed create_agent_task request and returns OpenAI SSE text", async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, init });
    const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
    assert.equal(task.model_name, "kimi-k3.2-flash");
    assert.equal(task.config_name, "kimi-k3.2-flash");
    assert.equal(task.reasoning_effort_level, "extra_high");
    assert.equal(task.raw_rules[0].content, "SYS_RULE");
    assert.deepEqual(task.mcp_tool_name, { client: ["read"] });
    return sse(
      frame("thought", { reasoning_content: "r", thought: "" }) +
        frame("output", { response: "你好" }) +
        frame("output", { response: "OK" }) +
        frame("token_usage", { prompt_tokens: 10, completion_tokens: 5 }) +
        frame("turn_completion", { task_completion: true }),
    );
  };
  const client = createAgentTaskClient({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, {
    model: "kimi-k3.2-flash",
    effort: "extra_high",
    supportsImages: true,
    openAIMessages: [{ role: "system", content: "SYS_RULE" }, { role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "r", parameters: { type: "object" } } }],
  }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  const frames = await collectOpenAI(result.response);
  assert.equal(frames.map((f) => f.choices[0].delta.content).filter(Boolean).join(""), "你好OK");
  assert.equal(frames.at(-1).choices[0].finish_reason, "stop");
  assert.equal(frames.at(-1).usage.total_tokens, 15);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/agent\/v3\/create_agent_task$/);
});

test("task client uploads current images and embeds image_id parts", async () => {
  const seenUrls = [];
  const fetchMock = async (url, init) => {
    seenUrls.push(url);
    if (url.endsWith("/get_resource_upload_url")) {
      return new Response(JSON.stringify({ store_infos: [{ store_uri: "bucket/obj.png", auth: "put-token" }], upload_hosts: ["https://upload.example"], session_key: "sk" }));
    }
    if (init.method === "PUT") return new Response("ok", { status: 200 });
    if (url.endsWith("/commit_resource_upload_result")) {
      return new Response(JSON.stringify({ override_resource_id: "img-123" }));
    }
    const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
    assert.equal(task.user_input.messages[1].type, "image");
    assert.equal(task.user_input.messages[1].image_id, "img-123");
    return sse(frame("thought", { reasoning_content: "", thought: "红" }) + frame("turn_completion", { task_completion: true }));
  };
  const client = createAgentTaskClient({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, {
    model: "kimi-k3",
    supportsImages: true,
    openAIMessages: [{
      role: "user",
      content: [
        { type: "text", text: "颜色?" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + Buffer.from("img-bytes").toString("base64") } },
      ],
    }],
  }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  const frames = await collectOpenAI(result.response);
  assert.equal(frames.map((f) => f.choices[0].delta.content).filter(Boolean).join(""), "红");
  assert.ok(seenUrls.some((u) => u.endsWith("/get_resource_upload_url")));
});

test("task client rotates conversation_id once when task answers 4011 before output", async () => {
  const convIds = [];
  let n = 0;
  const fetchMock = async (url, init) => {
    const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
    convIds.push(task.conversation_id);
    n++;
    if (n === 1) return sse(frame("error", { code: 4011, message: "access_rejected [U002]" }));
    return sse(frame("thought", { reasoning_content: "", thought: "OK" }) + frame("turn_completion", { task_completion: true }));
  };
  const client = createAgentTaskClient({ fetch: fetchMock, explain: (x) => x, sanitize: (x) => x });
  const result = await client.chatStream(credential, {
    model: "kimi-k3.2-flash",
    openAIMessages: [{ role: "user", content: "unique prompt for rotation test" }],
  }, AbortSignal.timeout(5000));
  assert.equal(result.ok, true);
  assert.equal(convIds.length, 2);
  assert.notEqual(convIds[0], convIds[1]);
  await collectOpenAI(result.response);
});

test("task client rejects truncated stream before tool execution and marks mid-stream truncation as error", async () => {
  // 首段只收到半截 tool_call 就 EOF：直接返回失败，不向下游发半成品调用
  const early = createAgentTaskClient({
    fetch: async () => sse(frame("tool_call", { toolcall_id: "c1", tool_name: "run_mcp", arguments: '{"args":' })),
    explain: (x) => x,
    sanitize: (x) => x,
  });
  const r1 = await early.chatStream(credential, {
    model: "m",
    openAIMessages: [{ role: "user", content: "run" }],
  }, AbortSignal.timeout(5000));
  assert.equal(r1.ok, false);

  // 已流出正文后 EOF（无 turn_completion）：finish_reason 必须是 error，不能是 stop/tool_calls
  const mid = createAgentTaskClient({
    fetch: async () =>
      sse(
        frame("thought", { reasoning_content: "", thought: "说到一半" }) +
          frame("tool_call", { toolcall_id: "c1", tool_name: "run_mcp", arguments: '{"args":' }),
      ),
    explain: (x) => x,
    sanitize: (x) => x,
  });
  const r2 = await mid.chatStream(credential, {
    model: "m",
    openAIMessages: [{ role: "user", content: "run" }],
  }, AbortSignal.timeout(5000));
  assert.equal(r2.ok, true);
  const frames = await collectOpenAI(r2.response);
  assert.equal(frames.at(-1).choices[0].finish_reason, "error");
});

test("fallback router switches on 4011, remembers per account and honors opt-out", async () => {
  const calls = [];
  const env = {};
  const legacy = async (_c, body) => {
    calls.push("legacy:" + _c.userId);
    return body.fail401 ? { ok: false, status: 403, upstreamCode: 4011, kind: "upstream", message: "4011" } : { ok: true };
  };
  const task = {
    chatStream: async (c) => {
      calls.push("task:" + c.userId);
      return { ok: true };
    },
  };
  const route = createFallbackChatClient({ legacy, task, env });
  const credA = { userId: "a", token: "tok-a" }, credB = { userId: "b", token: "tok-b" };

  assert.equal((await route(credA, { fail401: false })).ok, true);
  assert.deepEqual(calls, ["legacy:a"]);

  calls.length = 0;
  assert.equal((await route(credA, { fail401: true })).ok, true);
  assert.equal((await route(credA, { fail401: true })).ok, true);
  assert.deepEqual(calls, ["legacy:a", "task:a", "task:a"]);

  // 另一个账号互不影响
  assert.equal((await route(credB, { fail401: false })).ok, true);
  assert.equal(calls.at(-1), "legacy:b");

  // 401（真鉴权失效）不触发任务回退
  const routeAuth = createFallbackChatClient({
    legacy: async () => ({ ok: false, status: 401, kind: "auth", message: "401" }),
    task,
    env,
  });
  assert.equal((await routeAuth(credA, {})).status, 401);

  // 显式关闭回退
  env.DSH_TRAE_AGENT_TASK = "0";
  const routeOff = createFallbackChatClient({ legacy, task, env });
  const rOff = await routeOff(credB, { fail401: true });
  assert.equal(rOff.ok, false);
});
