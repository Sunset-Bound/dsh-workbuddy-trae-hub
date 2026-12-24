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
  assert.equal(mod.name, "dsh-connect");
  await (await import("./mount.mjs")).verifyMount(mod);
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
