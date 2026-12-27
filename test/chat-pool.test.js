import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { chatTransport } from "../lib/shared/chat-pool.js";
import { mergeTaskArguments } from "../lib/providers/trae/agent-task.js";

test("chat pool is restricted to official origins and respects proxy and opt-out", () => {
  const url = "https://copilot.tencent.com/v2/chat/completions";
  for (const env of [{DSH_HUB_CHAT_POOL:"0"},{HTTP_PROXY:"x"},{all_proxy:"x"},{https_proxy:"x"},{NODE_USE_ENV_PROXY:"1"}])
    assert.deepEqual(chatTransport(url, env), {});
  assert.deepEqual(chatTransport("https://copilot.tencent.com.example.org",{}), {});
  assert.deepEqual(chatTransport("http://copilot.tencent.com",{}), {});
  assert.deepEqual(chatTransport("bad url",{}), {});
});

test("bundled dispatcher works with native fetch and preserves POST body across reuse", async () => {
  const sockets = new Set();
  const server = createServer(async (req,res) => {
    sockets.add(req.socket);
    let text = "";
    for await (const chunk of req) text += chunk;
    res.end(text);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const {dispatcher} = chatTransport("https://copilot.tencent.com",{});
    assert(dispatcher);
    for (const body of ["first","second"]) {
      const r = await fetch("http://127.0.0.1:"+server.address().port,{method:"POST",body,dispatcher});
      assert.equal(await r.text(),body);
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.equal(sockets.size,1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Trae handles cumulative JSON, split MCP fields and rejects malformed or conflicting arguments", () => {
  assert.deepEqual(mergeTaskArguments(['{"n":','{"n":1','{"n":12}'],true),{n:12});
  assert.deepEqual(mergeTaskArguments(['{"args":{"a":1}}','{"args":{"b":2}}'],true),{args:{a:1,b:2}});
  assert.equal(mergeTaskArguments(['{"n":1}', '{"n":"a"}'],true),undefined);
  assert.equal(mergeTaskArguments(['{"n":','{"n":1'],true),undefined);
});

test("Trae task dispatcher avoids stale sockets without changing the WorkBuddy pool", async () => {
  const sockets = new Set();
  const server = createServer((req,res) => { sockets.add(req.socket); res.end("ok"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "https://api5-normal.mchost.guru";
    const opts = chatTransport(url, {});
    assert(opts.dispatcher);
    assert.notEqual(opts.dispatcher, chatTransport("https://copilot.tencent.com", {}).dispatcher);
    assert.deepEqual(chatTransport(url, {HTTPS_PROXY:"x"}), {});
    for (let i=0;i<2;i++) {
      const r = await fetch("http://127.0.0.1:"+server.address().port, {...opts,method:"POST"});
      assert.equal(await r.text(),"ok"); await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.equal(sockets.size,1);
    await new Promise(resolve => setTimeout(resolve, 2600));
    const last = await fetch("http://127.0.0.1:"+server.address().port, {...opts,method:"POST"});
    await last.text();
    assert.equal(sockets.size,2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
