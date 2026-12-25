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
