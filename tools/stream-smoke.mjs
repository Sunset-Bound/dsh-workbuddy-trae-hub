// Run after host-smoke. Only local fixture HTTP requests are allowed.
import "./host-smoke.mjs";
import assert from "node:assert/strict";
const { createTraeShim, createTraeClient, createSseReader } = await import("../lib/providers/trae/index.js");
const { createWorkBuddyShim } = await import("../lib/providers/workbuddy/index.js");
import { performanceSnapshot } from "../lib/shared/performance.js";
const models = [{ id: "mock" }];
const options = {
  store: {
    resolve: async () => ({
      domain: "example.invalid",
      gateway: "https://example.invalid",
      userId: "fixture",
      token: "fake",
    }),
  },
  catalog: { current: () => models },
  settings: () => ({ product: "cn", function: "test", functions: ["test"] }),
};
const packet =
  'event: output\r\ndata: {"response":"你好"}\r\n\r\nevent: token_usage\ndata: {"usage":{"prompt_tokens":30,"completion_tokens":5}}\n\nevent: done\ndata: {"finish_reason":"stop"}';
const bytes = Buffer.from(packet);
for (let i = 1; i < bytes.length; i++) {
  const p = createSseReader(),
    events = [...p.push(bytes.subarray(0, i)), ...p.push(bytes.subarray(i)), ...p.end()];
  assert.equal(events.length, 3);
  assert.equal(events[0].data.response, "你好");
  assert.equal(events[2].data.finish_reason, "stop");
}
const nativeFetch = globalThis.fetch;
const enc = new TextEncoder();
const wbEvent =
  'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"usage":{"completion_tokens":5},"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
globalThis.fetch = async (url) => {
  assert.equal(new URL(url).hostname, "example.invalid");
  return new Response(
    new ReadableStream({
      start(c) {
        for (const byte of bytes) c.enqueue(Buffer.of(byte));
        c.close();
      },
    }),
  );
};
try {
  for (const kind of ["workbuddy1", "trae"]) {
    const isWB = kind === "workbuddy1";
    const client = isWB
      ? {
          chatStream: async (_, body) => {
            assert.equal(JSON.parse(body).stream, true);
            return { ok: true, response: new Response(enc.encode(wbEvent)) };
          },
        }
      : createTraeClient({});
    const shim = (isWB ? createWorkBuddyShim : createTraeShim)({ ...options, client, providerId: kind });
    try {
      await shim.ready;
      const payload = { model: "mock", messages: [{ role: "user", content: "test" }] };
      const response = await nativeFetch(shim.baseUrl() + "/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + shim.token(), "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      const lines = text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6));
      assert.equal(lines.pop(), "[DONE]");
      const frames = lines.map((line) => JSON.parse(line));
      assert.equal(frames[0].choices[0].delta.content, "你好");
      assert.equal(frames.at(-1).usage.completion_tokens, 5);
      const row = performanceSnapshot().find((r) => r.provider === kind);
      assert.equal(row.last, "ok");
      assert.equal(row.output, 5);
      assert.equal(row.active, 0);
    } finally {
      await shim.close();
    }
  }
  // No product on the credential: exercise legacy routing, including the first SSE error.
  const denied = { code: 4011, message: "access_rejected [U002] private-detail" };
  for (const [providerId, reply, reason] of [
    ["traeV5Denied", () => Response.json({error:denied},{status:403}), /v5.*403.*4011.*U002/],
    ["traeV5Stream", () => new Response("event: error\ndata: "+JSON.stringify(denied)+"\n\n",{headers:{"content-type":"text/event-stream"}}), /v5.*4011.*U002/],
    ["traeMisclassified", () => Response.json(denied, {status:401}), /4011.*U002/],
    ["traeJsonDenied", () => Response.json(denied), /响应内拒绝.*U002/],
    ["trae403", () => Response.json(denied, { status: 403 }), /HTTP 403.*U002/],
    ["traeForbidden", () => new Response("private-detail", { status: 403 }), /HTTP 403/],
    ["traeSseDenied", () => new Response("event: error\ndata: " + JSON.stringify(denied) + "\n\n"), /响应内拒绝.*U002/],
  ]) {
    let calls = 0;
    const client = createTraeClient({ fetch: async (_, init) => {
      if (!providerId.startsWith("traeV5")) assert.equal(new Headers(init.headers).get("accept"), "text/event-stream");
      calls++;
      return reply();
    } });
    const store = providerId.startsWith("traeV5") ? {
      resolve: async () => ({...await options.store.resolve(),product:{id:"cn"},appId:"fixture",deviceId:"123456789012345"})
    } : options.store;
    const shim = createTraeShim({ ...options, store, client, providerId });
    try {
      await shim.ready;
      const response = await nativeFetch(shim.baseUrl() + "/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + shim.token(), "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "test" }] }),
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(response.status,400);
      assert.equal(response.headers.get("retry-after"),null);
      const {error}=await response.json();
      assert.equal(error.code,"trae_access_denied");
      assert.match(error.message,reason);
      if(providerId==="traeForbidden") assert.doesNotMatch(error.message,/U002/);
      const post = () => nativeFetch(shim.baseUrl() + "/v1/chat/completions", {
        method:"POST", headers:{authorization:"Bearer " + shim.token(),"content-type":"application/json"},
        body:JSON.stringify({model:"mock",messages:[{role:"user",content:"test"}]}),signal:AbortSignal.timeout(4000)
      });
      const repeated = await post();
      assert.equal(repeated.status,response.status);
      assert.match((await repeated.json()).error.message,/本次未提交/);
      assert.equal(calls, 1, "access denial must not trigger retry or fallback");
      assert.doesNotMatch(error.message, /private-detail/);
      const row = performanceSnapshot().find((r) => r.provider === providerId);
      assert.equal(row.last, "access-denied");
      assert.equal(row.active, 0);
      console.log("PASS:", providerId, response.status, repeated.status, "upstream calls", calls);
    } finally {
      await shim.close();
    }
  }
  const { D: WorkBuddyClient } = await import("../lib/providers/workbuddy/variants-CnrmSn0Q.js");
  for (const wb of [true,false]) {
    let calls=0, mode="connect";
    globalThis.fetch=async()=>{
      calls++;
      if(mode==="login") return new Response("private",{status:401});
      if(mode==="lost" || calls===1) throw new TypeError("private",{cause:{code:mode==="lost"?"UND_ERR_SOCKET":"EAI_AGAIN"}});
      return new Response(wb ? wbEvent : packet);
    };
    const client=wb ? new WorkBuddyClient({resolveChatIdentity:async()=>{throw Error("fixture")}}) : createTraeClient({});
    const shim=(wb ? createWorkBuddyShim : createTraeShim)({...options,client,providerId:wb?"wbRepair":"traeRepair"});
    try {
      await shim.ready;
      const post = () => nativeFetch(shim.baseUrl() + "/v1/chat/completions", {
        method:"POST", headers:{authorization:"Bearer " + shim.token(),"content-type":"application/json"},
        body:JSON.stringify({model:"mock",messages:[{role:"user",content:"test"}]}),signal:AbortSignal.timeout(4000)
      });
      const recovered=await post();
      assert.equal(recovered.status,200);
      assert.match(await recovered.text(),/你好/);
      assert.equal(calls,2);
      mode="lost";
      const lost=await post();
      assert.equal(lost.status,400);
      assert.equal((await lost.json()).error.code,"channel_transport");
      assert.equal(calls,3);
      mode="login";
      const login=await post();
      assert.equal(login.status,400);
      assert.equal((await login.json()).error.code,"channel_login_required");
      assert.equal(calls,4);
    } finally {await shim.close()}
  }
  console.log("PASS: both channels recover pre-send, stop on unknown delivery and distinguish upstream login");
  globalThis.fetch = async () => new Response("Bearer fixture-private-value", {
    status: 429, headers: { "Retry-After": "127" },
  });
  for (const kind of ["workbuddy1", "trae"]) {
    const wb = kind === "workbuddy1";
    const client = wb ? new WorkBuddyClient({ resolveChatIdentity: async () => { throw Error("fixture"); } })
      : createTraeClient({});
    const shim = (wb ? createWorkBuddyShim : createTraeShim)({ ...options, client, providerId: kind });
    try {
      await shim.ready;
      const before = Date.now();
      const response = await nativeFetch(shim.baseUrl() + "/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + shim.token(), "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "test" }] }),
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(response.status, 429);
      assert.doesNotMatch(await response.text(), /fixture-private-value/);
      const row = performanceSnapshot().find((r) => r.provider === kind);
      assert.equal(row.cooldownReason, "limited");
      assert.ok(row.cooldownUntil >= before + 127000 && row.cooldownUntil <= Date.now() + 127000);
    } finally {
      await shim.close();
    }
  }
  console.log("PASS: both providers respect Retry-After and redact bearer errors");
  for (const wb of [true, false]) {
    const providerId = wb ? "workbuddy1" : "trae";
    // This loop changes the fixture response after client creation.
    const client = wb ? new WorkBuddyClient({ resolveChatIdentity: async () => { throw Error("fixture"); } })
      : createTraeClient({ fetch: (...args) => globalThis.fetch(...args) });
    const shim = (wb ? createWorkBuddyShim : createTraeShim)({ ...options, client, providerId });
    let calls = 0, sent;
    globalThis.fetch = async (_, init) => {
      calls++;
      sent = init.body;
      return new Response(wb ? wbEvent : packet);
    };
    try {
      await shim.ready;
      const post = (payload) => nativeFetch(shim.baseUrl() + "/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + shim.token(), "content-type": "application/json" },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
      });
      for (const original of [8530583, 8530962]) {
        const request = { model: "mock", stream: true, messages: [
          { role: "user", content: "inspect" },
          { role: "assistant", tool_calls: [{ id: "x", type: "function", function: { name: "inspect", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "x", content: "" },
          { role: "user", content: "继续" },
        ] };
        request.messages[2].content = "x".repeat(original - Buffer.byteLength(JSON.stringify(request)));
        const response = await post(request);
        assert.equal(response.status, 200);
        assert.match(await response.text(), /\[DONE\]/);
        const row = performanceSnapshot().find((r) => r.provider === providerId);
        assert.equal(row.last, "ok");
        if (wb) assert.equal(row.compaction.before, original);
        assert.equal(row.compaction.after, Buffer.byteLength(sent));
        assert.ok(row.compaction.after <= 8388608);
        assert.ok(sent.includes("继续") && sent.includes("省略"));
        console.log(providerId, row.compaction.before, "->", row.compaction.after);
      }
      const blocked = await post({ model: "mock", messages: [{role:"user", content:"x".repeat(8530583)}] });
      assert.equal(blocked.status, 413);
      assert.match(await blocked.text(), /context_length_exceeded/);
      assert.equal(calls, 2);
      globalThis.fetch = async () => new Response('{"error":{"code":"bili_gate_oversize_refusal_unattributed_bytes"}}', {status:422});
      const gate = await post({model:"mock",messages:[{role:"user",content:"fixture"}]});
      assert.equal(gate.status, 413);
      assert.doesNotMatch(await gate.text(), /bili_gate/);
      const row = performanceSnapshot().find((r) => r.provider === providerId);
      assert.equal(row.active, 0);
      assert.equal(row.last, "ok");
    } finally {
      await shim.close();
    }
  }
  let cancelled = false,
    pulls = 0;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        pull(c) {
          pulls++;
          c.enqueue(enc.encode('event: output\ndata: {"response":"hello"}\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  const slow = await createTraeClient({}).chatStream(await options.store.resolve(), {
    model: "mock",
    messages: [],
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(pulls <= 12, "producer ran ahead of a slow consumer");
  await slow.response.cancel();
  assert.ok(cancelled);
  console.log("PASS: UTF-8 splits, both loopback chat streams, final usage, slow reader and cancellation");
} finally {
  globalThis.fetch = nativeFetch;
}
