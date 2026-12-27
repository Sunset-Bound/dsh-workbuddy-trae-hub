import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import {
  createAgentTaskClient,
  createFallbackChatClient,
  createTaskTranslator,
  flattenTaskMessages,
  mergeTaskArguments,
  prepareTaskHistory,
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

test("task client distinguishes HTTP 403 / 4011 / U002 from rate limits and login errors", async () => {
  const denied = "access_rejected [U002]";
  async function request(status, error) {
    const client = createAgentTaskClient({
      fetch: async () => Response.json(error, { status, headers: { "Retry-After": "37" } }),
    });
    const result = await client.chatStream(credential, {
      model: "mock", openAIMessages: [{ role: "user", content: "test" }],
    }, AbortSignal.timeout(5000));
    assert.equal(result.ok, false);
    return result;
  }
  const blocked = await request(403, { code: 4011, message: denied + " private-detail" });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.kind, "trae_access_denied");
  assert.equal(blocked.upstreamCode, 4011);
  assert.match(blocked.message, /HTTP 403.*U002/);
  assert.doesNotMatch(blocked.message, /private-detail/);
  assert.equal(blocked.retryMs, undefined);
  const nested = await request(403, { error: { code: "4011", message: "ACCESS_REJECTED[U002]" } });
  assert.equal(nested.kind, "trae_access_denied");
  const limited = await request(429, { code: 4011, message: denied });
  assert.equal(limited.status, 429);
  assert.equal(limited.kind, "rate_limit");
  assert.equal(limited.retryMs, 37000);
  assert.equal((await request(403, { code: 4011, message: "other" })).kind, "trae_access_denied");
  assert.equal((await request(403, { code: 4000, message: denied })).kind, "trae_access_denied");
  assert.equal((await request(401, { message: "expired" })).kind, "auth");
});

test("task client rotates conversation_id once when task answers 4011 before output", async () => {
  const convIds = [];
  let n = 0;
  const fetchMock = async (url, init) => {
    const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
    convIds.push(task.conversation_id);
    n++;
    if (n === 1) return sse(frame("error", { code: 4011, message: "conversation unavailable" }));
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
    return body.fail401 ? { ok: false, status: 502, upstreamCode: 4011, kind: "upstream", message: "4011" } : { ok: true };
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

test("task errors and EOF never publish buffered tool calls", () => {
  for (const end of ["", frame("turn_completion", { finish_reason: "error" })]) {
    const parser = createTaskTranslator({ tools: [{ name: "read" }], explain: String });
    const events = [...parser.push(Buffer.from(
      frame("output", { response: "a" }) +
      frame("tool_call", { toolcall_id: "a", tool_name: "read", arguments: '{"path":"partial' }) + end
    )), ...parser.end()];
    assert.equal(events.at(-1).data.finish_reason, "error");
    assert(!events.some(e => e.data.tool_calls));
  }
});

test("parallel image uploads deduplicate within a turn and retain order", async () => {
  let active = 0, peak = 0, count = 0;
  const fetch = async (url, init) => {
    if (url.endsWith("/get_resource_upload_url")) {
      const id = ++count;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, id === 1 ? 25 : 1));
      active--;
      return Response.json({ store_infos: [{ store_uri: "file" + id }], upload_hosts: ["https://upload.example"] });
    }
    if (init.method === "PUT") return new Response("ok");
    if (url.endsWith("/commit_resource_upload_result")) return Response.json({});
    const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
    assert.deepEqual(task.user_input.messages.filter(m => m.type === "image").map(m => m.image_id),
      ["file1", "file2", "file1", "file3", "file4"]);
    return sse(frame("output", { response: "ok" }) + frame("turn_completion", {}));
  };
  const content = [{ type: "text", text: "inspect" }, ...["a","b","a","c","d"].map(id => ({
    type: "image_url", image_url: { url: "data:image/png;base64," + Buffer.from("parallel-" + id).toString("base64") },
  }))];
  const client = createAgentTaskClient({ fetch, explain: String, sanitize: x => x });
  const result = await client.chatStream(credential, { model: "m", openAIMessages: [{ role: "user", content }] });
  assert.equal(result.ok, true, result.message);
  await collectOpenAI(result.response);
  assert.equal(peak, 3);
  assert.equal(count, 4);
});

test("Trae Solo route preference survives client recreation, expires and ignores failed starts", async t => {
  const { mkdtemp, rm, readdir, readFile, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "hub-route-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const soloCredential = { ...credential, product: { id: "solo" } };
  let legacyCalls = 0, ok = false;
  const client = () => createFallbackChatClient({
    home, env: {},
    legacy: async () => { legacyCalls++; return { ok: false, upstreamCode: 4011 }; },
    task: { chatStream: async () => ({ ok, status: ok ? 200 : 403 }) },
  });
  const route = client();
  await route(soloCredential, {});
  assert.deepEqual(await readdir(home), []);
  ok = true;
  await route(soloCredential, {});
  assert.equal(legacyCalls, 2);
  await t.waitFor(async () => {
    const [file] = await readdir(home);
    assert.match(file, /^\.hub-trae-route-[0-9a-f]{64}$/);
    assert(Number(await readFile(join(home, file), "utf8")) > Date.now());
  });
  await client()(soloCredential, {});
  assert.equal(legacyCalls, 2);
  await writeFile(join(home, (await readdir(home))[0]), "1");
  ok = false;
  await client()(soloCredential, {});
  assert.equal(legacyCalls, 3);
});

test("a broken parallel tool batch is never partially dispatched", () => {
  for (const [tool_name, args, reason] of [
    ["lookup", '{"key":', "stop"],
    ["not_declared", '{"key":"x"}', "stop"],
    ["lookup", '{"key":"x"}', "max_tokens"],
    ["run_mcp", '{"tool_name":"lookup","args":"{\\"key\\":"}', "stop"],
  ]) {
    const parser = createTaskTranslator({ tools: [{ name: "lookup" }], explain: String });
    const events = parser.push(Buffer.from(
      frame("tool_call", { toolcall_id: "a", tool_name: "lookup", arguments: '{"key":"good"}' }) +
      frame("tool_call", { toolcall_id: "b", tool_name, arguments: args }) +
      frame("turn_completion", { finish_reason: reason })
    ));
    assert.equal(events.at(-1).data.finish_reason, "error");
    assert(!events.some(e => e.data.tool_calls));
  }
});

test("parallel tool fragments keep their indexes across split metadata and UTF-8", () => {
  const parser = createTaskTranslator({ tools: [{ name: "lookup" }], explain: String });
  const wire =
    frame("tool_call", { toolcall_id: "a", tool_name: "lookup", index: 0, arguments: '{"key":"' }) +
    frame("tool_call", { toolcall_id: "b", tool_name: "lookup", index: 1, arguments: '{"key":"' }) +
    frame("tool_call", { index: 1, arguments: '乙🌱"}' }) +
    frame("tool_call", { index: 0, arguments: '甲"}' }) + frame("turn_completion", {});
  const events = [];
  for (const b of Buffer.from(wire)) events.push(...parser.push(Buffer.of(b)));
  const calls = events[0].data.tool_calls;
  assert.deepEqual(calls.map(c => [c.id, JSON.parse(c.function.arguments).key]), [["a","甲"],["b","乙🌱"]]);
  // The OpenAI layer maps a successful batch to tool_calls.
  assert.equal(events.at(-1).data.finish_reason, "stop");
});

test("the history budget excludes uploaded bytes and unsent reasoning, preserving latest tools", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64," + "AAAA".repeat(10000) } };
  const messages = [
    { role: "system", content: "rules" },
    { role: "user", content: [image, { type: "text", text: "inspect" }] },
    { role: "assistant", reasoning_content: "x".repeat(60000), tool_calls: [{ id: "k", function: { name: "find", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "k", content: "early-" + "x".repeat(30000) + "-end" },
    { role: "assistant", tool_calls: [{ id: "n", function: { name: "find", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "n", content: "latest" },
  ];
  assert.equal(prepareTaskHistory(messages, 40000).messages, messages);
  const copy = prepareTaskHistory(messages, 4096).messages;
  assert.equal(copy[1].content[0], image);
  assert.match(copy[3].content, /^early-[\s\S]*省略[\s\S]*-end$/);
  assert.equal(copy[5].content, "latest");
  assert.equal(copy[4].tool_calls[0].id, "n");
  assert.equal(messages[3].content.length, 30010);
});

test("escape-heavy histories fit the final task body before exactly one inference", async () => {
  let posts = 0, compacted;
  const original = "head" + '\\'.repeat(420000) + "tail";
  const client = createAgentTaskClient({
    fetch: async (_, init) => {
      posts++;
      assert(Buffer.byteLength(init.body) < 8 * 1024 * 1024);
      const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
      const prompt = task.user_input.messages[0].text_content;
      assert(prompt.includes("省略") && prompt.includes("head") && prompt.includes("tail"));
      return sse(frame("output", {response:"ok"}) + frame("turn_completion", {}));
    }, explain: String, sanitize: x => x,
  });
  const result = await client.chatStream(credential, { model: "m", openAIMessages: [
    {role:"user",content:"inspect"}, {role:"tool",tool_call_id:"id",content:original}
  ] }, undefined, undefined, r => { compacted = r; });
  assert.equal(result.ok, true, result.message);
  await collectOpenAI(result.response);
  assert.equal(posts, 1);
  assert(compacted.after < compacted.before);
});


test("valid tools propagate settled cache usage, missing required fields fail closed", async () => {
  let billed = false;
  for (const args of [{step: 7}, {}]) {
    const client = createAgentTaskClient({
      fetch: async () => sse(
        frame("tool_call", {toolcall_id:"step7",tool_name:"lookup",arguments:args}) +
        frame("token_usage", {prompt_tokens:30,completion_tokens:5}) +
        frame("turn_completion", {})
      ),
      explain: String, sanitize: x => x,
      settleCache: async usage => { billed = true; return {...usage, prompt_tokens_details:{cached_tokens:17}}; },
    });
    const result = await client.chatStream(credential, {
      model:"m", openAIMessages:[{role:"user",content:"step"}],
      tools:[{type:"function",function:{name:"lookup",parameters:{type:"object",required:["step"]}}}],
    });
    assert.equal(result.ok, "step" in args);
    if (!result.ok) continue;
    const frames = await collectOpenAI(result.response);
    assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls");
    assert.equal(frames.at(-1).usage.completion_tokens, 5);
    assert.equal(frames.at(-1).usage.prompt_tokens_details.cached_tokens, 17);
    assert.equal(frames[0].choices[0].delta.tool_calls[0].function.arguments, '{"step":7}');
  }
  assert.equal(billed, true);
});

test("session binding survives history rotation and isolates identical opening prompts", async () => {
  const ids = [];
  const client = createAgentTaskClient({
    fetch: async (_, init) => {
      const task = unseal({ body: init.body, pin: init.headers["X-Request-Pin"], at: init.headers["X-Requested-At"] });
      assert(!JSON.stringify(task).includes("local-fixture"));
      ids.push(task.conversation_id);
      return sse(frame("output", {response:"ok"}) + frame("turn_completion", {}));
    }, explain: String, sanitize: x => x,
  });
  for (const [localSession,content] of [["local-fixture-1","hello"],["local-fixture-2","hello"],["local-fixture-1","summary"]]) {
    const result = await client.chatStream(credential, { model:"m",localSession,openAIMessages:[{role:"user",content}] });
    assert(result.ok);
    await collectOpenAI(result.response);
  }
  assert.notEqual(ids[0],ids[1]);
  assert.equal(ids[0],ids[2]);
});

test("Trae retries a pre-stream 504 once with shorter task history and preserves the latest tool result", async () => {
  const body = { model: "demo", openAIMessages: [
    { role: "system", content: "rules" },
    { role: "user", content: "request" },
    { role: "tool", content: "x".repeat(400000) },
    { role: "tool", content: "latest" },
  ] };
  const seen = [];
  const route = createFallbackChatClient({
    env: { DSH_TRAE_AGENT_TASK: "1" },
    task: { async chatStream(_, input) {
      seen.push(input);
      return seen.length === 1 ? { ok: false, status: 504, kind: "upstream" } : { ok: true };
    } },
  });
  assert.equal((await route({}, body)).ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].model, body.model);
  assert.equal(body.openAIMessages[2].content.length, 400000);
  const retry = seen[1].openAIMessages;
  assert.ok(retry[2].content.length < 256 * 1024);
  assert.deepEqual([retry[0].content, retry[1].content, retry[3].content], ["rules", "request", "latest"]);
});

test("Trae bounds repeated gateway timeouts and removes the HTML error page", async () => {
  let calls = 0;
  const route = createFallbackChatClient({
    env: {},
    legacy: async () => {
      calls++;
      return { ok: false, status: 504, kind: "upstream", message: "<html>timeout</html>" };
    },
  });
  const result = await route({}, {});
  assert.equal(calls, 2);
  assert.equal(result.status, 504);
  assert.match(result.message, /超时/);
  assert.doesNotMatch(result.message, /html/);
});

test("Trae respects cancellation during backoff and never replays an open stream or unrelated error", async () => {
  for (const status of [200, 401, 403, 429, 502, 504]) {
    const controller = new AbortController();
    let calls = 0;
    const result = { ok: status === 200, status, kind: "upstream" };
    const route = createFallbackChatClient({
      env: { DSH_TRAE_AGENT_TASK: "0" },
      legacy: async () => { calls++; return result; },
    });
    const pending = route({}, {}, controller.signal);
    if (status === 504) {
      queueMicrotask(() => controller.abort());
      await assert.rejects(pending, { name: "AbortError" });
    } else assert.equal(await pending, result);
    assert.equal(calls, 1);
  }
});

test("Trae keeps a successful smaller budget only for the same session, model and account", async () => {
  const sizes = [50614, 14704, 18696, 13913, 20577, 11845];
  const messages = sizes.map((n, i) => ({ role: "tool", tool_call_id: String(i), content: "x".repeat(n) }));
  const body = { model: "demo", localSession: "sessionA", openAIMessages: messages,
    get messages() { return this.openAIMessages; } };
  const seen = [];
  const route = createFallbackChatClient({
    env: { DSH_TRAE_AGENT_TASK: "0" },
    legacy: async (_, input) => {
      seen.push(input.messages);
      return seen.length === 1 ? { ok: false, kind: "upstream", status: 504 } : { ok: true };
    },
  });
  const user = {userId: "a"};
  await route(user, body);
  await route(user, body);
  await route({userId: "b"}, body);
  body.localSession = "sessionB";
  await route(user, body);
  body.localSession = "sessionA";
  body.model = "other";
  await route(user, body);
  assert.equal(seen.length, 6);
  assert.equal(seen[0], messages);
  assert.ok(JSON.stringify(seen[1]).length < 100000);
  assert.deepEqual(seen[1], seen[2]);
  assert.deepEqual(seen[1].at(-1), messages.at(-1));
  for (const input of seen.slice(3)) assert.equal(input, messages);
  assert.deepEqual(messages.map(m => m.content.length), sizes);
});

test("Trae shortens even one huge tool result without losing images, instructions, IDs or UTF-8", async () => {
  const {compactToolText} = await import("../lib/providers/trae/gateway-retry.js");
  const text = "start" + "测试🌱".repeat(65000) + "end";
  const image = {type:"image_url", image_url:{url:"data:image/png;base64,AAAA"}};
  const input = [{role:"system", content:text}, {role:"user", content:text},
    {role:"assistant", tool_calls:[{id:"id"}]},
    {role:"tool", tool_call_id:"id", content:[image,{type:"text", text}]}];
  const output = compactToolText(input, 96 * 1024);
  assert.equal(input[3].content[1].text, text);
  assert.deepEqual(output.slice(0,3), input.slice(0,3));
  assert.equal(output[3].tool_call_id, "id");
  assert.equal(output[3].content[0], image);
  const short = output[3].content[1].text;
  assert.ok(short.isWellFormed() && Buffer.byteLength(short) < 96 * 1024);
  assert.match(short, /^start.*省略.*end$/s);
  const before = process.env.DSH_HUB_CONTEXT_MODE;
  try {
    process.env.DSH_HUB_CONTEXT_MODE = "strict";
    assert.equal(compactToolText(input, 96 * 1024), input);
  } finally {
    if (before === undefined) delete process.env.DSH_HUB_CONTEXT_MODE;
    else process.env.DSH_HUB_CONTEXT_MODE = before;
  }
});

test("Trae CN pads only available_tool_list and keeps all real MCP tools", async () => {
  for (const count of [0, 1, 9, 10, 16, 20]) {
    const names = Array.from({ length: count }, (_, i) => "echo" + i);
    const tools = [...names, ...names, "__trae_client_tool_slot_0"].map(name => ({ name }));
    let task;
    const client = createAgentTaskClient({
      fetch: async (_, { body, headers }) => {
        task = unseal({ body, pin: headers["X-Request-Pin"], at: headers["X-Requested-At"] });
        return sse(frame("output", { response: "ok" }) + frame("turn_completion", {}));
      },
      explain: x => x, sanitize: x => x,
    });
    const result = await client.chatStream(credential, {
      model: "test", messages: [{ role: "user", content: "hi" }], tools,
    }, AbortSignal.timeout(5000));
    assert.equal(result.ok, true);
    await collectOpenAI(result.response);
    assert.deepEqual(task.available_tool_list, Array.from({ length: Math.max(16, count) },
      (_, i) => i < count ? "client_" + names[i] : "__trae_client_tool_slot_" + i));
    assert.deepEqual(task.mcp_tool_name.client ?? [], names);
    assert.deepEqual(task.mcp_tool_list.flatMap(s => s.tools.map(t => t.name)), names);
  }
});

test("Trae rejects reserved slots and undeclared tools directly and via run_mcp", () => {
  const slot = "__trae_client_tool_slot_0";
  for (const name of [slot, "client_" + slot, "unknown"]) {
    for (const wrapped of [true, false]) {
      const t = createTaskTranslator({ tools: [{ name: slot }, { name: "echo" }], explain: x => x });
      const events = t.push(Buffer.from(frame("tool_call", {
        tool_name: wrapped ? "run_mcp" : name,
        arguments: wrapped ? { server_name: "client", tool_name: name, args: {} } : {},
      }) + frame("turn_completion", {})));
      assert.equal(t.state.failed, true);
      assert.equal(events.some(e => e.data?.tool_calls), false);
    }
  }
});

test("CN uses task first without cached route and respects explicit opt-out", async () => {
  const env = {};
  const route = createFallbackChatClient({ env, legacy: async () => "legacy",
    task: { chatStream: async () => "task" } });
  for (const product of ["cn", { id: "cn" }]) {
    assert.equal(await route({ product }, {}), "task");
  }
  assert.equal(await route({ product: { id: "solo" } }, {}), "legacy");
  env.DSH_TRAE_AGENT_TASK = "0";
  assert.equal(await route(credential, {}), "legacy");
});

test("CN stops immediately on denied SSE, JSON, HTTP and actual rate limits", async () => {
  const error = { code: 4011, message: "access_rejected [U002]" };
  for (const status of [403, 429, 200, "sse"]) {
    let count = 0;
    const task = createAgentTaskClient({ explain: x => x, fetch: async () => {
      count++;
      return status === "sse" ? sse(frame("error", error)) : Response.json(error, { status });
    } });
    const run = createFallbackChatClient({ task, env: {}, legacy: () => assert.fail("legacy") });
    const result = await run(credential, { model: "demo", openAIMessages: [{ role:"user", content:"hi" }] }, AbortSignal.timeout(5000));
    assert.equal(count, 1);
    assert.equal(result.kind, status === 429 ? "rate_limit" : "trae_access_denied");
  }
});

test("Trae retries a failed connection only once and never replays an ambiguous POST", async () => {
  for (const [code, expected] of [["UND_ERR_CONNECT_TIMEOUT", 2], ["UND_ERR_SOCKET", 1], ["ECONNRESET", 1]]) {
    let calls = 0;
    const client = createAgentTaskClient({ fetch: async () => {
      calls++;
      throw new TypeError("fetch failed", { cause: { code } });
    }});
    const result = await client.chatStream(credential, {model:"m",openAIMessages:[{role:"user",content:"test"}]});
    assert.equal(result.kind, "network");
    assert.equal(calls, expected);
    assert.ok(result.message.includes(code));
  }
});

test("cancelling during connection backoff prevents a second task", async () => {
  let calls = 0;
  const controller = new AbortController();
  const client = createAgentTaskClient({ fetch: async () => {
    calls++;
    setTimeout(() => controller.abort(), 10);
    throw new TypeError("fetch failed", { cause: { code:"EAI_AGAIN" } });
  }});
  await assert.rejects(client.chatStream(credential, {model:"m",openAIMessages:[{role:"user",content:"test"}]}, controller.signal), {name:"AbortError"});
  assert.equal(calls, 1);
});

test("task merges split cache counters and recovers a zero-byte socket failure", async () => {
  let calls = 0;
  const client = createAgentTaskClient({
    explain:String, sanitize:String,
    fetch: async () => {
      if (++calls === 1) throw new TypeError("fetch failed", {cause:{
        code:"UND_ERR_SOCKET", socket:{bytesRead:0,bytesWritten:0}
      }});
      return sse(frame("output",{response:"ok"}) +
        frame("token_usage",{input_tokens:100}) +
        frame("token_usage",{token_usage:{cacheReadToken:"62"}}) +
        frame("token_usage",{prompt_tokens:100,completion_tokens:8, cached_tokens:0}) +
        frame("turn_completion",{}));
    }
  });
  const result = await client.chatStream(credential,{model:"m",openAIMessages:[{role:"user",content:"test"}]});
  assert.equal(calls,2);
  const usage = (await collectOpenAI(result.response)).at(-1).usage;
  assert.equal(usage.prompt_tokens_details.cached_tokens,62);
  assert.equal(usage.total_tokens,108);
});

test("socket loss after transmission cannot duplicate a task", async () => {
  let calls = 0;
  const client = createAgentTaskClient({ fetch:async()=>{
    calls++;
    throw new TypeError("fetch failed",{cause:{code:"UND_ERR_SOCKET",socket:{bytesRead:0,bytesWritten:2024}}});
  }});
  const result = await client.chatStream(credential,{model:"m",openAIMessages:[{role:"user",content:"test"}]});
  assert.equal(calls,1);
  assert.match(result.message,/未自动重发/);
});

test("long task history protects recent parallel results and preserves source", async () => {
  const {fastTaskHistory} = await import("../lib/providers/trae/gateway-retry.js");
  const history = [{role:"system",content:"rules"},{role:"user",content:"input"}];
  for(let i=0;i<6;i++){
    const ids=[i+"a",i+"b"];
    history.push({role:"assistant",tool_calls:ids.map(id=>({id}))});
    for(const id of ids) history.push({role:"tool",tool_call_id:id,content:"a".repeat(18000)});
  }
  assert.equal(fastTaskHistory(history.slice(0,14)).length,14);
  const reduced = fastTaskHistory(history);
  assert.deepEqual(reduced.slice(-6),history.slice(-6));
  assert.deepEqual(reduced.map(m=>m.tool_call_id),history.map(m=>m.tool_call_id));
  assert.deepEqual(reduced.slice(0,3),history.slice(0,3));
  assert.match(reduced[3].content,/省略/);
  assert.equal(history[3].content.length,18000);
});
