import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bindChannel, channelCall, mapChannels } from "../lib/shared/channel-call.js";
import { atomicWrite, removeSlot } from "../lib/shared/storage.js";
import {
  traeSlotOf,
  traeSlotNumber,
  channelOf,
  readRegistry,
  writeRegistry,
  registryPath,
  nextTraeSlot,
} from "../lib/channel-registry.js";
import { hiddenMatcher, HIDE_ALL_SENTINEL } from "../lib/shared/hidden.js";
import { diffCatalog } from "../lib/shared/catalog-diff.js";
import { briefMessage } from "../lib/shared/http.js";
import { mergeTokenUsage, openAIUsage, settleCacheUsage } from "../lib/providers/trae/cache-usage.js";
const dir = mkdtempSync(join(tmpdir(), "hub-core-"));
process.env.DSH_HOME = dir;
test.after(() => rmSync(dir, { recursive: true, force: true }));
const slot = (id) => ({ id, kind: "trae", displayName: id });
test("Trae slot routing is bijective up to 999", () => {
  const paths = new Set();
  for (let n = 1; n <= 999; n++) {
    const entry = slot(n === 1 ? "trae" : "trae" + n);
    assert.equal(traeSlotNumber(entry.id), n);
    const route = traeSlotOf(entry);
    assert.equal(route.statusRoute, channelOf(entry).statusPath);
    assert.equal(route.checkinRoute, channelOf(entry).checkinPath);
    paths.add(route.stateFilename);
  }
  assert.equal(paths.size, 999);
});
test("invalid slots never fall back to account one", () => {
  for (const id of ["trae0", "trae1", "trae02", "trae1000", "trae/2", "trae-2", "trae2x"]) {
    assert.equal(channelOf(slot(id)), undefined);
    assert.throws(() => traeSlotOf(slot(id)));
  }
});
test("first run discovers both managed formats without reading credentials", () => {
  mkdirSync(join(dir, "connect-auth"));
  writeFileSync(join(dir, "connect-auth", "trae10.json"), "{}");
  writeFileSync(join(dir, ".workbuddy12-auth.json"), "{}");
  const ids = readRegistry().channels.map((c) => c.id);
  assert.ok(ids.includes("trae10") && ids.includes("workbuddy12"));
});
test("unreadable or duplicate registry fails closed and original is preserved", () => {
  for (const doc of [
    "{",
    '{"version":2,"channels":[]}',
    JSON.stringify({ version: 1, channels: [slot("trae"), slot("trae")] }),
  ]) {
    writeFileSync(registryPath(), doc);
    assert.equal(readRegistry().readOnly, true);
    assert.deepEqual(readRegistry().channels, []);
    assert.throws(() => writeRegistry([]));
    assert.equal(readFileSync(registryPath(), "utf8"), doc);
  }
  rmSync(registryPath());
});
test("registry roundtrip, gap detection, duplicate rejection", () => {
  writeRegistry([slot("trae"), slot("trae3")]);
  assert.equal(nextTraeSlot(), 2);
  assert.throws(() => writeRegistry([slot("trae"), slot("trae")]));
  assert.equal(readRegistry().channels.length, 2);
});
test("failed registry write rolls back staged removal", () => {
  const file = join(dir, "sample");
  atomicWrite(file, "first");
  atomicWrite(file, "second");
  assert.throws(() =>
    removeSlot([file], () => {
      throw Error("rejected");
    }),
  );
  assert.equal(readFileSync(file, "utf8"), "second");
  assert.deepEqual(
    removeSlot([file], () => {}),
    [file],
  );
  assert.ok(!readdirSync(dir).some((n) => n.endsWith(".pending-delete")));
});
const key = "/plugins/dsh-trae-connect/12/checkin";
test("concurrent claims merge without merging GET into POST", async () => {
  let calls = 0;
  const off = bindChannel(key, async (method) => {
    calls++;
    return method;
  });
  assert.deepEqual(await Promise.all(["POST", "GET", "POST"].map((m) => channelCall(key, m))), [
    "POST",
    "GET",
    "POST",
  ]);
  assert.equal(calls, 2);
  off();
  await assert.rejects(channelCall(key));
});
test("timeouts do not replay an outstanding claim", async () => {
  let release,
    calls = 0;
  const off = bindChannel(
    key,
    () =>
      new Promise((r) => {
        release = r;
        calls++;
      }),
  );
  await assert.rejects(channelCall(key, "POST", 10), /超时/);
  const second = channelCall(key, "POST");
  release("ok");
  assert.equal(await second, "ok");
  assert.equal(calls, 1);
  off();
});
test("dispatcher restricts routes, methods and duplicate bindings", async () => {
  assert.throws(() => bindChannel("/other", () => {}));
  const k = key.replace("checkin", "status");
  const off = bindChannel(k, () => 1);
  assert.throws(() => bindChannel(k, () => 2));
  await assert.rejects(channelCall(k, "POST"));
  off();
  const next = bindChannel(k, () => 2);
  off();
  assert.equal(await channelCall(k), 2);
  next();
});
test("fanout is bounded and preserves input order", async () => {
  let count = 0,
    peak = 0;
  const items = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(
    await mapChannels(items, async (i) => {
      peak = Math.max(peak, ++count);
      await new Promise((r) => setTimeout(r, i % 3));
      count--;
      return i;
    }),
    items,
  );
  assert.equal(peak, 4);
});
test("hidden channels preserve individual model preferences", () => {
  const list = ["a"];
  assert.equal(hiddenMatcher(list)("b"), false);
  assert.equal(hiddenMatcher([...list, HIDE_ALL_SENTINEL])("b"), true);
  assert.deepEqual(list, ["a"]);
});
test("catalog changes include effort-only differences", () => {
  const result = diffCatalog(
    [{ id: "a" }, { id: "old" }],
    [{ id: "a", levels: ["high"] }, { id: "new" }],
    (m) => m.levels,
  );
  assert.deepEqual(result.added, ["new"]);
  assert.deepEqual(result.removed, ["old"]);
  assert.equal(result.efforts.changed[0].id, "a");
});
test("usage frames retain valid readings, not stale totals", () => {
  const usage = mergeTokenUsage(
    mergeTokenUsage(undefined, { input_tokens: 8, total_tokens: 8, cache_read_input_tokens: 6 }),
    { output_tokens: 3, cache_read_input_tokens: 0 },
  );
  assert.equal(openAIUsage(usage).total_tokens, 11);
  assert.equal(openAIUsage(usage).prompt_tokens_details.cached_tokens, 6);
  assert.equal(openAIUsage({ ...usage, prompt_tokens: 2 }).prompt_tokens_details, undefined);
});
test("optional billing is off by default", async () => {
  delete process.env.DSH_CHANNEL_HUB_BILLING;
  const prev = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw Error();
  };
  try {
    await settleCacheUsage({ prompt_tokens: 4, completion_tokens: 2 }, "example", "fake");
    assert.equal(called, false);
  } finally {
    globalThis.fetch = prev;
  }
});
test("diagnostics redact common credential shapes", () => {
  for (const value of [
    "Bearer example-value",
    '{"accessToken":"example-value"}',
    "?refresh_token=example-value",
    "Cloud-IDE-JWT example-value",
  ]) {
    assert.doesNotMatch(briefMessage(value), /example-value/);
  }
});

test("both direct PiAiAdapter profiles provide a valid per-image byte budget", async () => {
  const { REQUEST_IMAGE_BUDGETS: limits } = await import("../lib/shared/http.js");
  for (const provider of ["trae", "workbuddy"]) {
    const source = readFileSync(new URL("../lib/providers/" + provider + "/index.js", import.meta.url), "utf8");
    assert.ok(source.includes("...REQUEST_IMAGE_BUDGETS,"));
  }
  const allocated = Math.floor(limits.maxRequestImageBytes / limits.requestImageBudgetCount / 4) * 3;
  assert.equal(allocated, 786432);
  assert.equal(limits.maxImageBytes, 1048576);
  assert.equal(limits.requestImagePixelBudget, 4194304);
});

test("delayed matching bill confirms a real zero or positive read and rejects unrelated sessions", async t => {
  const usage = {prompt_tokens:100,completion_tokens:8};
  let session = "s", count = 0;
  t.mock.method(globalThis,"fetch",async()=>{
    await new Promise(resolve=>setTimeout(resolve,170));
    return Response.json({data:{session_id:session,...usage,prompt_tokens_details:{cached_tokens:count}}});
  });
  const read = async()=>openAIUsage(await settleCacheUsage(usage,"s","fake",undefined,true)).prompt_tokens_details?.cached_tokens;
  assert.equal(await read(),0);
  count=62;
  assert.equal(await read(),62);
  session="other";
  assert.equal(await read(),undefined);
});
