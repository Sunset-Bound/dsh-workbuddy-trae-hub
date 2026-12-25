// Run under DSH Electron in Node mode or with HUB_HOST_FIXTURE like stream-smoke.
import "./host-smoke.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const dirs = [...process.argv.slice(2), "."];
const total = 8192;
const token = "字😀";
const record = 'event: output\ndata: {"response":"' + token + '"}\n\n';
const done = Buffer.from("event: done\ndata: {}\n\n");
const credential = { userId: "fixture", token: "fixture", gateway: "https://example.invalid" };
process.env.DSH_TRAE_AGENT_TASK = "0";
for (const size of [1, 16, 128]) {
  const packet = Buffer.from(record.repeat(size));
  globalThis.fetch = async url => {
    assert.equal(new URL(url).hostname, "example.invalid");
    let left = total / size;
    return new Response(new ReadableStream({
      pull(c) {
        if (left-- > 0) c.enqueue(packet);
        else { c.enqueue(done); c.close(); }
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  const results = [];
  for (const dir of dirs) {
    const { createTraeClient } = await import(pathToFileURL(resolve(dir, "lib/providers/trae/index.js")));
    const client = createTraeClient({});
    async function run() {
      const start = performance.now();
      const result = await client.chatStream(credential, { model: "fixture", messages: [] },
        AbortSignal.timeout(10000), () => {});
      assert(result.ok, result.message);
      const wire = await new Response(result.response).text();
      const frames = wire.split("\n\n").filter(Boolean);
      assert.equal(frames.pop(), "data: [DONE]");
      const text = frames.map(line => JSON.parse(line.slice(6)).choices[0].delta.content ?? "").join("");
      const ms = performance.now() - start;
      assert.equal(text, token.repeat(total));
      return { ms, frames: frames.length, bytes: Buffer.byteLength(wire) };
    }
    results.push({ dir, run, samples: [] });
  }
  for (let i = 0; i < 13; i++) {
    for (const entry of results) {
      const sample = await entry.run();
      if (i >= 2) entry.samples.push(sample);
    }
    results.push(results.shift());
  }
  for (const { dir, samples } of results) {
    const { ms, frames, bytes } = samples.sort((a,b) => a.ms - b.ms)[5];
    console.log(JSON.stringify({ dir, size, medianMs: +ms.toFixed(2), frames, bytes }));
  }
}
