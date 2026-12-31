import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { translateOutput } from "../lib/providers/trae/output.js";
import { createSseReader } from "../lib/providers/trae/events.js";
import { repairToolPairing } from "../lib/providers/workbuddy/history.js";
import { createRefresh, createSweep } from "../lib/shared/refresh.js";
import { resolveTurn } from "../lib/shared/turn.js";
import { createBindings } from "../lib/shared/bindings.js";
import { createRouter, parsePools, routeScore } from "../lib/shared/routing.js";
import { startMeasurement, measureRoute } from "../lib/shared/performance.js";

function stream(events, extra = {}) {
  return translateOutput({
    reader: new ReadableStream({
      start(c) {
        c.close();
      },
    }).getReader(),
    parser: createSseReader(),
    initialEvents: events,
    body: { model: "model" },
    sanitize: (text) => text,
    explain: String,
    settle: async (usage) => usage,
    ...extra,
  });
}
const output = (data) => ({ event: "output", data });
const done = { event: "done", data: { finish_reason: "stop" } };
function parse(text) {
  const lines = text.split("\n\n").filter(Boolean);
  assert.equal(lines.pop(), "data: [DONE]");
  return lines.map((line) => JSON.parse(line.slice(6)));
}
test("tool fragments, reasoning, text, usage and direct telemetry stay in wire order", async () => {
  const frames = [];
  const events = [
    output({
      reasoning_content: "思考",
      response: "你好 🌱",
      tool_calls: [{ id: "abc", type: "function", function_call: { name: "foo", arguments: "" } }],
    }),
    output({ tool_calls: [{ id: "", function_call: { name: "", arguments: '{"x":1}' } }] }),
    { event: "token_usage", data: { usage: { prompt_tokens: 40, completion_tokens: 20 } } },
    done,
    output({ response: "ignored" }),
  ];
  const records = parse(
    await new Response(
      stream(events, { report: (delta, reason, usage) => frames.push({ delta, reason: reason ?? null, usage }) }),
    ).text(),
  );
  assert.equal(records.length, 5);
  assert.deepEqual(
    records.map(({ choices: [c], usage }) => ({ delta: c.delta, reason: c.finish_reason, usage })),
    frames,
  );
  assert.equal(records[0].choices[0].delta.reasoning_content, "思考");
  assert.equal(records[1].choices[0].delta.content, "你好 🌱");
  assert.deepEqual(records[3].choices[0].delta.tool_calls, [{ index: 0, function: { arguments: '{"x":1}' } }]);
  assert.equal(records.at(-1).choices[0].finish_reason, "tool_calls");
  assert.equal(records.at(-1).usage.completion_tokens, 20);
});
test("first frame arrives before the next read or final billing lookup resolves", async () => {
  const billing = Promise.withResolvers();
  const reader = stream([output({ response: "first" }), done], { settle: () => billing.promise }).getReader();
  const first = await reader.read();
  assert.match(first.value.toString(), /first/);
  billing.resolve();
  assert.match((await reader.read()).value.toString(), /DONE/);
  assert.equal((await reader.read()).done, true);
});
test("backpressure bounds translated frames even inside one large provider packet", async () => {
  let reports = 0,
    cancels = 0;
  const reader = {
    cancel: async () => {
      cancels++;
    },
    read: async () => assert.fail(),
  };
  const source = stream(
    Array.from({ length: 3000 }, () => output({ response: "text" })),
    { reader, report: () => reports++ },
  );
  const target = source.getReader();
  await target.read();
  await new Promise((resolve) => setImmediate(resolve));
  assert(reports > 0 && reports < 100);
  await target.cancel();
  assert.equal(cancels, 1);
});
test("upstream errors or missing done must not turn into successful tool execution", async () => {
  for (const last of [
    [],
    [{ event: "error", data: { message: "fault" } }, done],
    [{ event: "done", data: { finish_reason: "error" } }],
  ]) {
    const frames = parse(
      await new Response(stream([output({ tool_calls: [{ function: { name: "x" } }] }), ...last])).text(),
    );
    assert.equal(frames.at(-1).choices[0].finish_reason, "error");
  }
});
test("parser accepts split UTF-8, CRLF, comments, multi-line data and an unterminated final record", () => {
  const parser = createSseReader(),
    events = [];
  for (const byte of Buffer.from(
    ':ping\r\nevent: output\r\ndata: {\r\ndata: "response":"中🌊"}\r\n\r\nevent: done\ndata: {}',
  ))
    events.push(...parser.push(Buffer.of(byte)));
  events.push(...parser.end());
  assert.deepEqual(events, [output({ response: "中🌊" }), { event: "done", data: {} }]);
  assert.deepEqual(parser.end(), []);
});
test("complete WorkBuddy histories retain references and damaged pairs are repaired selectively", () => {
  const call = (id) => ({ id, function: { name: "foo" } });
  const result = (id) => ({ role: "tool", tool_call_id: id, content: "ok" });
  const good = [{ role: "assistant", tool_calls: [call("a")] }, result("a")];
  const body = { messages: good };
  repairToolPairing(body);
  assert.equal(body.messages, good);
  body.messages = [
    result("orphan"),
    ...good,
    { role: "assistant", content: "kept", tool_calls: [call("b"), { id: "c", function: { name: " " } }] },
    result("c"),
  ];
  repairToolPairing(body);
  assert.deepEqual(body.messages, [...good, { role: "assistant", content: "kept" }]);
});
test("one bounded sweep shares overlapping ticks and isolates bad accounts", async () => {
  const gate = Promise.withResolvers();
  let busy = 0,
    peak = 0;
  const seen = [],
    errors = [];
  const sweep = createSweep(
    [1, 2, 3, 4, 5, 6],
    async (n) => {
      seen.push(n);
      peak = Math.max(++busy, peak);
      await gate.promise;
      busy--;
      if (n === 2) throw Error();
    },
    (n) => errors.push(n),
  );
  const task = sweep.tick();
  assert.equal(sweep.tick(), task);
  gate.resolve();
  await task;
  assert.equal(peak, 4);
  assert.deepEqual(errors, [2]);
  assert.equal(seen.length, 6);
  sweep.stop();
  await sweep.tick();
  assert.equal(seen.length, 6);
});
test("Trae manual requests join exactly one forced pass after a failed background task", async () => {
  const calls = [];
  const refresh = createRefresh(async (force) => {
    calls.push(force);
    if (!force) throw Error("failed");
    return true;
  });
  const first = refresh(),
    second = refresh(true);
  assert.equal(refresh(true), second);
  await assert.rejects(first);
  assert.equal(await second, true);
  assert.deepEqual(calls, [false, true]);
});
test("the oldest expired binding is reclaimed without evicting a recently used one", () => {
  const pins = createBindings(2);
  pins.remember("a", {}, 0);
  pins.remember("b", {}, 1);
  pins.remember("a", pins.read("a", 2), 2);
  assert(pins.available(86400001));
  assert(pins.read("a", 86400001));
  assert(!pins.read("b", 86400001));
});
test("adaptive mode prefers consistent routes and respects previous pins", () => {
  const profile = { requests: 32, successes: 32, text50: 250, ttft50: 80, ttft95: 140, tps: 60, gap95: 20 };
  for (const penalty of [{ gap95: 3000 }, { active: 4 }, { successes: 18 }, { ttft95: 3000 }])
    assert(routeScore("adaptive", profile) < routeScore("adaptive", { ...profile, ...penalty }));
  const config = parsePools('[{"slots":["trae","trae2"],"mode":"adaptive"}]');
  let busy = "trae";
  const router = createRouter(config, (id) => ({ ...profile, active: id === busy ? 3 : 0 }));
  const a = { id: "trae", scope: () => "cn", allows: () => true },
    b = { ...a, id: "trae2" };
  router.register(a);
  router.register(b);
  const request = { session_id: "test", model: "demo" };
  assert.equal(router.choose(a, request), b);
  busy = "trae2";
  assert.equal(router.choose(a, request), b);
  assert.equal(router.choose(a, { ...request, session_id: "new" }), a);
});
test("shared turn path rechecks a target after credential I/O and avoids partial sends", async () => {
  const origin = { store: { resolve: async () => ({ id: "a" }) } },
    target = { store: { resolve: async () => ({ id: "b" }) } };
  const errors = [];
  const turn = await resolveTurn(
    Readable.from([Buffer.from('{"model":"test"}')]),
    new EventEmitter(),
    origin,
    (c) => c.id,
    (_, code) => errors.push(code),
    {
      choose: () => target,
      confirm: (o, r, t, a, b) => {
        assert.equal(a + b, "ab");
        throw Error("changed");
      },
    },
  );
  assert.equal(turn, undefined);
  assert.deepEqual(errors, [503]);
});
test("phase timings separate setup, first output, largest stall and finalization", () => {
  const m = startMeasurement("trae", "phases", 1);
  m.dispatched(20);
  m.content(60);
  m.content(90);
  m.content(250);
  m.finish("ok", 270);
  const r = measureRoute("trae", "phases");
  assert.deepEqual([r.prepare50, r.wait50, r.gap95, r.tail50], [19, 40, 160, 20]);
});

test("completed Trae streams drain a small trailer without delaying tool delivery", async () => {
  let cancelCount = 0;
  let reads = 0;
  const reader = {
    async read() {
      if (++reads === 1) return { done:false, value:Buffer.from(":trailer\n\n") };
      return { done:true };
    },
    async cancel() { cancelCount++; },
  };
  const wire = await new Response(stream([output({response:"done"}),done], {reader})).text();
  assert.equal(parse(wire)[0].choices[0].delta.content, "done");
  assert.equal(reads,2);
  assert.equal(cancelCount,0);
});

test("Trae trailer without EOF is cancelled after delivery", async () => {
  const gate = Promise.withResolvers();
  let cancelled = false;
  const reader = {
    read: () => gate.promise,
    async cancel() { cancelled = true; gate.resolve({done:true}); },
  };
  const wire = await new Response(stream([output({response:"ok"}),done], {reader})).text();
  assert.equal(parse(wire).at(-1).choices[0].finish_reason,"stop");
  assert.equal(cancelled,false);
  await new Promise(resolve=>setTimeout(resolve,180));
  assert.equal(cancelled,true);
});

test("stream failures preserve server status without relabeling client errors", async () => {
  for (const [extra, expected] of [[{ v5Stall: true }, "502: upstream failed"], [{ v5ContinuationKind: "server" }, "502: upstream failed"], [{ transportError: true }, "502: upstream failed"], [{ v5ContinuationKind: "client" }, "upstream failed"]]) {
    const frames = parse(await new Response(stream([{ event: "error", data: { message: "upstream failed", extra } }, done])).text());
    assert.equal(frames[0].error.message, expected);
    assert.equal(frames[0].choices[0].delta.content, undefined);
    assert.equal(frames.at(-1).choices[0].finish_reason, "error");
  }
});
