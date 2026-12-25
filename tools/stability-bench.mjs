// Offline; no user credentials, disk profiles or remote services.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createTaskTranslator, prepareTaskHistory } from "../lib/providers/trae/agent-task.js";

async function workbuddy(dir) {
  const { startStream } = await import(pathToFileURL(resolve(dir, "lib/shared/stream.js")));
  const sockets = new Set();
  const wire = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n';
  const url = server => "http://127.0.0.1:" + server.address().port;
  const upstream = createServer((req,res) => {
    sockets.add(req.socket);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(wire);
    setTimeout(() => res.end(), 30);
  });
  const proxy = createServer(async (_,res) => {
    const flow = startStream(res,"workbuddy1","local",performance.now());
    const response = await fetch(url(upstream), {signal:flow.signal});
    flow.pipe(response.body);
  });
  try {
    for (const server of [upstream,proxy]) {
      server.listen(0,"127.0.0.1");
      await once(server,"listening");
    }
    for (let i=0; i<20; i++) {
      const response = await fetch(url(proxy), {signal:AbortSignal.timeout(3000)});
      assert.equal(await response.text(), wire);
      await sleep(65);
    }
    console.log(JSON.stringify({ dir, turns:20, upstreamConnections:sockets.size }));
  } finally {
    for (const server of [proxy,upstream]) {
      server.closeAllConnections();
      server.close();
    }
  }
}

function trae() {
  const messages = [{role:"user",content:"Run the next check."}];
  const frame = (event, data) => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
  let trims=0, rejected=0;
  for(let i=0; i<1000; i++) {
    const parser = createTaskTranslator({tools:[{name:"check",parameters:{required:["key"]}}],explain:String});
    const id = "call_" + i;
    const abort = i%10 === 9;
    const expected = {key:"序号🌿" + i};
    const arg = JSON.stringify(expected);
    const wire = Buffer.from(
      frame("tool_call",{index:0,toolcall_id:id,tool_name:"check",arguments:arg.slice(0,6)}) +
      (abort ? "" : frame("tool_call",{index:0,arguments:arg.slice(6)}) + frame("turn_completion",{}))
    );
    const events = [];
    const stride = i%43+1;
    for(let p=0; p<wire.length; p+=stride) events.push(...parser.push(wire.subarray(p,p+stride)));
    events.push(...parser.end());
    const calls = events.flatMap(e => e.data?.tool_calls ?? []);
    if (abort) {
      assert.equal(calls.length,0);
      assert.equal(events.at(-1).data.finish_reason,"error");
      rejected++;
      continue;
    }
    assert.equal(calls.length,1);
    assert.equal(calls[0].id,id);
    assert.deepEqual(JSON.parse(calls[0].function.arguments),expected);
    messages.push({role:"assistant",tool_calls:calls},{role:"tool",tool_call_id:id,content:"value "+i+" "+ "x".repeat(2048)});
    if(i%25===0 || i===998) {
      const history = prepareTaskHistory(messages,undefined,()=>trims++).messages;
      assert.equal(history.length,messages.length);
      assert.equal(history.at(-1).content,messages.at(-1).content);
      for(let j=1;j<history.length;j+=2)
        assert.equal(history[j].tool_calls[0].id,history[j+1].tool_call_id);
    }
  }
  console.log(JSON.stringify({trae:1000,rejected,history:messages.length,trims}));
}
trae();
for(const dir of [...process.argv.slice(2),"."]) await workbuddy(dir);
