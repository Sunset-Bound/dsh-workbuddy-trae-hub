import test from "node:test";
import assert from "node:assert/strict";
import { bindPreferences, hubPreferences, preferencePatch, HUB_SETTINGS_NS } from "../lib/preferences.js";
import { mountProviders } from "../lib/provider-runtime.js";
import { normalizeChannel } from "../lib/channel-status.js";
import { createHubApi } from "../ui/hub-api.js";

function fixture(config) {
  const state = { showDockButton: false };
  const settings = {
    describe: () => [{ ns: HUB_SETTINGS_NS, value: state }],
    update: async (ns, patch) => {
      assert.equal(ns, HUB_SETTINGS_NS);
      Object.assign(state, patch);
    },
  };
  let stop;
  const binding = bindPreferences({
    inject: (_, mount) => mount({ settings }),
    effect: fn => { stop = fn(); },
  }, config);
  return { ...binding, stop };
}

test("settings fallback ignores runtime callbacks and hot reload retires old writers", async () => {
  const first = fixture({ refreshChannel() {} });
  const oldWrite = hubPreferences.write;
  assert.equal(first.prefs().showDockButton, false);
  assert.equal((await oldWrite({ showDockButton: true })).showDockButton, true);
  let current = false;
  const next = fixture({ showDockButton: { [Symbol.for("cosmokit.volatile.write")]: true, get: () => current } });
  first.stop();
  assert.equal(first.settingsApi(), undefined);
  await assert.rejects(oldWrite({}), /settings-unavailable/);
  assert.equal(hubPreferences.read().showDockButton, false);
  current = true;
  assert.equal(hubPreferences.read().showDockButton, true);
  assert.equal(typeof hubPreferences.write, "function");
  next.stop();
  assert.equal(hubPreferences.write, undefined);
});

test("generic preferences cannot overwrite channel or model selection", () => {
  assert.deepEqual(preferencePatch({ disabledModels: [], disabledChannels: [], showDockButton: 1,
    hiddenChannels: ["a", 0], autoCheckin: false }), { hiddenChannels: ["a"], autoCheckin: false });
});

test("shared registration and independent slots route refresh without cross-slot fallback", async () => {
  const calls = [];
  const provider = {
    apply(_, { id = "shared" }) {
      calls.push(id);
      if (id === "bad") throw Error("fixture");
      return { forceRefresh: async channel => ({ channel, id }) };
    },
  };
  const refresh = mountProviders({}, ["a","b","bad","good"].map((id,i) => ({ id, kind: i < 2 ? "one" : "two" })),
    [{ kind: "one", provider }, { kind: "two", provider, slot: entry => entry }], {});
  assert.deepEqual(calls, ["shared","bad","good"]);
  assert.equal((await refresh("b")).id, "shared");
  assert.equal((await refresh("bad")).ok, false);
  assert.equal((await refresh("good")).id, "good");
  assert.equal((await refresh("missing")).ok, false);
});

test("status adapters interpret the same payload using product-specific credit units", () => {
  const raw = { status: "signed-in", credits: { total: 20, remain: 5 }, checkin: { checkedIn: true } };
  const wb = normalizeChannel({ kind: "workbuddy" }, raw);
  const trae = normalizeChannel({ kind: "trae" }, raw);
  assert.equal(wb.credits.value, 20);
  assert.equal(trae.credits.value, 5);
  assert.equal(trae.checkin.state, "done");
  assert.equal(wb.checkin.state, "unknown");
});

test("panel transport preserves read-only polling, cancellation and batch payloads", () => {
  const api = createHubApi((url, options) => ({ url, ...options }));
  const signal = new AbortController().signal;
  assert.equal(api.status(false).method, "GET");
  assert.equal(api.status(true, signal).signal, signal);
  assert.equal(api.status(true).method, "POST");
  assert.equal(api.checkin("a/b").url, "/plugins/dsh-connect/checkin/a%2Fb");
  const changes = [{ id: "m", disabled: true }];
  const req = api.models("a", changes);
  assert.equal(req.credentials, "same-origin");
  assert.deepEqual(JSON.parse(req.body), { channel: "a", changes });
});
