import test from "node:test";
import assert from "node:assert/strict";
import { jsonHeaders, responseKind, rejectHtml } from "../lib/providers/trae/transport.js";

test("Trae JSON requests negotiate the expected response format independently", () => {
  const stream = jsonHeaders(true);
  assert.equal(stream.Accept, "text/event-stream");
  assert.equal(stream["Content-Type"], "application/json");
  stream.Accept = "modified";
  assert.equal(jsonHeaders().Accept, "application/json");
});

test("Trae recognizes JSON errors without rejecting unlabeled or plain SSE", () => {
  const classify = type => responseKind(new Response(null, { headers: { "Content-Type": type } }));
  for (const type of ["Application/Json; charset=UTF-8", "application/problem+json"]) assert.equal(classify(type), "json");
  for (const type of ["", "text/plain", "text/event-stream; charset=utf-8"]) assert.equal(classify(type), "stream");
  assert.equal(responseKind(new Response(null)), "stream");
});

test("Trae stops reading HTML immediately without exposing its content", () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from("private-detail")); },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "TEXT/HTML; charset=UTF-8" } });
  assert.equal(responseKind(response), "html");
  const result = rejectHtml(response);
  assert.equal(cancelled, true);
  assert.equal(result.status, 502);
  assert.doesNotMatch(result.message, /private-detail/);
});
