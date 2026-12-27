import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { startMeasurement, resetPerformance, performanceSnapshot } from "../lib/shared/performance.js";
import { startStream, observeSse, streamLimits, prepareInput } from "../lib/shared/stream.js";
import { parsePools, createRouter, routeScore } from "../lib/shared/routing.js";
test.beforeEach(() => resetPerformance());
test("duration, TTFT, decode rate, cached input and rolling output", () => {
  const m = startMeasurement("trae", "test", 100);
  m.content(220);
  m.content(1220);
  m.usage({ completion_tokens: 41, prompt_tokens: 40, prompt_tokens_details: { cached_tokens: 10 } });
  m.finish("ok", 1300, 100000);
  m.finish("ok");
  const [r] = performanceSnapshot(100000);
  assert.deepEqual(
    [r.ttft50, r.duration95, r.tps, r.tpm, r.cachePercent, r.successes, r.active],
    [120, 1200, 40, 41, 25, 1, 0],
  );
  assert.equal(performanceSnapshot(160000)[0].tpm, null);
  assert.equal(performanceSnapshot(3700001).length, 0);
});
test("unknown token counts remain unknown", () => {
  const m = startMeasurement("trae", "test", 0);
  m.content(1);
  m.content(1000);
  m.finish("ok");
  const [r] = performanceSnapshot();
  assert.equal(r.tps, null);
  assert.equal(r.tpm, null);
  assert.equal(r.cachePercent, null);
});
test("cancelled calls do not affect health, empty streams do", () => {
  startMeasurement("trae", "test").finish("cancelled");
  assert.equal(performanceSnapshot().length, 0);
  for (let i = 0; i < 3; i++) startMeasurement("trae", "test").finish("ok");
  assert.equal(performanceSnapshot()[0].health, "cooldown");
  const m = startMeasurement("trae", "test");
  m.content();
  m.finish("ok");
  assert.equal(performanceSnapshot()[0].health, "healthy");
});
test("sample window and process-level key limit are bounded", () => {
  for (let i = 0; i < 301; i++) startMeasurement("trae", "m" + i).finish("error");
  for (let i = 0; i < 100; i++) startMeasurement("trae", "m300").finish("error");
  assert.equal(performanceSnapshot().length, 256);
  assert.equal(performanceSnapshot()[0].requests, 64);
});
test("fragmented UTF-8 SSE, keepalives, tool calls and terminal marker", () => {
  let count = 0;
  const trace = startMeasurement("workbuddy1", "test");
  const parser = observeSse(trace, () => count++);
  const text =
    ':hi\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"私密内容"}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{}]}}]}\n\ndata: {"usage":{"completion_tokens":20}}\n\ndata: [DONE]';
  for (const byte of Buffer.from(text)) parser.push(Buffer.of(byte));
  trace.finish(parser.outcome());
  const [r] = performanceSnapshot();
  assert.equal(count, 2);
  assert.equal(r.last, "ok");
  assert.equal(r.output, 20);
  assert.ok(!JSON.stringify(r).includes("私密内容"));
});
test("truncated and errored streams cannot report success", () => {
  for (const [line, expected] of [
    [":ping\n", "truncated"],
    ['data: {"error":"bad"}\ndata: [DONE]\n', "stream-error"],
  ]) {
    const p = observeSse({ content() {}, usage() {} }, () => {});
    p.push(Buffer.from(line));
    assert.equal(p.outcome(), expected);
  }
});
test("configuration has bounded, separate first and idle deadlines", () => {
  assert.deepEqual(streamLimits({ DSH_HUB_FIRST_SECONDS: "1", DSH_HUB_IDLE_SECONDS: "25" }), {
    first: 120000,
    idle: 25000,
  });
});
test("first-output deadline cancels upstream", async () => {
  const res = new EventEmitter();
  res.writeHead = (s) => (res.status = s);
  res.end = () => res.emit("close");
  const flow = startStream(res, "trae", "test", performance.now(), { first: 10, idle: 10 });
  await wait(25);
  assert.equal(res.status, 504);
  assert.ok(flow.signal.aborted);
  assert.equal(performanceSnapshot()[0].last, "first-timeout");
});
test("downstream disconnect cancels pending work", () => {
  const res = new EventEmitter();
  const flow = startStream(res, "trae", "test", performance.now());
  res.emit("close");
  assert.equal(flow.signal.aborted, true);
  assert.equal(performanceSnapshot().length, 0);
});
test("idle limit terminates a stalled stream and cancels its reader", async () => {
  let cancelled = false;
  const res = new EventEmitter();
  res.writeHead = () => {
    res.headersSent = true;
  };
  res.flushHeaders = () => {};
  res.write = () => true;
  res.destroy = () => res.emit("close");
  const flow = startStream(res, "trae", "test", performance.now(), { first: 100, idle: 10 });
  flow.pipe(
    new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  await wait(50);
  assert.ok(cancelled);
  assert.equal(performanceSnapshot()[0].last, "idle-timeout");
});
test("credential and body work overlap without unhandled failures", async () => {
  let resolve;
  const gate = new Promise((r) => (resolve = r));
  const result = await prepareInput({}, {}, { resolve: () => gate }, async () => {
    resolve({});
    return Buffer.from('{"model":"a"}');
  });
  assert.equal(result.request.model, "a");
  const error = await prepareInput(
    {},
    {},
    {
      resolve: async () => {
        throw Error();
      },
    },
    async () => {
      throw Error();
    },
  );
  assert.equal(error.status, 401);
});
const mode = "fast",
  slots = ["trae", "trae2"];
const endpoint = (id, group = "cn") => ({ id, scope: () => group, allows: (m) => m === "test" });
test("routing validates duplicate, mixed family and missing price declarations", () => {
  for (const cfg of [
    [{ mode, slots: ["trae", "workbuddy1"] }],
    [
      { mode, slots },
      { mode, slots },
    ],
    [{ mode: "economy", slots }],
  ])
    assert.throws(() => parsePools(JSON.stringify(cfg)));
  assert.deepEqual(parsePools(""), []);
});
test("only explicit sessions route and a pin never silently changes accounts", () => {
  const a = endpoint("trae"),
    b = endpoint("trae2");
  let fast = "trae2";
  const router = createRouter([{ mode, slots }], (id) => ({
    ttft50: id === fast ? 100 : 500,
    requests: 1,
    successes: 1,
  }));
  router.register(a);
  const dispose = router.register(b);
  const req = { model: "test", session_id: "session" };
  assert.equal(router.choose(a, { model: "test" }), a);
  assert.equal(router.choose(a, req), b);
  fast = "trae";
  assert.equal(router.choose(a, req), b);
  assert.equal(router.choose(a, { ...req, session_id: "other" }), a);
  dispose();
  assert.throws(() => router.choose(a, req));
});
test("never route into a different product, a disabled model or cooling channel", () => {
  for (const condition of ["region", "hidden", "cooldown", "allCooling"]) {
    const a = endpoint("trae"),
      b = endpoint("trae2", condition === "region" ? "solo" : "cn");
    b.allows = () => condition !== "hidden";
    const router = createRouter([{ mode, slots }], (id) => ({
      ttft50: id === a.id ? 200 : 10,
      health: condition === "allCooling" || (condition === "cooldown" && id === b.id) ? "cooldown" : "healthy",
    }));
    router.register(a);
    router.register(b);
    const choose = () => router.choose(a, { model: "test", session_id: "session" });
    if (condition === "allCooling") assert.throws(choose, /No eligible/);
    else assert.equal(choose(), a);
  }
});
test("routing metrics respect explicit costs, speed and reliability", () => {
  assert.ok(routeScore("economy", {}, 1) < routeScore("economy", {}, 2));
  assert.ok(routeScore("throughput", { tps: 100 }) < routeScore("throughput", { tps: 20 }));
  assert.ok(
    routeScore("stable", { successes: 9, requests: 10 }) < routeScore("stable", { successes: 4, requests: 10 }),
  );
  assert.ok(routeScore("balanced", { active: 0 }) < routeScore("balanced", { active: 2 }));
});
test("cold uploads keep the deadline and clean up listeners", async () => {
  const { beforeDeadline } = await import("../lib/shared/stream.js");
  const res = new EventEmitter();
  await assert.rejects(beforeDeadline(wait(30), res, performance.now(), 5), /timeout/);
  assert.equal(res.listenerCount("close"), 0);
});
test("rejected user input cannot reach the streaming client", async () => {
  const res = new EventEmitter(),
    store = { resolve: async () => ({}) };
  for (const str of ["{", "null", "[]", "{}"]) {
    const result = await prepareInput({}, res, store, async () => Buffer.from(str));
    assert.equal(result.status, 400);
  }
});
test("a tool-call delta counts as first output", () => {
  const m = startMeasurement("workbuddy4", "m");
  const p = observeSse(m, () => {});
  p.push(
    Buffer.from(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a"}}]}}]}\n\ndata: [DONE]\n\n',
    ),
  );
  m.finish(p.outcome());
  assert.equal(performanceSnapshot()[0].successes, 1);
});

test("visible throughput excludes initial packet, reasoning, and incomplete responses", () => {
  const stream = startMeasurement("trae", "code", 0);
  stream.content(1);
  stream.text(500, "a".repeat(400));
  stream.text(1500, "🚀".repeat(300));
  stream.finish("ok", 2500);
  const short = startMeasurement("trae", "code", 0);
  short.content(1);
  short.text(100, "a");
  short.text(200, "b".repeat(800));
  short.finish("ok", 300);
  const [stats] = performanceSnapshot();
  assert.equal(stats.cps, 300);
  assert.equal(stats.textSamples, 1);
});
test("speed pools compare like units and stay pinned", () => {
  const a={id:"trae",scope:()=>"cn",allows:()=>true}, b={...a,id:"trae2"};
  for(const mode of ["fast","throughput"]){
    const stats={trae:{ttft50:10,text50:900,cps:200,tps:400,textSamples:3,active:0},
      trae2:{ttft50:50,text50:200,cps:450,tps:100,textSamples:2,active:0}};
    const r=createRouter([{mode,slots:["trae","trae2"]}],id=>stats[id]);
    r.register(a);r.register(b);
    const choose=session_id=>r.choose(a,{model:"code",session_id});
    assert.equal(choose("one"),mode==="fast"?b:a);
    stats.trae2.textSamples=3;
    assert.equal(choose("two"),b);
    assert.equal(choose("one"),mode==="fast"?b:a);
  }
});

test("snapshot cache isolates consumers and updates active counts and cooldown boundaries",()=>{
  const m=startMeasurement("trae","model",0);
  m.finish("auth",1,100);
  const [r]=performanceSnapshot(100);
  r.trend.push(42);
  const active=startMeasurement("trae","model",2);
  assert.equal(performanceSnapshot(101)[0].active,1);
  assert.deepEqual(performanceSnapshot(101)[0].trend,[null]);
  active.finish("cancelled");
  assert.equal(performanceSnapshot(300099)[0].health,"cooldown");
  assert.equal(performanceSnapshot(300100)[0].health,"degraded");
});

test("live stages are independent, and cancellation removes only its own request", () => {
  const a = startMeasurement("trae","demo",10);
  const b = startMeasurement("trae","demo",20);
  assert.equal(performanceSnapshot()[0].live.phase,"waiting");
  a.content(40,"thinking");
  b.content(50,"tools");
  assert.equal(performanceSnapshot()[0].live.phase,"thinking");
  a.finish("cancelled");
  assert.equal(performanceSnapshot()[0].live.phase,"tools");
  b.finish("cancelled");
  assert.deepEqual(performanceSnapshot(),[]);
});

test("Trae deadline leaves headroom for DSH and preserves explicit limits", () => {
  assert.equal(streamLimits({}, "trae").first, 240000);
  assert.equal(streamLimits({}, "workbuddy").first, 120000);
  assert.equal(streamLimits({DSH_HUB_FIRST_SECONDS:"180"}, "trae").first, 180000);
  assert.equal(streamLimits({DSH_HUB_FIRST_SECONDS:"601"}, "trae").first, 240000);
  assert.equal(streamLimits({}, "trae").idle, 90000);
});
