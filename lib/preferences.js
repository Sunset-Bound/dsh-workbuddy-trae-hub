import z from "@deepseek-ai/schemastery";
import { normalizeScrubMode } from "./shared/scrub.js";
import { HIDE_ALL_SENTINEL } from "./shared/hidden.js";
import { readRegistry, channelOf } from "./channel-registry.js";

/**
 * hub 自己的设置命名空间。
 *
 * 名字必须符合 `^[a-z][a-z0-9-]*$`（dsh-settings 的 NAMESPACE_PATTERN）。
 * DSH 0.1.5 的设置 Plugins 页按「宿主在服务哪些命名空间」逐个派发
 * `settings.plugin.item`，所以客户端那张卡片的 key 也必须等于这个字符串。
 */
export const HUB_SETTINGS_NS = "dsh-connect";
//#region 设置段

/**
 * hub 自己能改的东西：只有几个偏好项，业务配置一律留在各插件自己那里。
 *
 * ## 为什么每个字段都带 `.volatile()`
 *
 * DSH 0.1.7-rc.2 起 `ctx.settings` 由 `SettingsProvider`（插件 `register(ns, schema)`
 * 自建命名空间）换成了 `SettingsForms`（**插件自己的 `Config` 就是表单**）。
 * 新版只把「**volatile** 字段」当作可编辑字段（见 `dsh-settings` 的
 * `volatileForm` / `isVolatilePath`）：没有 volatile 字段的条目会被直接跳过
 * —— `describe()` 不返回它、`update()` 报 `has no volatile fields`。
 *
 * 约束（`schemastery` 的 `validateVolatileSchema`）：volatile **不能嵌套**，
 * 且数组/字典的**元素内**不能标 volatile（索引不是固定路径）。所以这里的规则是
 * 「根对象不标，每个直接子字段标」；`z.array(z.string())` 标在数组本身上。
 *
 * 这个 schema 现在**同时**是插件的 `Config`（见 lib/index.js 的 `export const Config`），
 * 所以改这里的字段 = 同时改设置表单和插件配置，二者不会再漂移。
 */
export const HUB_SECTION = z.object({
  autoCheckin: z
    .boolean()
    .default(false)
    .description("打开面板时自动领取各渠道的每日签到（幂等；同时也是 workbuddy 签到状态的唯一可靠来源）")
    .volatile(),
  showDockButton: z
    .boolean()
    .default(true)
    .description("在左侧栏显示渠道中心入口（关掉后只能从设置页打开面板）")
    .volatile(),
  hiddenChannels: z.array(z.string()).default([]).description("在面板里隐藏的渠道 id").volatile(),
  /**
   * 被**禁用**的渠道 id。
   *
   * 与 `hiddenChannels` 是两件事，别混：
   *   - `hiddenChannels` —— 面板列表里不显示，但模型照常可用（少看一眼而已）；
   *   - `disabledChannels` —— 该渠道所有模型对模型选择器**不可见**，也不参与一键签到。
   *     凭据保留，随时可启用回来。
   *
   * 实现复用既有的 `setExternalHidden` 钩子（与"禁用单个模型"同一条路），
   * 所以**运行时即刻生效，不需要重启**。
   */
  disabledChannels: z
    .array(z.string())
    .default([])
    .description("禁用的渠道 id（其模型不可见、不参与签到；凭据保留）")
    .volatile(),
  disabledModels: z
    .array(z.string())
    .default([])
    .description("禁用的模型，条目形如 <provider id>/<模型 id>")
    .volatile(),
  /**
   * 国际版（WorkBuddy AI）模型是否使用上游声明的**最大**上下文窗口。
   *
   * 上游对同一个模型会同时声明多档窗口（实测 `deepseek-v4.1-flash` 是
   * 300K / 1M），而适配器只广告一档。默认取最大 —— 这是用户在国际版客户端里
   * 本来就能开的能力，没有理由在 DSH 里把它砍成 300K。关掉即回到上游的默认档。
   *
   * ⚠️ 这条偏好**必须**挂在这里（面板/插件自己的 `Config`），不能挂在
   * workbuddy 子模块那份 `Config` 上：宿主只投影**插件条目**的 `Config`
   * （= 本 schema），子模块的 schema 没有任何人会读（详见 lib/index.js 的
   * `export const Config` 与 providers/workbuddy/index.js 的 setPreferences）。
   */
  useMaximumContextWindow: z
    .boolean()
    .default(true)
    .description("国际版模型使用上游声明的最大上下文窗口（如 deepseek-v4.1-flash 的 1M）")
    .volatile(),
  /**
   * WorkBuddy（国区 + 国际版）出站请求的 harness 指纹清洗档位。
   *
   * - `off`：不清洗身份/指纹文本（仍做协议归一化：developer→system、tool_choice 压平）。
   * - `standard`（默认）：只洗 messages 文本，保护路径与代码块。
   * - `strict`：standard 基础上额外洗工具描述与历史工具参数。
   */
  workbuddyFingerprintScrub: z
    .union([z.const("off"), z.const("standard"), z.const("strict")])
    .default("standard")
    .description("Trae 与 WorkBuddy 系统提示清洗档位（off / standard / strict）")
    .volatile(),
});

export const HUB_DEFAULTS = {
  autoCheckin: false,
  showDockButton: true,
  hiddenChannels: [],
  disabledChannels: [],
  disabledModels: [],
  useMaximumContextWindow: true,
  workbuddyFingerprintScrub: "standard",
};

/**
 * 从 settings 服务读回本插件那一段的**权威值**（已过 schema，含默认值）。
 *
 * 取代 0.1.7-rc.2 里被删掉的 `settings.section(ns)`：新 API 没有「按 ns 读一段」，
 * 只有 `describe()`（返回所有具备 volatile 字段的 profile 条目），所以这里按
 * `ns === HUB_SETTINGS_NS` 找自己那一行。读不到就交给调用方回退默认值。
 */
/**
 * volatile 配置引用的识别符号 —— 等价于 cosmokit ≥1.8.5 的 `isVolatile()`。
 *
 * `createVolatile()` 返回的是
 * `Object.freeze({ get, [Symbol.for('cosmokit.volatile.write')]: write })`。
 * 这里用**全局 Symbol** 直判，跨版本/跨 ESM-CJS 副本都成立（profile 里钉的
 * cosmokit 与宿主内部那份未必同版本）。
 */
const VOLATILE_WRITE = Symbol.for("cosmokit.volatile.write");
const isVolatileRef = (value) => typeof value === "object" && value !== null && VOLATILE_WRITE in value;

/** 把 volatile 配置引用递归摊平成普通值（引用本身只认 `.get()`）。 */
const unwrapConfig = (value) => {
  if (isVolatileRef(value)) return unwrapConfig(value.get());
  if (Array.isArray(value)) return value.map(unwrapConfig);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unwrapConfig(child)]));
  }
  return value;
};

/**
 * 从 settings 服务按 ns 读回本插件那一段（**兜底读源**，不是主路径）。
 *
 * 取代 0.1.7-rc.2 里被删掉的 `settings.section(ns)`。注意它的**局限**：
 * `describe()` 只列 `entry.fiber.state === 2` 的条目，而 `update()` 写 profile patch
 * 会让本插件条目**热重载** —— 重载窗口里这里读到 `undefined`。所以主路径读的是
 * 插件自己的 volatile 引用；这个函数只在「apply 拿到的 config 不是解析结果」时兜底。
 */
export function readHubSection(settingsApi) {
  try {
    const rows = settingsApi?.describe?.({ redactSecrets: true }) ?? [];
    return rows.find((row) => row.ns === HUB_SETTINGS_NS)?.value;
  } catch {
    return undefined;
  }
}

/** 把用户层（可能残缺）收敛成完整偏好。 */
export function resolvePrefs(raw) {
  const source = raw !== null && typeof raw === "object" ? raw : {};
  return {
    autoCheckin: source.autoCheckin === true,
    showDockButton: source.showDockButton !== false,
    hiddenChannels: Array.isArray(source.hiddenChannels)
      ? source.hiddenChannels.filter((value) => typeof value === "string")
      : [],
    disabledChannels: Array.isArray(source.disabledChannels)
      ? source.disabledChannels.filter((value) => typeof value === "string")
      : [],
    disabledModels: Array.isArray(source.disabledModels)
      ? source.disabledModels.filter((value) => typeof value === "string" && value.includes("/"))
      : [],
    // 默认 true（取最大窗口）；只有显式 false 才算关掉。
    useMaximumContextWindow: source.useMaximumContextWindow !== false,
    // 非法/缺失值一律收敛到默认档 standard。
    workbuddyFingerprintScrub: normalizeScrubMode(source.workbuddyFingerprintScrub),
  };
}

/**
 * 面板偏好的**读写通道** —— 给 provider 侧（workbuddy 的最大上下文窗口偏好）用。
 *
 * 为什么要有这个对象：偏好现在只存在面板这一段的 `Config` 里，而 provider 是
 * 子模块、拿不到 `settings` 服务的那套接线。与其让 workbuddy 再抄一遍
 * `describe()/update()`（那份读法在热重载窗口里会读到 undefined，见 ownConfig
 * 的说明），不如把**已经修好的**那条读写缝直接交给它：
 *
 *   read()  —— 与面板自己用的同一份活值（volatile 引用 → 现读现值）；
 *   write() —— 面板 settings 注入里拿到的 `settings.update`，写的是同一个 ns。
 *
 * `write` 在 settings 服务到位之前是 undefined，调用方据此判断"这台宿主能不能改"。
 * `read` 从一开始就可用（未装设置段时就是 HUB_DEFAULTS）。
 */
export const hubPreferences = {
  read: () => livePrefs(),
  write: undefined,
};

/**
 * 面板偏好的"活值" —— 供 provider 侧读取。
 *
 * provider 不认识面板，它们通过 lib/index.js 注入的钩子调用 {@link disabledModelsFor}；
 * 这里必须是个**每次重新求值**的闭包（不能缓存快照），否则用户在面板里改完不生效。
 * 未装设置段时它就是 HUB_DEFAULTS。
 */
let livePrefs = () => HUB_DEFAULTS;

export function disabledModelsFor(providerId) {
  const prefs = livePrefs();
  const entries = prefs.disabledModels;
  const prefix = `${providerId}/`;
  const out = [];
  for (const entry of entries) {
    if (entry.startsWith(prefix)) out.push(entry.slice(prefix.length));
  }

  const channels = new Set(prefs.disabledChannels);
  if (channels.has(providerId) || channels.has(channelIdOfProvider(providerId))) {
    return [HIDE_ALL_SENTINEL];
  }
  return out;
}

function channelIdOfProvider(providerId) {
  try {
    const entry = readRegistry().channels.find((item) => channelOf(item)?.provider === providerId);
    return entry?.id;
  } catch {
    return undefined;
  }
}


// Bind only schema fields. Runtime callbacks are not persisted preferences.
export function bindPreferences(ctx, config) {
  let stopped = false;
  let settingsApi;
  const fields = () => Object.fromEntries(Object.keys(HUB_DEFAULTS)
    .filter(key => Object.hasOwn(config ?? {}, key)).map(key => [key, config[key]]));

  /**
   * 面板偏好的「活值」读源。
   *
   * ## 为什么主路径读**自己的配置引用**，而不是 `settings.describe()`
   *
   * `dsh-connect` 在 profile 里的条目现在就带 `config`（= HUB_SECTION），
   * 解析后**标了 `.volatile()` 的字段是引用对象**：`.get()` 现读现值，
   * 宿主写配置时用 `updateVolatile()` **原地更新**它 —— 这正是 volatile 的用途。
   *
   * 反例（实测踩过）：改成每次去 `settings.describe()` 里找自己那一行，会踩两个坑 ——
   *   1. `update()` 会写 profile 的 patch 文档，而 profile 是 `patchReload: live`，
   *      于是一次写入就让本插件条目**热重载**；重载窗口里 `entry.fiber.state !== 2`，
   *      `describe()` 会把该条目**整个跳过** → 读到 `undefined` → 若此时退回内置默认值，
   *      表现就是「刚禁用的模型/渠道又全部放开」（写入后十几秒内 `/models` 全空，
   *      之后自行恢复）。自己的引用不受这个窗口影响。
   *   2. `describe()` 要重建全部 21 个条目的 schema，而 `hubChannels()` 每个请求都调 ——
   *      实测 2 分钟被调 231 次，纯浪费。
   *
   * 兜底：万一 `apply()` 拿到的 config 不是解析结果（缺省值没补上），仍去 settings
   * 服务要权威值。只在「自己一个字段都没有」时才走这条。
   */
  const ownConfig = () => {
    try {
      return unwrapConfig(fields()) ?? {};
    } catch {
      return {};
    }
  };

  const source = () => {
    const own = ownConfig();
    if (own !== null && typeof own === "object" && Object.keys(own).length > 0) return own;
    return readHubSection(settingsApi) ?? HUB_DEFAULTS;
  };

  const prefs = () => resolvePrefs(source());

  livePrefs = prefs;
  hubPreferences.write = undefined;
  const attach = settingsCtx => {
    if (stopped || livePrefs !== prefs) return;
    const svc = settingsCtx.settings;
    if (typeof svc?.update !== "function") {
      ctx.logger?.warn?.("dsh-connect: 宿主 settings 无 update，偏好项不可改");
      return;
    }
    settingsApi = svc;
    hubPreferences.write = async patch => {
      if (stopped || livePrefs !== prefs) throw Error("settings-unavailable");
      await svc.update(HUB_SETTINGS_NS, patch);
      return prefs();
    };
  };
  try {
    ctx.inject(["settings"], attach);
  } catch (error) {
    ctx.logger?.warn?.("dsh-connect: 设置服务不可用，保留只读配置", error);
  }
  ctx.effect(() => () => {
    stopped = true;
    settingsApi = undefined;
    if (livePrefs === prefs) {
      livePrefs = () => HUB_DEFAULTS;
      hubPreferences.write = undefined;
    }
  });
  return { prefs, settingsApi: () => settingsApi };
}

// Only public panel preferences. Model and channel writes use their dedicated routes.
export function preferencePatch(patch) {
  const safe = {};
  if (typeof patch?.autoCheckin === "boolean") safe.autoCheckin = patch.autoCheckin;
  if (typeof patch?.showDockButton === "boolean") safe.showDockButton = patch.showDockButton;
  if (typeof patch?.useMaximumContextWindow === "boolean")
    safe.useMaximumContextWindow = patch.useMaximumContextWindow;
  if (
    patch?.workbuddyFingerprintScrub === "off" ||
    patch?.workbuddyFingerprintScrub === "standard" ||
    patch?.workbuddyFingerprintScrub === "strict"
  )
    safe.workbuddyFingerprintScrub = patch.workbuddyFingerprintScrub;
  if (Array.isArray(patch?.hiddenChannels)) {
    safe.hiddenChannels = patch.hiddenChannels.filter((value) => typeof value === "string");
  }
  return safe;
}
