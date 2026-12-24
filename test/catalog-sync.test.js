import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCatalog, pollCatalog, syncState } from "../lib/providers/trae/catalog-sync.js";

const cn = { id: "cn", defaultFunction: "solo_agent", catalogGroups: ["solo_agent", "builder_v3"] };
const solo = { id: "solo", defaultFunction: "solo_agent_lite", catalogGroups: ["solo_agent_lite", "solo_work_lite"] };
const row = { is_preset: true, name: "a", display_name: "A", multimodal: true, max_tokens: 8000,
  context_window_tokens: { dev: 10000, max: 30000 }, max_mode: true, custom_config: "private",
  reasoning_effort_config: { support_thinking: true, options: ["high"], default_level: "high" } };

function fixture(t, product = cn) {
  const dir = mkdtempSync(join(tmpdir(), "hub-sync-"));
  const path = join(dir, "state.vscdb");
  const file = join(dir, "catalog", "models.json");
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT)");
  return {
    set: (data, account = "1") => db.prepare("INSERT OR REPLACE INTO ItemTable VALUES (?,?)")
      .run(account + ":AI.agent.model.model_list_map", typeof data === "string" ? data : JSON.stringify(data)),
    sync: (force = true) => syncCatalog(product, file, { path, force }),
    file, path,
    read: () => readFileSync(file, "utf8"),
  };
}

test("startup, unchanged poll and forced replacement keep only available presets", t => {
  const f = fixture(t);
  f.set({ solo_agent: [row, { ...row, name: "b", selectable: false }, { ...row, name: "c", is_preset: false }],
    solo_agent_lite: [{ ...row, name: "other" }] });
  assert.equal(f.sync(false), true);
  const first = f.read();
  assert.ok(!first.includes("private"));
  const { models } = JSON.parse(first);
  assert.deepEqual(models.map(m => m.id), ["a"]);
  assert.equal(models[0].supportsImages, true);
  assert.equal(models[0].maxTokens, 8000);
  assert.equal(models[0].contextWindow, 30000);
  assert.equal(f.sync(), undefined);
  assert.equal(f.read(), first);
  f.set({ solo_agent: [{ ...row, name: "new" }] });
  f.sync(false);
  assert.equal(f.read(), first);
  assert.equal(f.sync(), true);
  assert.deepEqual(JSON.parse(f.read()).models.map(m => m.id), ["new"]);
});

test("poll worker coalesces slots and retains a usable cache on error", async t => {
  const f = fixture(t);
  f.set({ solo_agent: [row] });
  const run = () => pollCatalog(cn, f.file, true, f.path);
  await Promise.all([run(),run()]);
  assert.equal(syncState(f.file), "updated");
  const first = f.read();
  f.set("{");
  await run();
  assert.equal(syncState(f.file), "failed");
  assert.equal(f.read(), first);
});
test("multi-account read matches only the exact local account key", async t => {
  const f = fixture(t);
  f.set({ solo_agent: [row] }, "1");
  f.set({ solo_agent: [{...row,name:"second"}] }, "2");
  await pollCatalog(cn,f.file,true,f.path,"2");
  assert.equal(JSON.parse(f.read()).models[0].id,"second");
  assert.ok(!f.read().includes("AI.agent"));
  await pollCatalog(cn,f.file,true,f.path,"3");
  assert.equal(syncState(f.file),"ambiguous");
});
test("SOLO preserves each group's context, max mode and thinking options", t => {
  const f = fixture(t, solo);
  f.set({ solo_agent_lite: [row], solo_work_lite: [{ ...row, max_mode: false,
    context_window_tokens: { dev: 5000 }, reasoning_effort_config: { support_thinking: false } }] });
  assert.equal(f.sync(), true);
  const { models: [m] } = JSON.parse(f.read());
  assert.deepEqual(m.reasoningByGroup.solo_agent_lite, row.reasoning_effort_config);
  assert.equal(m.reasoningByGroup.solo_work_lite.support_thinking, false);
  assert.equal(m.contextWindowByGroup.solo_work_lite.dev, 5000);
  assert.equal(m.maxModeByGroup.solo_work_lite, false);
});

test("broken, empty, incompatible and ambiguous sources preserve the last snapshot", t => {
  const f = fixture(t);
  f.set({ solo_agent: [row] });
  f.sync();
  const first = f.read();
  for (const data of ["{", {}, { solo_agent: [] }, { solo_agent: [row, {}] }, { solo_agent_lite: [row] }]) {
    f.set(data);
    assert.equal(f.sync(), false);
    assert.equal(f.read(), first);
  }
  f.set({ solo_agent: [row] });
  f.set({ solo_agent: [{ ...row, name: "different" }] }, "2");
  assert.equal(f.sync(), false);
  assert.equal(f.read(), first);
});

test("registry discovery keeps visible preset chat models and their per-function capabilities", async () => {
  const { registryModels } = await import("../lib/providers/trae/catalog-sync.js");
  const model = {
    config_name: "new-model", config_source: 1, config_switch: true, is_invisible_to_user: false,
    usage: "chat_completion", display_config: { display_name: "New", is_custom_model: false,
      model_capability: "reasoning_model", multimodal: true, max_mode: true },
    context_window_tokens: { dev: 350000, max: 1000000 }, reasoning_effort_config: row.reasoning_effort_config,
  };
  const bad = [{ is_invisible_to_user: true }, { config_switch: false }, { usage: "custom_model" },
    { display_config: { ...model.display_config, is_custom_model: true } }];
  const models = registryModels([
    { function: "solo_agent", config_info_list: [model, ...bad.map((v,i) => ({ ...model, config_name: String(i), ...v }))] },
    { function: "builder_v3", config_info_list: [model] },
    { function: "other", config_info_list: [model] },
  ], cn);
  assert.equal(models.length, 1);
  assert.deepEqual(models[0].groups, cn.catalogGroups);
  assert.equal(models[0].contextWindowByGroup.solo_agent.dev, 350000);
  assert.equal(models[0].supportsImages, true);
  assert.deepEqual(models[0].reasoningByGroup.solo_agent.options, ["high"]);
  assert.deepEqual(registryModels([], cn), []);
  assert.deepEqual(registryModels([{ function: "solo_agent", config_info_list: [model] }], cn), []);
});

test("online registry snapshot expires and rejects other products and malformed files", async t => {
  const { saveRegistry, readRegistry } = await import("../lib/providers/trae/catalog-sync.js");
  const { file } = fixture(t);
  const models = [{ id: "k", name: "K", groups: ["solo_agent"] }];
  assert.equal(saveRegistry(file, models, new Date().toISOString()), true);
  assert.deepEqual(readRegistry(file, cn).models, models);
  assert.equal(readRegistry(file, solo), undefined);
  saveRegistry(file, models, new Date(Date.now() - 8 * 86400000).toISOString());
  assert.equal(readRegistry(file, cn), undefined);
  assert.equal(readRegistry(file + ".missing", cn), undefined);
  saveRegistry(file, [{ id: "k" }], new Date().toISOString());
  assert.equal(readRegistry(file, cn), undefined);
});
