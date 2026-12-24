import { Worker } from "node:worker_threads";
import { statSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function databasePath(product) {
  const root = process.platform === "win32" ? process.env.APPDATA :
    process.platform === "darwin" ? join(homedir(), "Library", "Application Support") :
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return root && join(root, product.appDir, "User", "globalStorage", "state.vscdb");
}

function readMap(path, account) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (account) {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key IN (?, ?) ORDER BY key LIMIT 1")
        .get(account + ":AI.agent.model.model_list_map", account + "_AI.agent.model.model_list_map");
      if (!row) throw new Error("ambiguous or missing model list");
      return JSON.parse(String(row.value));
    }
    // 不按数据库行顺序猜测当前登录账号。
    const rows = db.prepare(
      "SELECT value FROM ItemTable WHERE key = ? OR key GLOB ? OR key GLOB ? LIMIT 2"
    ).all("AI.agent.model.model_list_map", "*:AI.agent.model.model_list_map", "*_AI.agent.model.model_list_map");
    if (rows.length !== 1) throw new Error("ambiguous or missing model list");
    return JSON.parse(String(rows[0].value));
  } finally {
    db.close();
  }
}

const positive = (value) => Number.isSafeInteger(value) && value > 0 ? value : undefined;

// 仅导出内置模型所需字段。原始行可能包含自定义服务配置，不能写入共享目录。
function extractModels(map, product) {
  const models = new Map();
  for (const group of product.catalogGroups) {
    if (!Object.hasOwn(map, group)) continue;
    if (!Array.isArray(map[group])) throw new Error("invalid model group");
    for (const row of map[group]) {
      if (row?.is_preset === false || row?.status === false || row?.selectable === false) continue;
      const id = row?.name?.trim();
      if (!id || row.is_preset !== true) throw new Error("unknown model format");
      const dev = positive(row.context_window_tokens?.dev);
      const max = positive(row.context_window_tokens?.max);
      const window = max ?? positive(row.context_window_size?.default) ?? dev;
      const features = row.features;
      const discount = features?.discount?.data;
      const rate = features?.consumption_rate?.data?.rate ?? discount?.original_consumption_rate ?? discount?.consumption_rate;
      const model = models.get(id) ?? {
        id, name: row.display_name?.trim() || id,
        contextWindow: window ?? 128000, maxTokens: positive(row.max_tokens) ?? 16384,
        supportsImages: row.multimodal === true,
        groups: [], reasoningByGroup: {}, contextWindowByGroup: {}, maxModeByGroup: {}, promptByGroup: {},
        rate: Number.isFinite(rate) ? rate : undefined,
        rateDiscount: discount?.consumption_rate,
        rateActivity: features?.activity_discount?.data?.current?.consumption_rate,
      };
      if (!model.groups.includes(group)) model.groups.push(group);
      if (window) model.contextWindowByGroup[group] = { dev: dev ?? window, max };
      if (typeof row.max_mode === "boolean") model.maxModeByGroup[group] = row.max_mode;
      if (positive(row.prompt_max_tokens)) model.promptByGroup[group] = row.prompt_max_tokens;
      const effort = row.reasoning_effort_config;
      if (effort) {
        model.reasoningByGroup[group] = {
          support_thinking: effort.support_thinking === true,
          options: Array.isArray(effort.options) ? effort.options.filter(v => typeof v === "string") : [],
          default_level: typeof effort.default_level === "string" ? effort.default_level : undefined,
        };
      }
      models.set(id, model);
    }
  }
  if (![...models.values()].some(m => m.groups.includes(product.defaultFunction))) {
    throw new Error("empty default group");
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// The registry also contains internal agents, hidden variants and custom placeholders.
export function registryModels(configs, product) {
  if (!Array.isArray(configs) || !product.catalogGroups.every(fn => configs.some(g => g?.function === fn && Array.isArray(g.config_info_list)))) return [];
  const groups = Object.create(null);
  for (const group of configs) {
    const fn = group?.function;
    if (typeof fn !== "string" || !product.catalogGroups.includes(fn) || !Array.isArray(group.config_info_list)) continue;
    for (const entry of group.config_info_list) {
      const display = entry?.display_config;
      if (entry?.config_source !== 1 || entry.config_switch !== true || entry.is_invisible_to_user !== false ||
          entry.usage !== "chat_completion" || display?.is_custom_model !== false ||
          !["chat_model", "reasoning_model"].includes(display.model_capability) ||
          typeof display.display_name !== "string" || !display.display_name.trim() ||
          typeof entry.config_name !== "string" || !entry.config_name.trim()) continue;
      (groups[fn] ??= []).push({
        is_preset: true, name: entry.config_name, display_name: display.display_name,
        multimodal: display.multimodal, max_mode: display.max_mode,
        context_window_tokens: entry.context_window_tokens,
        reasoning_effort_config: entry.reasoning_effort_config,
      });
    }
  }
  return groups[product.defaultFunction]?.length ? extractModels(groups, product) : [];
}

// Only normalized public model metadata goes into the per-account cache.
export function saveRegistry(file, models, checkedAt) {
  if (!file || !models.length) return;
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, JSON.stringify({ checkedAt, models }), { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
    return true;
  } catch {
    try { unlinkSync(temp); } catch {}
    return false;
  }
}

export function readRegistry(file, product) {
  if (!file) return;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const age = Date.now() - Date.parse(data.checkedAt);
    if (!(age >= 0 && age < 7 * 86400000)) return;
    if (Array.isArray(data.models) && data.models.length && data.models.every(m =>
      typeof m?.id === "string" && m.id && typeof m.name === "string" &&
      Array.isArray(m.groups) && m.groups.every(g => product.catalogGroups.includes(g)))) return data;
  } catch {}
}

const lastCheck = new Map();
const pending = new Map(), signatures = new Map();
function stamp(path) {
  const s = statSync(path, { throwIfNoEntry: false });
  return s && [s.mtimeMs, s.size];
}
// Share one read across slots. Ignore unchanged SQLite files including the WAL.
export async function pollCatalog(product, file, force = false, path = databasePath(product), account) {
  if (pending.has(file)) return pending.get(file);
  if (!path || !existsSync(path)) { signatures.delete(file); results.set(file, "missing"); return; }
  try {
    const key = JSON.stringify([stamp(path), stamp(path + "-wal"), stamp(file)]);
    if (!force && signatures.get(file) === key) return;
    const task = new Promise((resolve, reject) => {
      const job = new Worker(new URL("./catalog-worker.js", import.meta.url), {
        workerData: { product, file, path, account }, execArgv: []
      });
      const timer = setTimeout(() => { job.terminate(); reject(new Error("catalog timeout")); }, 5000);
      job.once("message", resolve);
      job.once("error", reject);
      job.once("exit", () => { clearTimeout(timer); reject(new Error("worker stopped")); });
    }).then(state => {
      results.set(file, state);
      if (state === "current") signatures.set(file, key);
      else signatures.delete(file);
    }).catch(() => { signatures.delete(file); results.set(file, "failed"); }).finally(() => pending.delete(file));
    pending.set(file, task);
    await task;
  } catch { results.set(file, "failed"); }
}
const results = new Map();
export const syncState = file => results.get(file);
export function syncCatalog(product, file, { path = databasePath(product), force = false, logger, account } = {}) {
  const now = Date.now();
  if (!force && now - lastCheck.get(file) < 5000 && existsSync(file)) return;
  lastCheck.set(file, now);
  if (!path || !existsSync(path)) { results.set(file, "missing"); return false; }
  try {
    const data = {
      formatVersion: 2, product: product.id, functions: product.functions,
      defaultFunction: product.defaultFunction, models: extractModels(readMap(path, account), product),
    };
    if (existsSync(file)) {
      let previous;
      try {
        previous = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (previous) delete previous.exportedAt;
      if (JSON.stringify(previous) === JSON.stringify(data)) { results.set(file, "current"); return; }
    }
    mkdirSync(dirname(file), { recursive: true });
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      const next = { ...data, exportedAt: new Date().toISOString() };
      writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
    results.set(file, "updated");
    return true;
  } catch (error) {
    results.set(file, error.message === "ambiguous or missing model list" ? "ambiguous" : "failed");
    logger?.warn?.("Trae " + product.id + " 模型同步失败，保留原目录 (" + (error.code || error.name) + ")");
    return false;
  }
}
