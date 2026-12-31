import test from "node:test";
import assert from "node:assert/strict";
import { safeMessage, briefMessage } from "../lib/shared/http.js";

test("redacts whole credential headers, quoted fields and signed URLs", () => {
  for (const input of [
    JSON.stringify({ message: JSON.stringify({ accessToken: "sample", code: 4011 }) }),
    "Cookie: first=sample; second=sample",
    "Set-Cookie: first=sample; HttpOnly",
    "Proxy-Authorization: Basic sample",
    "X-IDE-Token: sample",
    '{"password":"sample with spaces"}',
    '{"clientSecret":"a\\"sample"}',
    '{"cookie":"first=sample; second=sample"}',
    '{"api_key":"part sample',
    "url?X-Amz-Signature=sample&session_id=sample",
    "Authorization: Bearer sample\r\nX-Api-Key: sample",
  ]) {
    const output = briefMessage(new Error(input));
    assert.doesNotMatch(output, /sample/);
    assert.match(output, /redacted/);
  }
});
test("preserves error codes and unrelated fields, truncates after redaction", () => {
  const info = 'HTTP 403 {"code":4011,"message":"access_rejected [U002]","max_tokens":8}';
  assert.equal(safeMessage(info), info);
  assert.equal(safeMessage("Cookie: sample\n" + info), "Cookie: [redacted]\n" + info);
  assert.equal(safeMessage("Bearer sample", 9), "Bearer [r");
});

test("nested gateway errors retain upstream code without leaking the credential", () => {
  const wrapped = JSON.stringify({ message: JSON.stringify({ token: "sample", code: 4011 }) });
  const inner = JSON.parse(JSON.parse(safeMessage(wrapped)).message);
  assert.deepEqual(inner, { token: "[redacted]", code: 4011 });
});

test("literal credentials, encoded echoes, nested assignments and vendor keys",()=>{
  const secret="private+fixture/123=";
  const input=[secret,encodeURIComponent(secret),"sk-1234567890private","ak-1234567890private",
    "pk-1234567890private","Bearer\n1234567890private",JSON.stringify({auth_token:"private",code:4011})].join(" ");
  const result=safeMessage(input,500,{accessToken:secret});
  assert.doesNotMatch(result,/private/);
  assert.match(result,/4011/);
  assert.equal(safeMessage(secret,5,{token:secret}),"[reda");
});

test("split SSE error masks literal echoes and drops debug fields without altering tool content",async()=>{
  const {protectErrors}=await import("../lib/shared/http.js");
  const good='data: {"choices":[{"delta":{"content":"你好 token=example"}}]}\r\n\r\n';
  const bad='data: {"error":{"message":"private-fixture","code":4011,"debug":"private"}}\n\n';
  const stream=new ReadableStream({start(c){
    for(const byte of Buffer.from(good+bad)) c.enqueue(Uint8Array.of(byte));
    c.close();
  }});
  const output=await new Response(protectErrors(stream,{token:"private-fixture"})).text();
  assert.ok(output.startsWith(good));
  assert.doesNotMatch(output,/private/);
  assert.match(output,/4011/);
});
