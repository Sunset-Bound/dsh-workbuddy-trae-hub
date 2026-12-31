import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { bindChannel } from "../lib/shared/channel-call.js";
import { allChannels, writeRegistry, readRegistry } from "../lib/channel-registry.js";
const dir = mkdtempSync(join(tmpdir(), "hub-panel-"));
process.env.DSH_HOME = dir;
for (const key of Object.keys(process.env)) if (/^WORKBUDDY\d+_AUTH_FILE$/.test(key)) delete process.env[key];
const cfg = join(dir, "connect-auth");
mkdirSync(cfg);
const ids = ["workbuddy1", "workbuddy2", "workbuddy4", "trae", "trae10"];
writeRegistry(ids.map((id) => ({ id, displayName: id, kind: id.startsWith("trae") ? "trae" : "workbuddy" })));
for (const id of ids) writeFileSync(join(cfg, id + ".json"), "{}");
const panel = await import("../lib/panel.js");
const routes = new Map(),
  disposers = [],
  calls = [];
let prefs = panel.resolvePrefs({});
const ctx = {
  effect: (fn) => disposers.push(fn()),
  webServer: {
    register: ({ path, handler, kind }) => {
      routes.set(kind + path, handler);
      return () => {};
    },
  },
};
const deps = {
  prefs: () => prefs,
  channels: allChannels,
  settingsApi: () => ({
    async update(ns, patch) {
      Object.assign(prefs, patch);
    },
  }),
};
panel.registerHubRoutes(ctx, deps);
for (const channel of allChannels()) {
  disposers.push(bindChannel(channel.statusPath, async () => ({ status: "signed-in", models: [] })));
  disposers.push(
    bindChannel(channel.checkinPath, async (method) => {
      calls.push([channel.id, method]);
      return method === "POST"
        ? { state: "claimed" }
        : { ok: true, data: { active: true, today_checked_in: true } };
    }),
  );
}
test.after(() => {
  disposers.reverse().forEach((f) => f());
  rmSync(dir, { recursive: true, force: true });
});
async function request(route, method = "GET", body, origin = "http://127.0.0.1:3456", headers = {}) {
  const url = "/plugins/dsh-connect/" + route;
  const handler = routes.get("exact" + url) || routes.get("prefix" + panel.HUB_CHECKIN_ROUTE);
  assert.ok(handler);
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method,
    url,
    headers: { host: "127.0.0.1:3456", origin, ...headers },
  });
  const out = { ends: 0 };
  await handler(req, {
    writeHead(code, headers) {
      out.status = code;
      out.headers = headers;
    },
    end(data) {
      out.body = JSON.parse(data);
      out.ends++;
    },
  });
  assert.equal(out.ends, 1);
  assert.equal(out.headers["Cache-Control"], "no-store");
  return out;
}
test("Trae browser login guards the route, isolates state and cancels without writing", async () => {
  const file = join(cfg, "trae10.json");
  const before = readFileSync(file);
  const body = { op: "traeBrowser", channel: "trae10" };
  const send = async (step, state) => (await request("auth", "POST", { ...body, step, state },
    undefined, { "x-hub-login": "1" })).body;
  assert.equal((await request("auth", "POST", { ...body, step: "start" })).status, 403);
  const grant = await send("start");
  assert.equal(grant.ok, true);
  try {
    assert.equal(grant.expiresInMs, 600000);
    assert.equal(new URL(grant.authUrl).hostname, "127.0.0.1");
    assert.equal((await send("cancel", "wrong")).ok, false);
    assert.equal((await send("poll", grant.state)).status, "waiting");
  } finally {
    assert.equal((await send("cancel", grant.state)).ok, true);
  }
  assert.equal((await send("poll", grant.state)).status, "failed");
  assert.deepEqual(readFileSync(file), before);
});

test("five slots, authenticated panel never calls internal HTTP", async () => {
  const original = globalThis.fetch;
  let count = 0;
  globalThis.fetch = () => {
    count++;
    throw Error("HTTP 401");
  };
  try {
    const result = await request("status");
    assert.equal(result.body.summary.signedIn, 5);
    assert.equal(count, 0);
    assert.equal(result.body.channels[0].checkin.state, "done");
  } finally {
    globalThis.fetch = original;
  }
});
test("default off, read-only GET, opt-in POST, no claims for disabled accounts", async () => {
  calls.length = 0;
  await request("status", "POST");
  assert.equal(
    calls.some((c) => c[1] === "POST"),
    false,
  );
  prefs.autoCheckin = true;
  prefs.disabledChannels = ["workbuddy2"];
  await request("status");
  assert.equal(
    calls.some((c) => c[1] === "POST"),
    false,
  );
  const result = await request("status", "POST");
  assert.equal(calls.filter((c) => c[1] === "POST").length, 4);
  assert.equal(result.body.summary.signedIn, 5);
  assert.equal(
    calls.some((c) => c[0] === "workbuddy2" && c[1] === "POST"),
    false,
  );
  assert.equal((await request("checkin/workbuddy2", "POST")).status, 409);
  prefs = panel.resolvePrefs({});
});
test("no state-changing GET or foreign origins", async () => {
  assert.equal((await request("checkin")).status, 405);
  assert.equal((await request("checkin/trae")).status, 405);
  assert.equal((await request("status", "GET", undefined, "https://example.invalid")).status, 403);
});
test("one provider failure does not erase healthy accounts", async () => {
  const channels = allChannels();
  const rows = await panel.probeAll(channels, {
    base: async (path) => {
      if (path === channels[0].statusPath) throw Error("Bearer dummy-private-value");
      return { status: "signed-in" };
    },
  });
  assert.equal(panel.summarize(rows).signedIn, 4);
  assert.doesNotMatch(JSON.stringify(rows), /dummy-private-value/);
});
test("invalid Trae input cannot replace an account", async () => {
  const res = await request("auth", "POST", { channel: "trae", secret: "{}" });
  assert.equal(res.status, 400);
  assert.equal(readFileSync(join(cfg, "trae.json"), "utf8"), "{}");
});
test("create, rename, remove slot 11 via panel", async () => {
  const post = (data) => request("auth", "POST", data);
  assert.equal((await post({ op: "create", kind: "trae", id: "trae11" })).status, 200);
  assert.equal((await post({ op: "update", channel: "trae11", displayName: "local" })).status, 200);
  assert.equal(readRegistry().channels.at(-1).displayName, "local");
  assert.equal((await post({ op: "delete", channel: "trae11" })).status, 200);
  assert.equal(readRegistry().channels.length, 5);
});
test("environment file is never edited or removed by panel", async () => {
  const file = join(dir, "external.json");
  writeFileSync(file, "unchanged");
  process.env.WORKBUDDY1_AUTH_FILE = file;
  assert.equal((await request("auth", "POST", { channel: "workbuddy1", secret: "{}" })).status, 409);
  assert.equal((await request("auth", "POST", { op: "delete", channel: "workbuddy1" })).status, 200);
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, "utf8"), "unchanged");
});
test("performance API is read-only, omits hidden slots and does not poll providers", async () => {
  const { startMeasurement } = await import("../lib/shared/performance.js");
  const number = calls.length;
  for (const id of ["trae", "trae10", "unknown"]) {
    const m = startMeasurement(id, "fixture", 0);
    m.content(125);
    m.content(1125);
    m.usage({ completion_tokens: 51 });
    m.finish("ok", 1130);
  }
  prefs.hiddenChannels = ["trae10"];
  const result = await request("performance");
  assert.equal(result.status, 200);
  assert.deepEqual(
    result.body.rows.map((r) => r.provider),
    ["trae"],
  );
  assert.equal(result.body.rows[0].tps, 50);
  assert.equal(calls.length, number);
  assert.equal((await request("performance", "POST")).status, 405);
  assert.equal((await request("performance", "GET", undefined, "https://example.invalid")).status, 403);
});

test("Trae device activity cannot mark the account as checked in", async () => {
  const channel = allChannels().find((c) => c.kind === "trae");
  const raw = { status: "signed-in", checkin: { enable: true, checkedIn: false, didCheckedIn: true } };
  const row = panel.normalizeChannel(channel, raw);
  assert.equal(panel.summarize([row]).done, 0);
  raw.checkin.checkedIn = true;
  assert.equal(panel.normalizeChannel(channel, raw).checkin.state, "done");
});

test("automatic claim displays the post-claim balance with only one write", async () => {
  const channel = allChannels().find((c) => c.kind === "trae");
  const methods = [];
  const row = await panel.probeChannel(channel, { autoCheckin: true, base: async (path, method) => {
    methods.push(method);
    if (method === "POST") return { state: "claimed" };
    return { status: "signed-in", credits: { remain: methods.length === 1 ? 20 : 30 } };
  } });
  assert.deepEqual(methods, ["GET", "POST", "GET"]);
  assert.equal(row.credits.value, 30);
});

test("unchanged or unavailable balance is not proof of a reward", async () => {
  const channel = allChannels().find((c) => c.kind === "trae");
  for (const fail of [false, true]) {
    let claimed = false;
    const row = await panel.probeChannel(channel, { autoCheckin: true, base: async (_, method) => {
      if (method === "POST") { claimed = true; return { state: "claimed" }; }
      if (claimed && fail) throw Error("offline");
      return { status: "signed-in", credits: { remain: 20 } };
    } });
    assert.equal(row.checkin.state, "pending");
    assert.equal(panel.summarize([row]).done, 0);
  }
});

test("authentication page only requests account status and keeps grants separate",async()=>{
  calls.length=0;
  const {body}=await request("auth");
  assert.deepEqual(calls,[]);
  assert.equal(body.channels.find(c=>c.id==="workbuddy2").loginPath,"/plugins/dsh-workbuddy-connect/2/login");
  assert.equal(body.channels.find(c=>c.id==="trae").loginPath,"/plugins/dsh-connect/auth");
  const copy=join(dir,".workbuddy2-auth.json");
  writeFileSync(copy,"old");
  const save=secret=>request("auth","POST",{channel:"workbuddy2",secret});
  assert.equal((await save("{}")).status,400);
  assert.equal(readFileSync(copy,"utf8"),"old");
  const response=await save(JSON.stringify({accessToken:"fixture"}));
  assert.equal(response.status,200);
  assert.equal(existsSync(copy),false);
  assert(!JSON.stringify(response.body).includes("fixture"));
});

test("fingerprint scrub preference defaults to standard, accepts the three modes, rejects anything else", async () => {
  assert.equal(panel.resolvePrefs({}).workbuddyFingerprintScrub, "standard");
  assert.equal(panel.resolvePrefs({ workbuddyFingerprintScrub: "strict" }).workbuddyFingerprintScrub, "strict");
  assert.equal(panel.resolvePrefs({ workbuddyFingerprintScrub: "bogus" }).workbuddyFingerprintScrub, "standard");
  prefs = panel.resolvePrefs({});
  const strict = await request("settings", "POST", { workbuddyFingerprintScrub: "strict" });
  assert.equal(strict.status, 200);
  assert.equal(strict.body.workbuddyFingerprintScrub, "strict");
  const off = await request("settings", "POST", { workbuddyFingerprintScrub: "off" });
  assert.equal(off.status, 200);
  assert.equal(off.body.workbuddyFingerprintScrub, "off");
  const rejected = await request("settings", "POST", { workbuddyFingerprintScrub: "bogus" });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, "no-whitelisted-field");
  assert.equal(prefs.workbuddyFingerprintScrub, "off");
  prefs = panel.resolvePrefs({});
});

test("model batches validate before writing and preserve concurrent channel edits", async () => {
  const original = prefs;
  prefs = panel.resolvePrefs({});
  try {
    const [a,b] = allChannels().map(c => c.provider);
    const post = body => request("models", "POST", body);
    const item = { id: "demo", disabled: true };
    for (const changes of [[], [item,item], [item,null], [{ ...item, disabled: 1 }], [{ ...item, id: "\0" }]]) {
      assert.equal((await post({ channel: a, changes })).status, 400);
    }
    assert.deepEqual(prefs.disabledModels, []);
    const results = await Promise.all([
      post({ channel: a, changes: [item, { ...item, id: "other" }] }),
      post({ channel: b, model: "demo", disabled: true }),
    ]);
    assert.deepEqual(results.map(r => r.status), [200,200]);
    assert.equal(results[0].body.changed, 2);
    assert.deepEqual(prefs.disabledModels, [a+"/demo",a+"/other",b+"/demo"].sort());
    await post({ channel: a, changes: [{ ...item, disabled: false }] });
    assert.deepEqual(prefs.disabledModels, [a+"/other",b+"/demo"].sort());
    assert.equal((await post({ channel: a, all: true, disabled: false })).status, 200);
    assert.deepEqual(prefs.disabledModels, [b+"/demo"]);
  } finally { prefs = original; }
});
