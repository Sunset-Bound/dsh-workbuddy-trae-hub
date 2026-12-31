import test from "node:test";
import assert from "node:assert/strict";
import { openConnection, connectionFailure, denialGuard, channelError } from "../lib/shared/connection.js";

test("nested mixed failures and partial writes never replay", async()=>{
  for (const cause of [
    new AggregateError([{code:"EAI_AGAIN"},{code:"UND_ERR_SOCKET"}]),
    {code:"ECONNRESET",socket:{bytesWritten:5,bytesRead:0}},
    {code:"UND_ERR_CONNECT_TIMEOUT",socket:{bytesWritten:1}},
    {code:"UNKNOWN_PRIVATE_VALUE"}
  ]) {
    let calls=0;
    const error=new TypeError("private",{cause});
    await assert.rejects(openConnection(async()=>{calls++;throw error}));
    assert.equal(calls,1);
    assert.doesNotMatch(connectionFailure("fixture",error).message,/private/i);
  }
});
test("denial cooldown isolates endpoint, account, model and login", t=>{
  t.mock.timers.enable({apis:["Date"],now:1000});
  const endpoint={}, c={userId:"u",token:"fixture"};
  denialGuard(endpoint,c,"m").block();
  assert.equal(denialGuard(endpoint,c,"m").remaining(),60);
  assert.equal(denialGuard({},c,"m").remaining(),0);
  assert.equal(denialGuard(endpoint,c,"other").remaining(),0);
  assert.equal(denialGuard(endpoint,{...c,token:"new"},"m").remaining(),0);
  assert.equal(denialGuard(endpoint,{...c,userId:"v"},"m").remaining(),0);
  t.mock.timers.tick(60000);
  assert.equal(denialGuard(endpoint,c,"m").remaining(),0);
});
test("channel login is distinct from loopback authorization",()=>{
  assert.deepEqual(channelError({status:401,kind:"upstream"}).slice(0,2),[400,"channel_login_required"]);
  assert.equal(channelError({status:429}),undefined);
});
