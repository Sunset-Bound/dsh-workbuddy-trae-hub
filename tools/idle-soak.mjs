import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {chatTransport} from '../lib/shared/chat-pool.js';
const counts=new Map(), connections=new Set();
const server=createServer(async(req,res)=>{
 let id=''; for await(const b of req)id+=b;
 counts.set(id,1+(counts.get(id)||0));
 connections.add(req.socket);
 if(+id%15===7){req.socket.destroy();return;}
 if(+id%15===11)res.setHeader('Connection','close');
 res.setHeader('Content-Type','text/event-stream');
 res.removeHeader('Keep-Alive');
 res.end('data: '+id+'\n\ndata: [DONE]\n\n');
});
server.keepAliveTimeout=100000;
server.listen(0,'127.0.0.1');
await once(server,'listening');
const t=performance.now();
let ok=0,reset=0;
const {dispatcher}=chatTransport('https://copilot.tencent.com',{});
assert(dispatcher);
try {
 for(let i=0;i<120;i++){
  if(i)await sleep(5800);
  if(i%15===4)server.closeIdleConnections();
  try{
   const response=await fetch('http://127.0.0.1:'+server.address().port,{method:'POST',body:String(i),dispatcher,signal:AbortSignal.timeout(4000)});
   assert.equal(await response.text(),'data: '+i+'\n\ndata: [DONE]\n\n');
   assert.notEqual(i%15,7);
   ok++;
  }catch(e){if(i%15!==7||e.name!=='TypeError')throw e;reset++}
  assert.equal(counts.get(String(i)),1);
  if((i+1)%15===0)console.log(JSON.stringify({turns:i+1,ok,reset,connections:connections.size,posts:[...counts.values()].reduce((a,b)=>a+b,0),elapsed:Math.round((performance.now()-t)/1000)}));
 }
}finally{server.closeAllConnections();server.close();await dispatcher.close()}
