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
