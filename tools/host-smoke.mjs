// Run with Electron in Node mode from a local DSH installation. No network or real accounts.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
const fixture = process.env.HUB_HOST_FIXTURE;
assert.ok(fixture || process.resourcesPath, "Run under DSH or set HUB_HOST_FIXTURE");
const root =
  !fixture && existsSync(join(process.resourcesPath, "app", "dsh", "package.json")) ? "app" : "app.asar";
const host = pathToFileURL(
  fixture ? join(fixture, "package.json") : join(process.resourcesPath, root, "dsh", "package.json"),
).href;
registerHooks({
  resolve(name, context, next) {
    if (
      name.startsWith("@") &&
      (!fixture || !context.parentURL?.includes("/node_modules/")) &&
      !context.parentURL?.includes("app.asar")
    )
      return next(name, { ...context, parentURL: host });
    return next(name, context);
  },
});
const home = mkdtempSync(join(tmpdir(), "hub-isolated-"));
process.env.DSH_HOME = home;
delete process.env.DSH_HUB_POOLS;
delete process.env.DSH_HUB_CONTEXT_MODE;
for (const key of Object.keys(process.env)) if (/^(WORKBUDDY|TRAE)/i.test(key)) delete process.env[key];
process.env.APPDATA = home;
process.env.XDG_CONFIG_HOME = home;
try {
  const mod = await import("../lib/index.js");
  const { apply: applyTrae } = await import("../lib/providers/trae/index.js");
  const credentialFile = join(home, "sync-test.json");
  writeFileSync(credentialFile, JSON.stringify({ token: "fixture", product: "cn", userId: "fixture" }));
  const oldFetch = globalThis.fetch, oldTimer = globalThis.setInterval, now = Date.now;
  const clean = [];
  let tick, calls = 0, updates = 0;
  try {
    globalThis.setInterval = (fn, ms, ...args) => {
      if (ms === 31000) tick = fn;
      return oldTimer(fn, ms, ...args);
    };
    globalThis.fetch = async (url, opts) => {
      assert.match(String(url), /batch_get_detail_param/);
      const id = "fixture-" + ++calls;
      return Response.json({ function_configs: JSON.parse(opts.body).functions.map(fn => ({
        function: fn, config_info_list: [{
          config_name: id, config_source: 1, config_switch: true, is_invisible_to_user: false,
          usage: "chat_completion", display_config: { display_name: id, is_custom_model: false, model_capability: "chat_model" },
          display_contact_config: { consumption_rate: { data: { rate: 1 } } },
        }],
      })) });
    };
    const channel = applyTrae({
      effect(run) { clean.push(run()); }, inject() {}, get() {}, emit() { updates++; },
      logger: { info() {}, warn: console.warn, error: console.error },
      llm: { registerAdapter() { return () => {}; } },
    }, { credentialFile, pollIntervalMs: 31000 });
    for (let i = 0; i < 100 && !calls; i++) await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(calls, 1);
    await tick();
    assert.equal(calls, 1);
    const before = updates;
    Date.now = () => now() + 901000;
    await tick();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls, 2);
    assert.ok(updates > before);
    const result = await channel.forceRefresh();
    assert.deepEqual(result.added, ["fixture-3"]);
    assert.ok(result.removed.includes("fixture-2"));
    console.log("PASS: Trae startup, timed catalog discovery and manual refresh");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.setInterval = oldTimer;
    Date.now = now;
    for (const dispose of clean.reverse()) dispose?.();
  }

  assert.equal(mod.name, "dsh-connect");
  const { verifyMount } = await import("./mount.mjs");
  if (process.env.HUB_VERIFY_RUNTIME === "1") {
    const { Context } = await import("@deepseek-ai/cordis");
    const { LlmRuntime } = await import("@deepseek-ai/dsh-llm");
    const { WebServer } = await import("@deepseek-ai/dsh-host-webserver");
    const ctx = new Context();
    const runtime = { llm: new LlmRuntime(ctx), webServer: new WebServer(ctx, {}) };
    // Reuse both registries so a leaked provider or route breaks the second mount.
    await verifyMount(mod, runtime);
    await verifyMount(mod, runtime);
    console.log("PASS: DSH LlmRuntime and WebServer remount");
  } else {
    await verifyMount(mod);
  }
  const { workBuddyCheckin, WorkBuddyCredentialStore, WORKBUDDY_VARIANTS } =
    await import("../lib/providers/workbuddy/index.js");
  let uid = "fixture-account";
  const daily = {
    store: { current: async () => ({ uid, domain: "workbuddy.cn" }) },
    client: {
      claimDailyCheckin: async () => ({ state: "already-claimed" }),
      fetchCheckinStatus: async () => ({ ok: true, data: { active: false, today_checked_in: false } }),
    },
  };
  await workBuddyCheckin(daily, "POST");
  assert.equal((await workBuddyCheckin(daily, "GET")).data.today_checked_in, true);
  const { workBuddyClaimResult } = await import("../lib/providers/workbuddy/variants-CnrmSn0Q.js");
  for (const [doc, state] of [
    [{ code: 10001, msg: "今天已签到，请明天再来" }, "already-claimed"],
    [{ code: 10001, msg: "签到活动未开启" }, "unsupported"],
    [{ code: 10001, msg: "系统繁忙" }, "failed"],
    [{}, "failed"],
    [{ code: 0 }, "claimed"],
  ])
    assert.equal(workBuddyClaimResult({ ok: true, status: 200 }, doc).state, state);
  daily.client.claimDailyCheckin = async () => ({ state: "failed" });
  assert.equal((await workBuddyCheckin(daily, "POST")).state, "failed");
  const { createTraeAccountClient } = await import("../lib/providers/trae/index.js");
  const account = createTraeAccountClient({});
  const previousFetch = globalThis.fetch;
  try {
    for (const [result, expected] of [
      [{ code: 9095 }, "failed"],
      [{}, "failed"],
      [{ code: 0 }, "claimed"],
    ]) {
      let posts = 0;
      globalThis.fetch = async (url) => {
        if (url.endsWith("/claim")) {
          posts++;
          return Response.json(result);
        }
        return Response.json({ code: 0, enable: true, checked_in: false, did_checked_in: true });
      };
      const value = await account.claimDailyCheckin({
        deviceId: "fixture",
        accountBase: "https://example.invalid",
      });
      assert.equal(value.state, expected);
      assert.equal(posts, 1);
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
  uid = "different";
  assert.equal((await workBuddyCheckin(daily, "GET")).data.today_checked_in, false);
  let reads = 0,
    claims = 0;
  const deps = {
    store: { current: async () => ({}) },
    client: { fetchCheckinStatus: async () => ++reads, claimDailyCheckin: async () => ++claims },
  };
  await workBuddyCheckin(deps, "GET");
  assert.equal(reads, 1);
  assert.equal(claims, 0);
  await workBuddyCheckin(deps, "POST");
  assert.equal(claims, 1);
  deps.store.current = async () => ({ enterpriseId: "fixture" });
  assert.equal((await workBuddyCheckin(deps, "GET")).data.unsupported, true);
  assert.equal((await workBuddyCheckin(deps, "POST")).state, "unsupported");
  assert.equal(claims, 1);
  deps.store.current = async () => undefined;
  assert.equal((await workBuddyCheckin(deps, "POST")).state, "signed-out");
  const file = join(home, "fixture.json");
  const store = new WorkBuddyCredentialStore({
    variant: WORKBUDDY_VARIANTS[0],
    desktopPath: file,
    ownPath: join(home, "own.json"),
  });
  assert.equal((await store.status()).state, "signed-out");
  writeFileSync(file, JSON.stringify({ auth: { accessToken: "local-test-only", domain: "www.workbuddy.cn" } }));
  assert.equal((await store.status()).state, "signed-in");
  console.log("PASS: host API, managed account, read-only, claim, enterprise and signed-out branches");
} finally {
  rmSync(home, { recursive: true, force: true });
}
