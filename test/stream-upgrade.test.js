import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import { createSseReader, readOpening } from "../lib/providers/trae/events.js";
import { translateOutput } from "../lib/providers/trae/output.js";
import { observeSse, startStream } from "../lib/shared/stream.js";
import { errorPrefix } from "../lib/shared/http.js";

function fixture(...parts) {
  return new ReadableStream({
    start(c) {
      for (const part of parts) c.enqueue(Buffer.from(part));
      c.close();
    },
  });
}

test("WorkBuddy observes multiline SSE across every split and preserves UTF-8", () => {
  for (const nl of ["\n", "\r\n", "\r"]) {
    const bytes = Buffer.from(['data: {"choices":', 'data: [{"delta":{"content":"你好🌱"}}]}', "", "data: [DONE]", "", ""].join(nl));
    for (let i = 1; i < bytes.length; i++) {
      let visible = "";
      const observer = observeSse({ text(_, s) { visible += s; }, content() {} }, () => {});
      observer.push(bytes.subarray(0, i));
      observer.push(bytes.subarray(i));
      assert.equal(observer.complete, true);
      assert.equal(observer.outcome(), "ok");
      assert.equal(visible, "你好🌱");
    }
  }
});

test("WorkBuddy slow consumer gets original bytes and an explicit error only on missing terminal", async () => {
  for (const end of ["", "data: [DONE]\n\n", 'data: {"choices":[{"finish_reason":"stop"}]}\n\n']) {
    let wire = "";
    const target = new Writable({
      highWaterMark: 1,
      write(data, _, cb) { wire += data.toString(); setImmediate(cb); },
    });
    target.flushHeaders = target.writeHead = () => {};
    const head = 'data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n';
    startStream(target, "workbuddy1", "test", performance.now()).pipe(fixture(head, end));
    await finished(target);
    if (end) assert.equal(wire, head + end);
    else {
      assert(wire.startsWith(head));
      assert.match(wire, /stream_truncated/);
    }
  }
});

test("known error with stalled body returns its prefix and cancels the reader", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from("upstream error")); },
    cancel() { cancelled = true; },
  }));
  const timeout = new AbortController();
  try {
    const value = await Promise.race([errorPrefix(response, 4096, 10), wait(1000, "", { signal: timeout.signal })]);
    assert.equal(value, "upstream error");
    assert(cancelled);
  } finally { timeout.abort(); }
});

test("Trae ping before an error cannot commit a successful response", async () => {
  const reader = fixture("event: ping\ndata: {}\n\n", 'event: error\ndata: {"code":503}\n\n').getReader();
  assert.deepEqual(await readOpening(reader, createSseReader()), [{ event: "error", data: { code: 503 } }]);
});

test("Trae emits first text immediately, merges only adjacent same-kind deltas and retains usage", async () => {
  const part = s => "event: output\ndata: " + JSON.stringify(s) + "\n\n";
  const reader = fixture('event: token_usage\ndata: {"prompt_tokens":11,"completion_tokens":7}\n\n',
    part({ response: "首" }) + part({ response: "次" }) + part({ response: "🌱" }) +
    part({ reasoning_content: "想" }) + part({ reasoning_content: "法" }) +
    part({ response: "末" }) + 'event: done\ndata: {}\n\n').getReader();
  const parser = createSseReader();
  const initialEvents = await readOpening(reader, parser);
  const stream = translateOutput({ reader, parser, initialEvents, body: { model: "test" },
    sanitize: x => x, explain: String, settle: async u => u });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk.toString());
  assert.match(chunks[0], /首/);
  assert.doesNotMatch(chunks[0], /次/);
  const frames = chunks.join("").trim().split("\n\n").slice(0,-1).map(s => JSON.parse(s.slice(6)));
  assert.deepEqual(frames.map(f => f.choices[0].delta), [
    { content: "首" }, { content: "次🌱" }, { reasoning_content: "想法" }, { content: "末" }, {},
  ]);
  assert.equal(frames.at(-1).usage.prompt_tokens, 11);
});

test("a stalled optional billing lookup cools only its own account", async () => {
  const { settleCacheUsage } = await import("../lib/providers/trae/cache-usage.js");
  const usage = { prompt_tokens: 20, completion_tokens: 3 };
  const original = globalThis.fetch;
  const previous = process.env.DSH_CHANNEL_HUB_BILLING;
  process.env.DSH_CHANNEL_HUB_BILLING = "1";
  let calls = 0;
  globalThis.fetch = async (_, { signal }) => {
    if (++calls === 1) await wait(1500, null, { signal });
    return new Response("", { status: 503 });
  };
  try {
    for (const token of ["one", "one", "two"])
      assert.equal(await settleCacheUsage(usage, "session", token), usage);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
    if (previous === undefined) delete process.env.DSH_CHANNEL_HUB_BILLING;
    else process.env.DSH_CHANNEL_HUB_BILLING = previous;
  }
});

test("idle SSE comments cannot reset a stalled response or replay a partial answer", async () => {
  const chunks = [];
  let cancelled = false;
  const res = new Writable({write(b, _, cb){chunks.push(b);cb();}});
  res.writeHead = res.flushHeaders = () => {};
  const flow = startStream(res,"workbuddy1","idle",performance.now(),{first:500,idle:130,heartbeat:10});
  const line = 'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n';
  flow.pipe(new ReadableStream({
    start(c){ c.enqueue(Buffer.from(line.slice(0,-1)));c.enqueue(Buffer.from("\n")); },
    cancel(){cancelled=true;}
  }));
  await Promise.all([finished(res), wait(160)]);
  const text=Buffer.concat(chunks).toString();
  assert.ok(text.startsWith(line));
  assert.match(text,/: keep-alive/);
  assert.match(text,/idle_timeout/);
  assert.equal(text.split("你好").length,2);
  assert.ok(cancelled);
  assert.ok(flow.signal.aborted);
});

test("no heartbeat inside split UTF-8 or after a terminal event", async () => {
  const wire = Buffer.from('data: {"choices":[{"delta":{"content":"中文🌱"}}]}\n\ndata: [DONE]\n\n');
  const pos = wire.indexOf("🌱")+2;
  const parts = [];
  const res = new Writable({highWaterMark:1,write(chunk,_,cb){parts.push(chunk);setImmediate(cb);}});
  res.writeHead = res.flushHeaders = () => {};
  const flow = startStream(res,"workbuddy1","split",performance.now(),{first:500,idle:500,heartbeat:5});
  flow.pipe(new ReadableStream({async start(c){
    c.enqueue(wire.subarray(0,pos));
    await wait(45);
    c.enqueue(wire.subarray(pos));c.close();
  }}));
  await finished(res);
  assert.deepEqual(Buffer.concat(parts),wire);
});

test("long stream preserves order and bytes under downstream backpressure", async () => {
  const count=8192;
  const head=Array.from({length:count},(_,i)=>'data: {"choices":[{"delta":{"content":"字🌱'+i+'"}}]}\n\n');
  const expected=Buffer.from(head.join("")+"data: [DONE]\n\n");
  const received=[];
  const res=new Writable({highWaterMark:128,write(chunk,_,cb){received.push(chunk);setImmediate(cb);}});
  res.flushHeaders=res.writeHead=()=>{};
  let offset=0;
  startStream(res,"workbuddy1","long",performance.now()).pipe(new ReadableStream({pull(c){
    if(offset>=expected.length)return c.close();
    c.enqueue(expected.subarray(offset,offset+317));offset+=317;
  }}));
  await finished(res);
  assert.deepEqual(Buffer.concat(received),expected);
});

test("a completed text response can release an open socket after delayed usage", async () => {
  const text = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n';
  const usage = 'data: {"choices":[],"usage":{"completion_tokens":1}}\n\n';
  let wire="", cancelled=false;
  const target = new Writable({write(chunk,_,cb){wire+=chunk;cb();}});
  target.writeHead=target.flushHeaders=()=>{};
  startStream(target,"workbuddy1","stop",performance.now(),{first:500,idle:500,trailer:40}).pipe(
    new ReadableStream({async start(c){
      c.enqueue(Buffer.from(text));
      await wait(5);
      c.enqueue(Buffer.from(usage));
    }, cancel(){cancelled=true;}})
  );
  await Promise.all([finished(target),wait(80)]);
  assert.equal(wire,text+usage);
  assert.ok(cancelled);
});

test("tool calls and multiple choices do not use the short text grace period", () => {
  for (const choices of [[{delta:{tool_calls:[{}]},finish_reason:"stop"}],
    [{finish_reason:"stop"},{delta:{content:"still writing"}}],[{finish_reason:"tool_calls"}]]) {
    const observer=observeSse({content(){}},()=>{});
    observer.push(Buffer.from("data: "+JSON.stringify({choices})+"\n\n"));
    assert.equal(observer.plainStop,false);
  }
});
