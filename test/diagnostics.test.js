import test from "node:test";
import assert from "node:assert/strict";
import { retryDelay, errorPrefix } from "../lib/shared/http.js";
import { upstreamOutcome } from "../lib/shared/stream.js";
import { resetPerformance, performanceSnapshot, startMeasurement } from "../lib/shared/performance.js";

test.beforeEach(resetPerformance);
const begin = () => startMeasurement("trae", "fixture", 0);
const read = (at) => performanceSnapshot(at)[0];

test("Retry-After accepts seconds and HTTP dates with a bounded fallback", () => {
  assert.equal(retryDelay(" 17 "), 17000);
  assert.equal(retryDelay(new Date(121000).toUTCString(), 1000), 120000);
  assert.equal(retryDelay("9999999999"), 900000);
  for (const invalid of [null, "", "0", "-3", "1.25", "junk", new Date(0).toUTCString()])
    assert.equal(retryDelay(invalid, 1000), 60000);
});

test("error prefix limits bytes, handles UTF-8 splits and cancels the source", async () => {
  let stopped = false;
  const response = new Response(new ReadableStream({
    start(c) {
      const bytes = Buffer.from("你好" + "x".repeat(10000));
      c.enqueue(bytes.subarray(0, 2));
      c.enqueue(bytes.subarray(2));
    },
    cancel() { stopped = true; },
  }));
  assert.equal(await errorPrefix(response, 7), "你好x");
  assert.equal(stopped, true);
  assert.equal(response.body.locked, false);
  assert.equal(await errorPrefix(new Response(null)), "");
});

test("business errors preserve quota, auth and device distinctions", () => {
  for (const [status, kind, expected] of [
    [429, "hard_credit", "quota"], [400, "session_dead", "auth"], [403, "client", "auth"],
    [400, "soft_rate", "limited"], [0, "network", "transport"], [503, "server", "upstream"],
  ]) assert.equal(upstreamOutcome({ status, kind }), expected);
  assert.equal(upstreamOutcome({ status: 429, deviceIssue: true }), "device");
});

test("a stale success and a shorter cooldown cannot undo an auth failure", () => {
  const stale = begin();
  begin().finish("auth", 1, 100);
  begin().finish("limited", 2, 101, 12000);
  stale.content(1);
  stale.finish("ok", 3, 102);
  assert.equal(read(102).cooldownUntil, 300100);
  assert.equal(read(102).cooldownReason, "auth");
  assert.equal(read(102).successes, 1);
  const recovery = begin();
  recovery.content(2);
  recovery.finish("ok", 4, 103);
  assert.equal(read(103).cooldownUntil, null);
  assert.equal(read(103).health, "healthy");
});

test("cooldown and failure counts expire independently and cached copies are isolated", () => {
  begin().finish("quota", 1, 100);
  begin().finish("limited", 2, 101, 400000);
  read(101).failures.limited = 999;
  assert.deepEqual(read(102).failures, { quota: 1, limited: 1 });
  assert.equal(read(400100).cooldownReason, "limited");
  assert.equal(read(400101).cooldownReason, null);
  assert.deepEqual(read(3600100).failures, { limited: 1 });
  assert.equal(read(3600101), undefined);
});

test("expired failures do not trigger a new cooldown after an idle hour", () => {
  begin().finish("transport", 1, 100);
  begin().finish("transport", 2, 101);
  begin().finish("transport", 3, 3600101);
  assert.equal(read(3600101).health, "degraded");
});
