import test from "node:test";
import assert from "node:assert/strict";
import { activeFunction, available, contextPlan, contextWindowFor, reasoningFieldsFor, resolveEffort } from "../lib/providers/trae/capabilities.js";
import { createRouter } from "../lib/shared/routing.js";
import { catalogIssue, diffCatalog } from "../lib/shared/catalog-diff.js";
import { startMeasurement, resetProvider, measureRoute } from "../lib/shared/performance.js";
import { observeSse } from "../lib/shared/stream.js";

const m = {
  id: "example", groups: ["a"], maxTokens: 128000,
  reasoningByGroup: { a: { support_thinking: true, options: ["light", "high", "extra_high"] } },
  contextWindowByGroup: { a: { dev: 350000, max: 1064000 } },
  promptByGroup: { a: 936000 }, maxModeByGroup: { a: true },
};

test("missing chat_v3 falls back for both menu and outgoing calls and restores when available", () => {
  const p={functions:["solo_agent","chat_v3"],defaultFunction:"solo_agent"};
  const models=[{groups:["solo_agent"]}];
  assert.equal(activeFunction(p,"chat_v3",models),"solo_agent");
  models.push({groups:["chat_v3"]});
  assert.equal(activeFunction(p,"chat_v3",models),"chat_v3");
  assert.equal(activeFunction(p,"chat_v3",[{}]),"chat_v3");
});
test("DSH levels and the wire effort round trip without phantom levels", () => {
  const map = reasoningFieldsFor(m, "a").thinkingLevelMap;
  for (const level of ["off", "minimal", "medium", "max"]) assert.equal(map[level], null);
  for (const [level, wire] of [["low","light"],["high","high"],["xhigh","extra_high"]]) {
    assert.equal(map[level], wire);
    assert.equal(resolveEffort(m, "a", wire), wire);
    assert.equal(resolveEffort(m, "a", level), wire);
  }
  assert.equal(resolveEffort(m,"a"), "light");
  const defaults = { reasoningByGroup: { a: { ...m.reasoningByGroup.a, default_level: "high" } } };
  assert.equal(resolveEffort(defaults, "a"), "high");
  assert.equal(resolveEffort(defaults, "a", "low"), "light");
  assert.equal(reasoningFieldsFor(m,"b").reasoning, false);
  assert.equal(available(m, "b"), false);
  assert.equal(available({}, "b"), true);
});

test("large input can activate Max with a small output budget", () => {
  const request = { messages: [{content:"长".repeat(380000)}], max_tokens: 512 };
  assert.deepEqual(contextPlan(m,"a",request,"auto"), {maxMode:true,promptMaxTokens:936000});
  assert.equal(contextPlan(m,"a",request,"normal").maxMode,false);
  assert.equal(contextPlan(m,"a",{max_tokens:128000},"auto").maxMode,false);
  assert.equal(contextPlan(m,"a",{},"max").maxMode,true);
  assert.equal(contextPlan(m,"b",request,"max").maxMode,false);
  assert.equal(contextWindowFor(m,"a","normal"),350000);
  assert.equal(contextWindowFor(m,"a","auto"),1064000);
  assert.equal(contextPlan({...m,maxModeByGroup:{a:false}},"a",request,"max").maxMode,false);
});

test("pins check both identities after credential resolution", () => {
  let time = 0;
  const router = createRouter([{slots:["trae","trae2"],mode:"economy",costs:{trae:2,trae2:1}}],()=>null,()=>time);
  const a={id:"trae",scope:()=>"cn",allows:()=>true}, b={...a,id:"trae2"};
  router.register(a);router.register(b);
  const req={model:"m",session_id:"s"};
  assert.equal(router.choose(a,req),b);
  router.confirm(a,req,b,"first","second");
  assert.throws(()=>router.confirm(a,req,b,"changed","second"));
  assert.throws(()=>router.confirm(a,req,b,"first","changed"));
  router.confirm(a,req,b,"first","second");
  time=86400001;
  assert.equal(router.choose(a,req),b);
  router.confirm(a,req,b,"new","new");
});
test("refresh errors are categorized without forwarding server messages",()=>{
  assert.equal(catalogIssue("workbuddy upstream client (http 401)"),"auth");
  assert.equal(catalogIssue("fetch failed"),"network");
  assert.equal(catalogIssue("catalog lists no cli agent models"),"format");
  assert.equal(catalogIssue("soft_rate"),"limited");
});
test("catalog diff reports removals, context and rates together",()=>{
  const d=diffCatalog([m,{id:"gone"}],[{...m,rate:1,maxTokens:10}],()=>[]);
  assert.deepEqual(d.removed,["gone"]);
  assert.deepEqual(d.contextChanged,[m.id]);
  assert.deepEqual(d.ratesChanged,[m.id]);
});
test("stream telemetry separates reasoning from first visible text",()=>{
  const m=startMeasurement("trae","demo",0);
  const observer=observeSse({content:()=>m.content(5),text:()=>m.text(50)},()=>{});
  for(const delta of [{reasoning_content:"a"},{content:"b"}])
    observer.push(Buffer.from("data: "+JSON.stringify({choices:[{delta}]})+"\n\n"));
  m.finish("ok");
  assert.equal(measureRoute("trae","demo").ttft50,5);
  assert.equal(measureRoute("trae","demo").text50,50);
  resetProvider("trae");
  assert.equal(measureRoute("trae","demo"),undefined);
});
test("authentication failures cool immediately, Trae transport failures never bench accounts",()=>{
  startMeasurement("trae","auth").finish("auth");
  for(let i=0;i<5;i++) startMeasurement("trae","net").finish("transport");
  assert.equal(measureRoute("trae","auth").health,"cooldown");
  assert.equal(measureRoute("trae","net").health,"degraded");
});

test("all DSH peers accept the tested host and previous release candidates", async () => {
  const { default: manifest } = await import("../package.json", { with: { type: "json" } });
  const host = manifest.devDependencies["@deepseek-ai/dsh-home-paths"];
  assert.equal(host, "0.4.0-rc.2");
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!name.startsWith("@deepseek-ai/dsh-")) continue;
    for (const version of ["0.2.2-rc.5", "0.3.0-rc.1", "0.3.0-rc.2", "0.3.0-rc.3", "0.3.0-rc.4", "0.4.0-rc.1", host]) {
      assert.ok(range.split(/\s*\|\|\s*/).includes(version), name + " missing " + version);
    }
  }
});

test("routing rechecks both endpoints after asynchronous credential lookup", () => {
  for (const change of ["source disabled", "target disabled", "source replaced"]) {
    const router = createRouter([{slots:["trae","trae2"],mode:"economy",costs:{trae:2,trae2:1}}]);
    const a = {id:"trae",scope:()=>"cn",allows:()=>true}, b = {...a,id:"trae2"};
    const remove = router.register(a);
    router.register(b);
    const req = {model:"m",session_id:"s"};
    assert.equal(router.choose(a,req),b);
    if (change === "source disabled") a.allows = () => false;
    if (change === "target disabled") b.allows = () => false;
    if (change === "source replaced") {
      remove();
      router.register({...a});
    }
    assert.throws(() => router.confirm(a,req,b,"one","two"), /unavailable/, change);
  }
});

test("failed lookups do not keep an unavailable pin alive forever", () => {
  let now = 0;
  const router = createRouter([{slots:["trae","trae2"],mode:"economy",costs:{trae:2,trae2:1}}],()=>null,()=>now);
  const a = {id:"trae",scope:()=>"cn",allows:()=>true}, b = {...a,id:"trae2"};
  router.register(a);
  const remove = router.register(b);
  const req = {model:"m",session_id:"s"};
  assert.equal(router.choose(a,req),b);
  remove();
  now = 86399999;
  assert.throws(() => router.choose(a,req), /unavailable/);
  now = 86400000;
  assert.equal(router.choose(a,req),a);
});
