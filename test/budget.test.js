import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { fitChat, MAX_WIRE, ContextLimit, isContextLimit } from "../lib/shared/budget.js";
import { createSseReader } from "../lib/providers/trae/events.js";
import { startStream } from "../lib/shared/stream.js";
import { performanceSnapshot } from "../lib/shared/performance.js";

delete process.env.DSH_HUB_CONTEXT_MODE;
test("strict mode refuses an oversized request without modifying its history", () => {
  const payload = sized(4096);
  const original = JSON.stringify(payload);
  process.env.DSH_HUB_CONTEXT_MODE = "strict";
  try {
    assert.throws(() => fitChat(payload, original, undefined, 2048), ContextLimit);
    assert.equal(JSON.stringify(payload), original);
  } finally {
    delete process.env.DSH_HUB_CONTEXT_MODE;
  }
});

function sized(bytes) {
  const body = {
    model: "mock", stream: true, tools: [{ type: "function", function: { name: "inspect" } }],
    messages: [
      { role: "system", content: "约束" },
      { role: "user", content: "检查图纸" },
      { role: "assistant", tool_calls: [{ id: "a", function: { name: "inspect", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: "开头结尾" },
      { role: "user", content: "继续" },
    ],
  };
  const n = bytes - Buffer.byteLength(JSON.stringify(body));
  body.messages[3].content = "开头" + "中🌊".repeat(Math.floor(n / 7)) + "x".repeat(n % 7) + "结尾";
  return body;
}
for (const n of [8530583, 8530962, MAX_WIRE, MAX_WIRE + 1]) {
  test("wire budget at " + n + " UTF-8 bytes", () => {
    const payload = sized(n);
    const original = JSON.stringify(payload);
    assert.equal(Buffer.byteLength(original), n);
    let stats;
    const result = fitChat(payload, original, (v) => stats = v);
    if (n === MAX_WIRE) {
      assert.equal(stats, undefined);
      assert.equal(result, original);
      return;
    }
    assert.equal(stats.before, n);
    assert.equal(stats.after, Buffer.byteLength(result));
    assert.ok(stats.after <= MAX_WIRE && stats.after > 8000000);
    const out = JSON.parse(result);
    const text = out.messages[3].content;
    assert.ok(text.startsWith("开头") && text.endsWith("结尾") && text.includes("省略"));
    assert.ok(text.isWellFormed());
    out.messages[3].content = JSON.parse(original).messages[3].content;
    assert.equal(JSON.stringify(out), original);
  });
}

test("old tool parts shrink before latest evidence, escaped JSON is counted", () => {
  const p = { messages: [
    { role: "tool", content: [{ type: "text", text: '"\n'.repeat(4096) }] },
    { role: "tool", content: "recent".repeat(300) },
  ] };
  const wire = fitChat(p, JSON.stringify(p), null, 4096);
  assert.ok(Buffer.byteLength(wire) <= 4096);
  assert.equal(JSON.parse(wire).messages[1].content, "recent".repeat(300));
});

test("replace only old inline media with a visible reference, preserve latest image", () => {
  const img = (n) => ({ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(n) } });
  const p = { messages: [
    { role: "user", content: [img(4096)] },
    { role: "user", content: [img(1024)] },
  ] };
  const out = JSON.parse(fitChat(p, JSON.stringify(p), null, 2048));
  assert.equal(out.messages[0].content[0].type, "text");
  assert.deepEqual(out.messages[1].content[0], img(1024));
});

test("protected text, current images and tool schemas are never cut", () => {
  for (const role of ["system", "developer", "user"]) {
    const p = { messages: [{ role, content: "a".repeat(4096) }] };
    assert.throws(() => fitChat(p, JSON.stringify(p), null, 1024), ContextLimit);
  }
  const p = { tools: [{ description: "x".repeat(3000) }], messages: [] };
  assert.throws(() => fitChat(p, JSON.stringify(p), null, 1024), ContextLimit);
  assert.ok(isContextLimit({ status: 422, message: '{"code":"bili_gate_oversize_refusal_unattributed_bytes"}' }));
  assert.equal(isContextLimit({ status: 422, message: "invalid tool" }), false);
});

test("Trae accepts lone CR and split CRLF without duplicate events", () => {
  const parser = createSseReader();
  const events = [];
  for (const b of Buffer.from('event: output\rdata: {"response":"好"}\r\revent: done\r\ndata: {}\r\n\r\n'))
    events.push(...parser.push(Buffer.of(b)));
  assert.deepEqual(events, [{event:"output", data:{response:"好"}}, {event:"done", data:{}}]);
});

test("complete WorkBuddy DONE frame drains once even when upstream never closes", async () => {
  const res = new EventEmitter();
  let data = [], cancelled = false;
  res.writeHead = res.flushHeaders = () => {};
  res.write = (b) => { data.push(b); return true; };
  res.end = () => res.emit("finish");
  const finished = once(res, "finish", { signal: AbortSignal.timeout(1500) });
  const wire = 'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
  const flow = startStream(res, "workbuddy1", "hung", performance.now());
  flow.pipe(new ReadableStream({
    start(controller) {
      for (const b of Buffer.from(wire)) controller.enqueue(Buffer.of(b));
    },
    cancel() { cancelled = true; },
  }));
  await finished;
  assert.deepEqual(Buffer.concat(data), Buffer.from(wire));
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.ok(cancelled);
  assert.equal(performanceSnapshot()[0].last, "ok");
});
