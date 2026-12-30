import {browserLogin} from "./trae-browser.js";
import {authTargets, authDir, candidatePaths, slotConfigured, importAccount} from "./accounts.js";
export {slotConfigured};
import { invalidateLogin } from "./providers/workbuddy/login.js";
import { performanceSnapshot } from "./shared/performance.js";
import { routingMode } from "./shared/routing.js";
import { channelCall, mapChannels } from "./shared/channel-call.js";
import { removeSlot } from "./shared/storage.js";
import { normalizeScrubMode } from "./shared/scrub.js";

import z from "@deepseek-ai/schemastery";
import { briefMessage, loopbackRequest, writeJson } from "./shared/http.js";
import { HIDE_ALL_SENTINEL, hiddenMatcher } from "./shared/hidden.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import {
  CHANNEL_KINDS,
  CHANNEL_REGIONS,
  allChannels,
  channelOf,
  nextTraeSlot,
  nextWorkbuddySlot,
  readRegistry,
  registryPath,
  writeRegistry,
} from "./channel-registry.js";

//#region 常量

/** cordis 插件名，必须与 cordis.patch.yml 里的 `- id:` 逐字一致。 */
export const name = "connect-hub";

/** 三个路由；客户端侧的字面量必须与这里逐字一致。 */
export const HUB_STATUS_ROUTE = "/plugins/dsh-connect/status";
export const HUB_CHECKIN_ROUTE = "/plugins/dsh-connect/checkin";
export const HUB_SETTINGS_ROUTE = "/plugins/dsh-connect/settings";
export const HUB_MODELS_ROUTE = "/plugins/dsh-connect/models";
export const HUB_AUTH_ROUTE = "/plugins/dsh-connect/auth";
/**
 * 渠道管理动作**共用 `/auth` 端点**（见该路由里的说明：独立路由在 DSH 里注册不生效），
 * 所以这里没有 `HUB_CHANNELS_ROUTE` —— 那个别名曾在 2026-10 的清理里留下，
 * 全仓库零引用，客户端也只认上面五个字面量。
 */

/**
 * hub 自己的设置命名空间。
 *
 * 名字必须符合 `^[a-z][a-z0-9-]*$`（dsh-settings 的 NAMESPACE_PATTERN）。
 * DSH 0.1.5 的设置 Plugins 页按「宿主在服务哪些命名空间」逐个派发
 * `settings.plugin.item`，所以客户端那张卡片的 key 也必须等于这个字符串。
 */
export const HUB_SETTINGS_NS = "dsh-connect";

/** 单渠道扇出的超时。状态接口内部各自还有 20-30s 的上游超时，这里只兜住"连不上自己"。 */
const FANOUT_TIMEOUT_MS = 8000;

//#endregion

//#region 渠道表

export const HUB_CHANNELS = allChannels();

/**
 * 认证页要展示的全部渠道（含空闲槽位）：每读一次注册表。
 *
 * 与 {@link HUB_CHANNELS}（启动快照）分开：认证页的「添加渠道」改注册表后，
 * 不重启也能立刻看到新槽位并给它粘贴凭据。
 */
function registryChannels() {
  return allChannels();
}

/**
 * 面板**渠道页**要展示的渠道 = 已配置的槽位（含被禁用的，好让用户看到"已禁用"并能启用回来）。
 *
 * 空槽位不出现在这里（否则就有一排"未登录"的噪音），但它们会出现在**认证页**里，
 * 等着被粘贴凭据 —— 那就是「添加渠道」。
 */
export function hubChannels(options = {}) {
  const prefs = livePrefs();
  const hidden = new Set(prefs.hiddenChannels);
  const disabled = new Set(prefs.disabledChannels);
  const channels = registryChannels();
  const targets = authTargets(channels);
  return channels
    .filter(
      (channel) =>
        slotConfigured(channel.id, targets) && (options.includeHidden === true || !hidden.has(channel.id)),
    )
    .map((channel) => ({
      ...channel,
      disabled: disabled.has(channel.id),
    }));
}
//#endregion

//#region 小工具

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function modelRate(model) {
  if (typeof model?.rate === "string" && model.rate !== "") return model.rate;
  if (typeof model?.rate === "number" && Number.isFinite(model.rate)) return `x${model.rate}`;
  if (typeof model?.credits === "string" && model.credits !== "") return model.credits;
  return undefined;
}

/** 展示用数字：整数不带小数，最多两位，带千分位。 */
function formatNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(value);
}

/**
 * 账号脱敏：只做"别在截图里裸奔"这一层。
 *
 * 星号固定 3 颗，**不随长度变化** —— 否则打码本身就泄露了账号长度。
 * 短串（≤8）原样返回：那种长度掩掉之后就认不出是哪个账号了，反而有害。
 */
export function maskAccount(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") return undefined;
  const at = text.indexOf("@");
  if (at > 0) return `${text.slice(0, Math.min(2, at))}***@***`;
  if (text.length <= 2) return "***";
  if (text.length <= 8) return text.slice(0, 1) + "***" + text.slice(-1);
  return `${text.slice(0, 4)}***${text.slice(-4)}`;
}

//#endregion

//#region 归一化

function creditsOf(kind, doc) {
  if (kind === "workbuddy") {
    const credits = doc.credits;
    if (credits === undefined || credits === null) return undefined;
    const total = num(credits.total);
    const accounts = Array.isArray(credits.accounts) ? credits.accounts : [];
    /**
     * 个人版与企业版**共用一套算法**：把各包的 size / remain 分别求和。
     *
     * 企业版只有一条 `enterprise` 包（周期总额），求和就是它自己；
     * 个人版是**一长串裂变包** —— 实测 40 个（1 个在消耗 + 39 个满额赠送包），
     * 求和得到的是"总池子"。早先这里只认 `accounts.length === 1`，于是个人版
     * **完全没有进度条**；而其实每个包都带 size（实测 40/40），总量是算得出来的。
     *
     * 这个条反映的是**总池子**的消耗比例（个人版实测 4394/4795 ≈ 92%），
     * 而不是某一个包 —— 后者放在 40 个包的场景里会被误读成"总额度只有 500"。
     */
    const sumSize = accounts.reduce((acc, account) => acc + (num(account.size) ?? 0), 0);
    const sumRemain = accounts.reduce((acc, account) => acc + (num(account.remain) ?? 0), 0);
    const pooled = accounts.length > 0 && sumSize > 0;
    return {
      value: total,
      label:
        total === undefined
          ? undefined
          : pooled
            ? `${formatNumber(total)} / ${formatNumber(sumSize)}`
            : formatNumber(total),
      resetAt: typeof credits.cycleResetTime === "string" ? credits.cycleResetTime : undefined,
      ...(pooled && sumRemain > 0 ? { progress: Math.min(1, sumRemain / sumSize) } : {}),
      // 包数：个人版动辄几十个包，值得让界面点明"这个数字是几十个包加起来的"。
      ...(accounts.length > 1 ? { packages: accounts.length } : {}),
    };
  }
  if (kind === "trae") {
    const credits = doc.credits;
    if (credits === undefined || credits === null) return undefined;
    const remain = num(credits.remain);
    const total = num(credits.total);
    return {
      value: remain,
      label:
        remain === undefined
          ? undefined
          : total === undefined
            ? formatNumber(remain)
            : `${formatNumber(remain)} / ${formatNumber(total)}`,
      // Trae 没有"周期重置"概念，额度是按量消耗的。
      ...(remain !== undefined && total !== undefined && total > 0 ? { progress: remain / total } : {}),
    };
  }

  return undefined;
}

function checkinOf(kind, doc, checkinDoc) {
  if (checkinDoc !== undefined && checkinDoc.claim !== undefined) {
    const claim = checkinDoc.claim;
    const state = claim?.state;
    if (state === "claimed") return { state: "claimed", note: "签到请求成功，到账以余额为准" };
    if (state === "already-claimed" || state === "done") return { state: "done" };
    if (state === "manual-required") return { state: "manual", note: claim?.message };
    if (state === "unsupported") return { state: "unsupported", note: claim?.message };
    if (state === "disabled") return { state: "unavailable", note: claim?.message };
    if (state === "signed-out") return { state: "signed-out" };
    return { state: "failed", note: typeof claim?.message === "string" ? claim.message : "签到返回了未知结果" };
  }
  if (kind === "workbuddy") {
    // workbuddy 的 GET /checkin 回 `{ok:true,data:{active,today_checked_in,…}}`
    // 或 `{ok:false,code,message}`；它读的是**活动看板**，活动未开放时整份都是默认值，
    // 所以 active !== true 时只能给 unknown，不能断言"今天没签"。
    if (checkinDoc === undefined) return { state: "unknown" };
    if (checkinDoc.ok !== true) {
      return checkinDoc.code === undefined ? { state: "unknown" } : { state: "failed", note: checkinDoc.message };
    }
    const data = checkinDoc.data ?? {};
    // 企业账号：provider 已经明说不支持，别再渲染成可点的「签到」。
    if (data.unsupported === true) return { state: "unsupported", note: data.message };
    /**
     * 国际版（WorkBuddy AI）**没有签到活动** —— 2026-10-11 实测：它的
     * `daily-checkin` 回 10001「签到活动未开启或已过期」，而国区个人号同期回
     * 「今天已签到，请明天再来」。所以它的看板默认值不是"今天还没签"，而是
     * "这里根本没有这个活动"，不该给动作入口。
     *
     * 判据用状态文档里的 `domain`：国际版是 `*.workbuddy.ai`，与 provider 侧
     * `regionOf` 同一套规则（那边是唯一事实源，这里只是读同一个字段，不重复定义区域表）。
     *
     * 自动签到开着时通常走不到这里（`10001 未开启` 已归一成 unsupported）；这条是
     * 用户关掉自动签到、或自动那一趟失败时的兜底 —— 否则界面会给出一个**可点的『签到』**，
     * 用户点一下才发现什么都没有，正是上面企业号那条注释要避免的"假动作入口"。
     */
    const domain = typeof doc.domain === "string" ? doc.domain.trim().toLowerCase() : "";
    if (domain === "workbuddy.ai" || domain.endsWith(".workbuddy.ai")) {
      return { state: "unsupported", note: "WorkBuddy AI 国际版没有签到活动" };
    }
    // ⚠️ 看板 `active:false` / `today_checked_in:false` 是**默认值**（上游在活动未开放时
    // 整份文档都是默认值，插件自己的注释也警告过不能据此断言"今天没签"）。
    // 实测国区渠道的看板长期 active=false，而 daily-checkin 是活的、
    // 幂等（已签回 code 10001 → already-claimed）。所以这种情况给**可点的签到**，
    // 点了以真实结果为准，而不是给一个死的"未知"。
    if (data.today_checked_in === true) return { state: "done" };
    return {
      state: "claimable",
      ...(data.active === true ? {} : { note: "签到看板未开放（默认值）；点『签到』以实际结果为准" }),
    };
  }
  if (kind === "trae") {
    const checkin = doc.checkin;
    if (doc.checkinError !== undefined) return { state: "failed", note: String(doc.checkinError).slice(0, 300) };
    if (checkin === undefined || checkin === null) return { state: "unknown" };
    if (checkin.enable === false) return { state: "unsupported", note: "Trae 当前未开放签到" };
    if (checkin.checkedIn === true) return { state: "done" };
    if (checkin.didCheckedIn === true)
      return { state: "claimable", note: "本设备今日已签，当前账号未确认到账" };
    return { state: "claimable", ...(checkin.credits === undefined ? {} : { reward: num(checkin.credits) }) };
  }

  return { state: "unknown" };
}

/** 各 kind 的适配器：要不要额外探签到、怎么归一化。 */
const KIND_ADAPTERS = {
  // probeCheckin：状态文档里没有签到信息、需要额外探一次（只有 workbuddy 这样）
  // autoClaim   ：能被"自动签到"直接领取。

  //                领取接口（2026-09-27 更正；早先以为领取只能在桌面 App 里做，
  //                那条结论来自"静态搜不到 claim 路径"，而该路径是活动页拼出来的）。
  workbuddy: { probeCheckin: true, autoClaim: true, creditsOf, checkinOf },
  trae: { probeCheckin: false, autoClaim: true, creditsOf, checkinOf },
};

/**
 * 把一条渠道的原始响应收敛成统一行。
 *
 * 契约：**永不抛**。任何解析失败都降级成 `state:"error"` 的一行，
 * 这样弹窗里能看到"这一条怎么了"，而不是整份文档 500。
 */
export function normalizeChannel(channel, raw, checkinDoc, transportError) {
  const base = {
    id: channel.id,
    provider: channel.provider,
    displayName: channel.displayName,
    kind: channel.kind,
    credentialHint: channel.credentialHint,
  };
  if (raw === undefined) {
    return {
      ...base,
      state: "unavailable",
      error: transportError === undefined ? "插件未响应（未安装或未启动）" : briefMessage(transportError),
    };
  }
  if (typeof raw !== "object" || raw === null) return { ...base, state: "error", error: "状态文档不是对象" };
  if (raw.status === "signed-out") {
    return {
      ...base,
      state: "signed-out",
      ...(raw.reason === "WorkBuddy 授权已失效，请在渠道中心「认证」中重新授权" ? { credentialHint: raw.reason } : {}),
      error: typeof raw.reason === "string" ? briefMessage(raw.reason) : undefined,
    };
  }
  if (raw.status !== "signed-in")
    return { ...base, state: "error", error: `未知状态 ${JSON.stringify(raw.status)}` };

  const adapter = KIND_ADAPTERS[channel.kind] ?? KIND_ADAPTERS.workbuddy;
  const account =
    channel.kind === "workbuddy"
      ? raw.nickname
      : typeof raw.account === "string" && raw.account !== ""
        ? raw.account
        : raw.email;

  let credits;
  let creditsError;
  try {
    credits = adapter.creditsOf(channel.kind, raw);
  } catch (error) {
    creditsError = briefMessage(error);
  }

  let checkin;
  try {
    checkin = adapter.checkinOf(channel.kind, raw, checkinDoc);
  } catch (error) {
    checkin = { state: "unknown", note: briefMessage(error) };
  }

  return {
    ...base,
    state: "signed-in",
    account: maskAccount(account),
    /**
     * Trae 渠道把「现在接的是哪个产品」透出（`cn` = Trae CN IDE，现役；
     * `solo` = 并入前导出的那份 TRAE SOLO CN 旧快照）。
     *
     * 为什么不能让面板自己拼进 `displayName`：那个字段是用户在认证页「改名」写的，
     * 覆盖它等于吃掉用户的命名。所以单列一个标签，由界面画成名字旁边的小 chip。
     * 同一个槽位内的两条接法共用该槽位的凭据文件（最后一次导出者赢），
     * 界面上没有这个标签就完全看不出当前用的是哪一份 —— 出问题时无从下手。
     */
    ...(typeof raw.productLabel === "string" && raw.productLabel !== ""
      ? { product: raw.product, productLabel: raw.productLabel, packageType: raw.packageType }
      : {}),
    sync: raw.sync,
    modelCount: Array.isArray(raw.models) ? raw.models.length : num(raw.modelCount),
    /**
     * 「取上游声明的最大上下文窗口」这个偏好，**透到面板每一行**。
     *
     * 上游对同一个模型会声明多档窗口（实测国际版的 `deepseek-v4.1-flash` 是
     * `300000` / `1000000` 两档），而适配器只广告一档。后端只对
     * 「国际版槽位 + 设置可写」下发这个字段（见 providers/workbuddy/index.js 的
     * `maximumContextWindowField`），所以它的**存在与否**就是"这一行该不该显示
     * 那个开关"的完整答案，值就是"现在开着还是关着"。
     *
     * 为什么要透到面板行：它以前只藏在 workbuddy 设置卡片的 Context 页里，
     * 而面板才是用户管渠道的地方 —— 不搜就找不到。
     *
     * ⚠️ 这是**全局**偏好（settings 里只有一个键），不是每个槽位一份：
     * 在 workbuddy4 上点，workbuddy5 也跟着变。所以 tooltip 里写明了这点。
     */
    ...(typeof raw.useMaximumContextWindow === "boolean"
      ? { maximumContextWindow: raw.useMaximumContextWindow }
      : {}),
    // 面板要按渠道列模型做"禁用"配置；上限 200 条，避免把超大目录塞进浏览器。
    ...(Array.isArray(raw.models)
      ? {
          models: raw.models
            .slice(0, 200)
            .map((m) => ({
              id: String(m?.id ?? ""),
              name: String(m?.name ?? m?.id ?? ""),
              ...(modelRate(m) === undefined ? {} : { rate: modelRate(m) }),
            }))
            .filter((m) => m.id !== ""),
        }
      : {}),
    credits,
    ...(raw.creditsError === undefined && raw.quotaError === undefined
      ? {}
      : { creditsError: String(raw.creditsError ?? raw.quotaError).slice(0, 300) }),
    ...(creditsError === undefined ? {} : { creditsError }),
    checkin,
  };
}

export function normalizeClaim(channel, payload, transportError) {
  if (transportError !== undefined) {
    return {
      id: channel.id,
      displayName: channel.displayName,
      state: "failed",
      note: briefMessage(transportError),
    };
  }
  const base = { id: channel.id, displayName: channel.displayName };
  if (payload === undefined || typeof payload !== "object")
    return { ...base, state: "failed", note: "签到接口没有返回可解析的 JSON" };
  const note =
    typeof payload.message === "string" && payload.message !== "" ? briefMessage(payload.message) : undefined;
  switch (payload.state) {
    case "claimed":
      return { ...base, state: "claimed", ...(note === undefined ? {} : { note }) };
    case "already-claimed":
      return { ...base, state: "done" };
    case "manual-required":
      return {
        ...base,
        state: "manual",
        ...(note === undefined ? {} : { note }),
        ...(typeof payload.campaignUrl === "string" ? { campaignUrl: payload.campaignUrl } : {}),
      };
    case "unsupported":
      return { ...base, state: "unsupported", ...(note === undefined ? {} : { note }) };
    case "disabled":
      return { ...base, state: "unavailable", ...(note === undefined ? {} : { note }) };
    case "signed-out":
      return { ...base, state: "signed-out" };
    default:
      return {
        ...base,
        state: "failed",
        ...(note === undefined ? { note: `未知返回 ${JSON.stringify(payload.state)}` } : { note }),
      };
  }
}

//#endregion

//#region 扇出

function fetchRoute(path, { method = "GET", timeoutMs = FANOUT_TIMEOUT_MS, base = channelCall } = {}) {
  return base(path, method, timeoutMs);
}

/** 扇出一条渠道：拉状态（workbuddy 还要额外探一次签到看板）。 */
export async function probeChannel(channel, options = {}) {
  const base = options.base ?? channelCall;
  let raw;
  try {
    raw = await fetchRoute(channel.statusPath, { base });
  } catch (error) {
    return normalizeChannel(channel, undefined, undefined, error);
  }
  const adapter = KIND_ADAPTERS[channel.kind] ?? KIND_ADAPTERS.workbuddy;
  if (options.statusOnly) return normalizeChannel(channel, raw);
  let checkinDoc;
  const signedIn = raw?.status === "signed-in";
  if (
    options.autoCheckin === true &&
    !options.disabledChannels?.has(channel.id) &&
    adapter.autoClaim === true &&
    signedIn
  ) {
    // 自动签到：POST 领取（幂等）。这一趟同时把"今天签没签"带回来。
    try {
      checkinDoc = { claim: await fetchRoute(channel.checkinPath, { method: "POST", timeoutMs: 25000, base }) };
    } catch (error) {
      checkinDoc = { claim: { state: "failed", message: briefMessage(error) } };
    }
  } else if (adapter.probeCheckin === true && signedIn) {
    try {
      checkinDoc = await fetchRoute(channel.checkinPath, { base });
    } catch {
      /* 签到看板拿不到不影响这一行；checkin 会退化成 unknown */
    }
  }
  if (checkinDoc?.claim?.state === "claimed") {
    const before = raw;
    try {
      raw = await fetchRoute(channel.statusPath, { base });
    } catch {
      raw = { ...raw, credits: undefined, creditsError: "签到后余额刷新失败" };
    }
    const row = normalizeChannel(channel, raw, checkinDoc);
    const previous = normalizeChannel(channel, before);
    if (row.checkin?.state === "claimed" && (previous.account !== row.account ||
        !(row.credits?.value > previous.credits?.value))) {
      row.checkin = { state: "pending", note: "签到请求成功，刷新时未确认余额增加，请稍后核对账单" };
    }
    return row;
  }
  return normalizeChannel(channel, raw, checkinDoc);
}

/** 扇出所有渠道（并发，互不影响）。 */
export async function probeAll(channels = registryChannels(), options = {}) {
  const results = await mapChannels(channels, (channel) => probeChannel(channel, options));
  return results;
}

/** 汇总行：给 dock 按钮的角标用。 */
export function summarize(rows) {
  const summary = { total: rows.length, signedIn: 0, claimable: 0, done: 0, manual: 0, unsupported: 0, issues: 0 };
  for (const row of rows) {
    if (row.state === "signed-in") summary.signedIn += 1;
    else summary.issues += 1;
    const state = row.checkin?.state;
    if (state === "claimable" && !row.disabled) summary.claimable += 1;
    // `claimed`（**本次刚领到**，来自自动签到那一趟的 POST 返回）与 `done`（今天已领过）
    // 对用户是同一件事，都要算进「已签」。漏掉 claimed 的话，每天**第一次**签到的那一刻
    // 汇总会少一档（当天后续刷新才补上）—— 2026-09-27 发现并修掉。
    else if (state === "done" || state === "claimed") summary.done += 1;
    else if (state === "manual") summary.manual += 1;
    else if (state === "unsupported") summary.unsupported += 1;
  }
  return summary;
}

//#endregion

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

/**
 * 给一行渠道补上每个模型的 `disabled` 标记（面板据此渲染勾选框）。
 *
 * 这里也走 {@link hiddenMatcher}：渠道被整体禁用时，每个模型的勾选框都呈现
 * 「当前被隐藏（因为渠道关了）」，而不是各自按真实偏好显示 —— 但偏好本身没有
 * 被改写，启用后自动还原。
 */
export function decorateModels(row, disabledModels) {
  if (!Array.isArray(row.models)) return row;
  const mine = disabledModelsFor(row.provider);
  const isHidden = hiddenMatcher(mine);
  return {
    ...row,
    models: row.models.map((model) => ({ ...model, disabled: isHidden(model.id) })),
    disabledModels: [...mine],
  };
}

//#endregion

//#region 路由

/**
 * 注册 hub 的四类路由：状态、全部签到、单渠道签到、偏好读写。
 *
 * `prefs` 与 `settingsApi` 用 getter 传进来（而不是值），因为设置段是**可选注入**的：
 * settings 服务晚于 webServer 就绪是正常的，闭包必须在调用时再取。
 */
export function registerHubRoutes(ctx, deps) {
  const routes = [
    [
      "/plugins/dsh-connect/performance",
      async (req, res) => {
        if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
        if (req.method !== "GET") return writeJson(res, 405, { error: "method not allowed" });
        const hidden = new Set(deps.prefs().hiddenChannels);
        const enabled = new Set(registryChannels().map((c) => c.provider));
        return writeJson(res, 200, {
          rows: performanceSnapshot()
            .filter((r) => enabled.has(r.provider) && !hidden.has(r.provider))
            .map((r) => ({ ...r, mode: routingMode(r.provider) })),
        });
      },
    ],
    [
      HUB_STATUS_ROUTE,
      async (req, res) => {
        if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
        if (!["GET", "POST"].includes(req.method)) return writeJson(res, 405, { error: "method not allowed" });
        const prefsNow = deps.prefs();

        const auto = prefsNow.autoCheckin === true && req.method === "POST";
        const disabledChannels = new Set([...prefsNow.disabledChannels, ...prefsNow.hiddenChannels]);
        const rows = hideAll(
          await probeAll(
            hubChannels().filter((c) => !prefsNow.hiddenChannels.includes(c.id)),
            { autoCheckin: auto, disabledChannels, base: channelCall },
          ),
          prefsNow.hiddenChannels,
        )
          .map((row) => decorateModels(row, prefsNow.disabledModels))
          // 被禁用的渠道照常返回，只多一个标记 —— 面板据此把它画成灰色并给"启用"入口。
          // 它的模型此时已经全在 disabledModels 里，所以模型选择器里也不会出现。
          .map((row) => (disabledChannels.has(row.id) ? { ...row, disabled: true } : row));
        writeJson(res, 200, {
          channels: rows,
          summary: summarize(rows),
          preferences: deps.prefs(),
          fetchedAt: Date.now(),
        });
      },
    ],
    [
      HUB_CHECKIN_ROUTE,
      async (req, res) => {
        if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
        if (req.method !== "POST") return writeJson(res, 405, { error: "method not allowed" });
        const prefs = deps.prefs();
        const results = await claimAll(
          deps
            .channels()
            .filter((c) => !prefs.disabledChannels.includes(c.id) && !prefs.hiddenChannels.includes(c.id)),
          { base: channelCall },
        );
        writeJson(res, 200, { results, summary: summarizeClaims(results) });
      },
    ],
    [
      HUB_SETTINGS_ROUTE,
      async (req, res) => {
        if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
        if (req.method === "GET") return writeJson(res, 200, deps.prefs());
        if (req.method !== "POST") return writeJson(res, 405, { error: "method not allowed" });
        const settingsApi = deps.settingsApi();
        if (settingsApi === undefined || typeof settingsApi.update !== "function") {
          return writeJson(res, 503, { error: "settings-unavailable" });
        }
        let patch;
        try {
          patch = JSON.parse(await readBody(req));
        } catch {
          return writeJson(res, 400, { error: "bad-json" });
        }
        // 只接受自己 schema 里的键，其余一律丢弃 —— 免得把任意键写进 settings.yaml。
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
        if (Object.keys(safe).length === 0) return writeJson(res, 400, { error: "no-whitelisted-field" });
        try {
          await settingsApi.update(HUB_SETTINGS_NS, safe);
        } catch (error) {
          return writeJson(res, 500, { error: briefMessage(error) });
        }
        // 写完回读，让调用方拿到权威值（settings 的合并规则不在 hub 这边）。
        // `deps.prefs()` 每次都现读 describe()，所以这里天然是"写后权威值"；
        // 旧版用的 `settingsApi.section(ns)` 在 0.1.7-rc.2 已被移除。
        //
        // ⚠️ 窗口偏好改完**必须**通知宿主重列模型：provider 那边确实是惰性读
        // （catalog 每次 `current()` 现读 `hubPreferences.read()`），但宿主对
        // 各 provider 的模型列表有缓存，不广播就还是旧窗口 —— 面板行里显示新值、
        // 模型选择器里还是 300K，界面自相矛盾。
        const resolved = deps.prefs();
        if (typeof safe.useMaximumContextWindow === "boolean") {
          try {
            deps.onModelsChanged?.();
          } catch {
            /* 通知失败不影响写入结果 */
          }
        }
        writeJson(res, 200, resolved);
      },
    ],
    [
      HUB_MODELS_ROUTE,
      async (req, res) => {
        if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
        if (req.method === "GET") {
          const prefsNow = deps.prefs();
          const rows = hideAll(
            await probeAll(registryChannels(), { base: channelCall }),
            prefsNow.hiddenChannels,
          ).map((row) => decorateModels(row, prefsNow.disabledModels));
          writeJson(res, 200, {
            channels: rows.map((row) => ({
              id: row.id,
              provider: row.provider,
              displayName: row.displayName,
              state: row.state,
              models: Array.isArray(row.models) ? row.models : [],
              disabledModels: Array.isArray(row.disabledModels) ? row.disabledModels : [],
            })),
          });
          return;
        }
        if (req.method !== "POST") return writeJson(res, 405, { error: "method not allowed" });

        const settingsApi = deps.settingsApi();
        if (settingsApi === undefined || typeof settingsApi.update !== "function") {
          return writeJson(res, 503, { error: "settings-unavailable" });
        }
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return writeJson(res, 400, { error: "bad-json" });
        }
        const channel = typeof body?.channel === "string" ? body.channel : "";
        const model = typeof body?.model === "string" ? body.model : "";
        // ⚠️ 校验顺序是承重的：`all: true`（全选/全不选）**不带 model**，
        // 所以"必须有 model"这条必须放到 all 分支**之后**，
        // 否则全选请求会被 400 挡掉 —— 表现就是按钮像没反应。
        if (channel === "") return writeJson(res, 400, { error: "missing-channel" });
        // 只接受注册表里的 provider —— 免得把任意字符串写进设置。
        const knownChannels = registryChannels();
        if (!knownChannels.some((entry) => entry.provider === channel)) {
          return writeJson(res, 400, { error: "unknown-channel" });
        }
        const next = new Set(deps.prefs().disabledModels);

        // —— 全选 / 全不选：把该渠道的模型一次全设成同一个状态 ——
        if (body.all === true) {
          const target = knownChannels.find((item) => item.provider === channel);
          if (target === undefined) return writeJson(res, 400, { error: "unknown-channel" });
          const row = await probeChannel(target, { base: channelCall });
          const ids = Array.isArray(row.models) ? row.models.map((item) => item.id) : [];
          for (const item of [...next]) {
            if (item.startsWith(`${channel}/`)) next.delete(item);
          }
          if (body.disabled === true) for (const id of ids) next.add(`${channel}/${id}`);
          try {
            await settingsApi.update(HUB_SETTINGS_NS, { disabledModels: [...next].sort() });
          } catch (error) {
            return writeJson(res, 500, { error: briefMessage(error) });
          }
          try {
            deps.onModelsChanged?.();
          } catch {
            /* 通知失败不影响写入结果 */
          }
          return writeJson(res, 200, { disabledModels: deps.prefs().disabledModels, changed: ids.length });
        }

        if (model === "") return writeJson(res, 400, { error: "missing-model" });
        const entry = `${channel}/${model}`;
        if (body.disabled === true) next.add(entry);
        else next.delete(entry);
        try {
          await settingsApi.update(HUB_SETTINGS_NS, { disabledModels: [...next].sort() });
        } catch (error) {
          return writeJson(res, 500, { error: briefMessage(error) });
        }
        // 让宿主重新问各 provider 要模型列表（否则模型选择器还是旧的）。
        try {
          deps.onModelsChanged?.();
        } catch {
          /* 通知失败不影响写入结果 */
        }
        writeJson(res, 200, { disabledModels: deps.prefs().disabledModels });
      },
    ],
    [
      HUB_AUTH_ROUTE,
      async (req, res) => {
        if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
        if (req.method === "GET") {
          const channels = registryChannels();
          const targets = authTargets(channels);
          const configured = new Set(channels.filter(c => slotConfigured(c.id, targets)));
          const rows = await probeAll([...configured], {statusOnly:true});
          const disabled = new Set(deps.prefs().disabledChannels);
          const byProvider = new Map(rows.map((row) => [row.provider, row]));
          writeJson(res, 200, {
            channels: channels.map((channel) => {
              const target = targets[channel.id] ?? {};
              const row = byProvider.get(channel.provider);

              return {
                id: channel.id,
                provider: channel.provider,
                displayName: channel.displayName,
                kind: channel.kind,
                region: channel.region,
                state: row === undefined ? "unavailable" : row.state,
                account: row === undefined ? undefined : row.account,
                // Trae 用同一份凭据文件接两条产品线，认证页也必须看得出当前是哪个。
                product: row === undefined ? undefined : row.product,
                productLabel: row === undefined ? undefined : row.productLabel,
                source: target.source,
                targetPath: target.external ? "external (read only)" : target.source,
                hint: target.hint,
                writable: !target.external && typeof target.path === "string" && target.path !== "",
                /** 是否已有凭据 —— 认证页据此区分「已配置」与「空闲槽位（可添加）」。 */
                configured: configured.has(channel),
                disabled: disabled.has(channel.id),
                loginPath: channel.kind === "trae" && !target.external && row?.product !== "solo" ? HUB_AUTH_ROUTE : channel.kind === "workbuddy" && !target.external ? channel.statusPath.replace(/status$/, "login") : undefined,
              };
            }),
            /** 下一个空闲 workbuddy 槽位号，添加表单预填用。 */
            nextWorkbuddySlot: nextWorkbuddySlot(channels),
            /** 下一个空闲 trae 槽位号（槽位 1 是 `trae`，从 2 起算）。 */
            nextTraeSlot: nextTraeSlot(channels),

            exportHint: "仅使用经授权的本机账号文件。不要将凭据发到聊天中。",
          });
          return;
        }

        if (req.method !== "POST") return writeJson(res, 405, { error: "method not allowed" });

        let body;
        try {
          body = JSON.parse(await readBody(req, 144 * 1024));
        } catch {
          return writeJson(res, 400, { error: "bad-json" });
        }
        /**
         * 渠道管理动作：`create` / `update` / `disable` / `enable` / `delete`，
         * 与凭据写入共用本端点。
         *
         * ⚠️ **协议字段叫 `op` 而不是 `action`。** 实测（2026-09-25）`action` 是 DSH 的
         * **保留字段名**：请求体里只要带 `action`，整个请求就被 DSH 的中间件截走，
         * 回一个**空的 400**，永远到不了插件（同一条路由、同一份 handler，把字段换成
         * `op`/`kind`/`cmd`/`type` 都正常）。这类"字段名撞保留字"没有任何报错提示，
         * 只能靠对照实验发现。
         *
         * ⚠️ **不要再拆成独立路由。** 实测新增的一条路由在 DSH 里注册不生效：
         * 源码里在、用 mock ctx 调 `registerHubRoutes` 也在（能列出 7 条），
         * 但真实请求一律落到兜底 —— POST 回空的 400、GET 回 405；
         * 换路径名（`/channels` → `/channel-admin`）、换注册顺序都一样。
         * 合并进 `/auth` 既绕开它，语义上也更顺：`/auth` 本来就是"渠道凭据管理"。
         *
         * 禁用为什么是"把该渠道的模型全写进 disabledModels"：provider 的隐藏钩子
         * （`setExternalHidden`）只认**模型 id 列表**，它不知道"渠道"这个概念。
         * 复用已有的"全不选"能力即可立刻生效，不必改三个 provider。
         * `disabledChannels` 照样记着，用于面板显示"已禁用"，以及下次打开面板时纠偏。
         *
         * create / update 是**注册表**操作（`connect-channels.json`）：
         *   - create：新增一个 workbuddy 或 trae 槽位（两者都允许多实例）。
         *     注册表写入后面板立即可见、可粘贴凭据；provider 侧的路由与
         *     provider 注册要**重启 DSH** 才跟上 —— 响应里带 `restartRequired: true`，
         *     前端据此提示。凭据粘贴本身不依赖重启（store 轮询文件）。
         *   - update：改 displayName。面板即时生效；provider 的模型组名
         *     （adapter 注册时传入）下次启动跟上。
         *   - delete：删注册表条目 + 凭据文件 + 该渠道的禁用痕迹。
         */
        if(body?.op==="traeBrowser"){
          if(req.headers["x-hub-login"]!=="1")return writeJson(res,403,{ok:false});
          try{return writeJson(res,200,await browserLogin(body,authTargets,importAccount));}
          catch{return writeJson(res,400,{ok:false});}
        }
        const manageAction = typeof body?.op === "string" ? body.op : "";
        if (manageAction !== "") {
          // 不碰 settingsApi，所以放在它的 503 守卫之前；独立路由在 DSH 里注册不生效，
          // 与其他管理动作一样并进 /auth（见上面的踩坑注释）。
          if (manageAction === "refresh") {
            const channelId = typeof body?.channel === "string" ? body.channel : "";
            if (channelId === "") return writeJson(res, 400, { error: "missing-channel" });
            if (!registryChannels().some((channel) => channel.id === channelId)) {
              return writeJson(res, 400, { error: "unknown-channel" });
            }
            if (typeof deps.refreshChannel !== "function") {
              return writeJson(res, 503, { error: "refresh-unavailable" });
            }
            try {
              const result = await deps.refreshChannel(channelId);
              return writeJson(res, result?.ok === false ? 502 : 200, result);
            } catch (error) {
              return writeJson(res, 500, { error: briefMessage(error) });
            }
          }

          /**
           * ⚠️ `settingsApi` **必须在这里自己取一次**。
           *
           * 它不是模块级变量，而是各路由 handler 内 `const settingsApi = deps.settingsApi()` 的
           * 局部变量（`/settings` 与 `/models` 各取各的）。早先这里直接引用了它 ——
           * 每次请求都是 `ReferenceError: settingsApi is not defined`，被 DSH 兜住后回一个
           * **空的 400**。现象极具误导性：源码里路由明明注册了、mock 调用也正常，
           * 却像是"路由不存在"。
           */
          const settingsApi = deps.settingsApi();
          if (settingsApi === undefined) return writeJson(res, 503, { error: "settings-unavailable" });

          // —— create：注册表追加一个新渠道槽位 ——
          if (manageAction === "create") {
            const kind = typeof body?.kind === "string" ? body.kind.trim() : "";
            const id = typeof body?.id === "string" ? body.id.trim() : "";
            const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
            if (!Object.hasOwn(CHANNEL_KINDS, kind)) {
              return writeJson(res, 400, {
                error: "unknown-kind",
                message: `kind 只能是 ${Object.keys(CHANNEL_KINDS).join(" / ")}`,
              });
            }
            if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
              return writeJson(res, 400, {
                error: "bad-id",
                message: "id 须为小写字母开头，仅含小写字母/数字/连字符，≤32 位",
              });
            }

            if (kind === "trae" && !/^trae(?:[2-9]|[1-9]\d{1,2})?$/.test(id)) {
              // trae 多槽位：第一个槽位 id 为 `trae`，后续必须是 trae2 / trae3…
              // （`trae1` 不接受）。provider 路由与状态文件名按槽位号派生，
              // 形状不对会拿到一个永远装不上的实例。
              return writeJson(res, 400, {
                error: "bad-trae-id",
                message: "trae 渠道的 id 须为 trae（槽位 1）或 trae<N>（N≥2），如 trae2",
              });
            }
            const registry = readRegistry();
            if (registry.channels.some((entry) => entry.id === id)) {
              return writeJson(res, 409, { error: "duplicate-id", message: `渠道 id "${id}" 已存在` });
            }
            /**
             * workbuddy 的 region：`cn`（默认）或 `global`（WorkBuddy AI 国际版）。
             * 两个客户端是独立安装、协议相同，由这一条决定用哪个上游 host 与凭据 basename。
             * 只接受白名单值，其它一律按 cn 处理 —— 见 channel-registry.js 的 CHANNEL_REGIONS。
             */
            const rawRegion = typeof body?.region === "string" ? body.region.trim() : "";
            const region = kind === "workbuddy" && CHANNEL_REGIONS.includes(rawRegion) ? rawRegion : undefined;

            const followDesktop = false;
            if (kind === "workbuddy" && !/^workbuddy[1-9]\d{0,2}$/.test(id)) {
              // 变体路由 /plugins/dsh-workbuddy-connect/<N>/… 按 id 里的数字推导，
              // 不带数字或 0 开头的 workbuddy id 会拿到幽灵路由（与注册表读取侧
              // channel-registry.js normalizeEntry 的校验保持一致）。
              return writeJson(res, 400, {
                error: "bad-workbuddy-id",
                message: "workbuddy 渠道的 id 须形如 workbuddy<N>（N≥1），如 workbuddy4",
              });
            }
            // 新 id 尚未进入 authTargets，直接检查默认路径与环境覆盖路径。
            const credentialPaths = [join(authDir(), id + ".json")];

            if (kind === "workbuddy") {
              const override = process.env[`WORKBUDDY${id.slice(9)}_AUTH_FILE`]?.trim();
              if (override) credentialPaths.push(override);
              credentialPaths.push(join(resolveDshHome(), `.${id}-auth.json`));
            }
            if (credentialPaths.some((path) => existsSync(path))) {
              return writeJson(res, 409, {
                error: "stray-credential",
                message: `connect-auth/ 下已有 ${id} 的残留凭据文件；先删除它（或换一个 id），避免新槽位静默继承旧凭据`,
              });
            }
            const entry = {
              id,
              kind,
              displayName: displayName === "" ? id : displayName,
              ...(region === undefined ? {} : { region }),
              ...(followDesktop === undefined ? {} : { followDesktop }),
            };
            try {
              writeRegistry([...registry.channels, entry]);
            } catch (error) {
              return writeJson(res, 500, { error: briefMessage(error) });
            }
            return writeJson(res, 200, {
              created: channelOf(entry),
              registryPath: registryPath(),
              restartRequired: true,
              note: "槽位已加入注册表；面板立即可粘贴凭据，provider 路由重启 DSH 后生效。",
            });
          }

          // —— update：改 displayName ——
          if (manageAction === "update") {
            const wanted = typeof body?.channel === "string" ? body.channel : "";
            const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
            const registry = readRegistry();
            const entry = registry.channels.find((item) => item.id === wanted);
            if (entry === undefined) return writeJson(res, 400, { error: "unknown-channel" });
            if (displayName === "") return writeJson(res, 400, { error: "empty-display-name" });
            const next = registry.channels.map((item) => (item.id === wanted ? { ...item, displayName } : item));
            try {
              writeRegistry(next);
            } catch (error) {
              return writeJson(res, 500, { error: briefMessage(error) });
            }
            return writeJson(res, 200, {
              updated: channelOf({ ...entry, displayName }),
              registryPath: registryPath(),
              note: "已改名；面板即时生效，模型选择器里的渠道组名下次启动跟上。",
            });
          }

          const wanted = typeof body?.channel === "string" ? body.channel : "";
          const managed = readRegistry()
            .channels.map((entry) => channelOf(entry))
            .find((item) => item?.id === wanted);
          if (managed === undefined) return writeJson(res, 400, { error: "unknown-channel" });
          const prefs = deps.prefs();
          /**
           * **禁用/启用渠道不能动 `disabledModels`**（2026-10-08 修）。
           *
           * 旧实现禁用时把该渠道当前全部模型逐个写进 `disabledModels`、启用时
           * 再把该 provider 的条目全删 —— 那是覆盖式写入，会把用户**逐个勾掉的
           * 长期偏好**一起抹掉，于是"重新启用后所有模型又都勾上了，没有记忆"。
           *
           * 现在只动 `disabledChannels` 这一个集合；整渠道隐藏是在
           * `disabledModelsFor()` 读取时用哨兵叠加的（见 shared/hidden.js），
           * 偏好文件里用户的勾选原样保留。
           */
          const commit = async (disabledChannels) => {
            try {
              await settingsApi.update(HUB_SETTINGS_NS, {
                disabledModels: prefs.disabledModels,
                disabledChannels,
              });
            } catch (error) {
              writeJson(res, 500, { error: briefMessage(error) });
              return false;
            }
            // 让宿主重新问各 provider 要模型列表，否则模型选择器还是旧的。
            try {
              deps.onModelsChanged?.();
            } catch {
              /* 通知失败不影响写入结果 */
            }
            return true;
          };
          const snapshot = () => ({
            disabledChannels: deps.prefs().disabledChannels,
            disabledModels: deps.prefs().disabledModels,
          });

          if (manageAction === "delete") {
            if (!invalidateLogin(managed.id)) return writeJson(res, 409, { error: "login-in-progress" });
            let removedPaths;
            try {
              const next = readRegistry().channels.filter((entry) => entry.id !== managed.id);
              const currentTargets = authTargets();
              const owned = candidatePaths(managed.id, currentTargets).filter(
                (p) => !currentTargets[managed.id]?.external || p !== currentTargets[managed.id].path,
              );
              removedPaths = removeSlot(owned, () => writeRegistry(next));
            } catch (error) {
              return writeJson(res, 500, { error: briefMessage(error) });
            }

            /**
             * 删除渠道时**可以**清掉该 provider 的模型偏好 —— 与禁用不同，渠道整个
             * 没了，那些 `<provider>/<model>` 条目就是无主的孤儿，留着只会让
             * `disabledModels` 越来越长。这里直接构造提交（不走 disable/enable 的
             * commit，因为要带清理后的列表）。
             */
            const keptModels = prefs.disabledModels.filter((entry) => !entry.startsWith(`${managed.provider}/`));
            try {
              await settingsApi.update(HUB_SETTINGS_NS, {
                disabledModels: keptModels,
                disabledChannels: prefs.disabledChannels.filter((id) => id !== managed.id),
              });
            } catch (error) {
              return writeJson(res, 500, { error: "渠道已删除，但偏好清理失败，请重启", restartRequired: true });
            }
            try {
              deps.onModelsChanged?.();
            } catch {
              /* 通知失败不影响写入结果 */
            }
            return writeJson(res, 200, {
              removed: removedPaths,
              registryPath: registryPath(),
              restartRequired: true,
              ...snapshot(),
            });
          }

          if (manageAction === "disable") {
            // 只动渠道集合（见上方 commit 注释）；模型级偏好原样保留。
            if (!(await commit([...new Set([...prefs.disabledChannels, managed.id])]))) return;
            return writeJson(res, 200, { ...snapshot() });
          }

          if (manageAction === "enable") {
            // 只移除渠道标记；之前被用户逐模型勾掉的条目保持不动。
            if (!(await commit(prefs.disabledChannels.filter((id) => id !== managed.id)))) return;
            return writeJson(res, 200, snapshot());
          }

          return writeJson(res, 400, { error: "unknown-action" });
        }

        const channel = typeof body?.channel === "string" ? body.channel : "";
        const secret = typeof body?.secret === "string" ? body.secret : "";
        return writeJson(res, ...importAccount(channel, secret));
      },
    ],
  ];

  /**
   * 单渠道签到：`/checkin/<id>`。
   *
   * 原实现为**启动瞬间**的 `deps.channels()`（= 那一刻已有凭据的槽位）逐条注册
   * exact 路由。于是「先建槽位 → 重启 → 再扫码」这个标准流程里，新槽位在启动时
   * 还没有凭据、拿不到自己的 checkin 路由 —— 等它扫码登录成功，面板那一行的
   * 「签到」按钮就一直 405，而「一键签到」走的是每次现算的 claimAll，所以
   * 表现为"总签到说领了、单点没反应"。
   *
   * 这里改成**一条 prefix 路由 + 运行时查注册表**：webServer 只支持
   * `exact`/`prefix` 两种（没有 `:id` 参数路由），所以用 prefix 吃掉整段前缀、
   * 在 handler 里解析 id。路由表因此与注册表解耦：槽位在任何时刻出现都能签，
   * 既不用为它重启，也不需要启动时就知道有哪些 id。未配置的槽位点下去会如实回
   * `signed-out`（与 status 路由一致），不再有幽灵 405。
   */
  routes.push([
    {
      kind: "prefix",
      path: HUB_CHECKIN_ROUTE,
    },
    async (req, res) => {
      if (!loopbackRequest(req)) return writeJson(res, 403, { error: "request-not-trusted" });
      if (req.method !== "POST") return writeJson(res, 405, { error: "method not allowed" });
      let id = "";
      try {
        id = decodeURIComponent(
          new URL(req.url ?? "/", "http://127.0.0.1").pathname.slice(`${HUB_CHECKIN_ROUTE}/`.length),
        );
      } catch {
        id = "";
      }
      if (deps.prefs().disabledChannels.includes(id) || deps.prefs().hiddenChannels.includes(id))
        return writeJson(res, 409, { error: "disabled-channel" });
      const channel = id === "" ? undefined : registryChannels().find((entry) => entry.id === id);
      if (channel === undefined) return writeJson(res, 404, { error: "unknown-channel", id });
      writeJson(res, 200, await claimOne(channel, { base: channelCall }));
    },
  ]);

  for (const [route, handler] of routes) {
    // 路由既可以写成 `${path}`（默认 exact），也可以写成 `{kind, path}`。
    const spec = typeof route === "string" ? { kind: "exact", path: route } : route;
    ctx.effect(() => {
      const dispose = ctx.webServer.register({ kind: spec.kind, path: spec.path, handler });
      return () => {
        dispose();
      };
    }, `dsh-connect: ${spec.path}`);
  }
}

/** 请求体读取：只用于 POST /settings，加个长度上限免得被灌。 */
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("aborted", () => reject(new Error("request aborted")));
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function hideAll(rows, hidden) {
  if (!Array.isArray(hidden) || hidden.length === 0) return rows;
  return rows.filter((row) => !hidden.includes(row.id));
}

/** 并发签掉一条渠道；**永不抛**，失败也变成一条结果。 */
export async function claimOne(channel, options = {}) {
  const base = options.base ?? channelCall;
  try {
    const payload = await fetchRoute(channel.checkinPath, { method: "POST", timeoutMs: 25000, base });
    return normalizeClaim(channel, payload);
  } catch (error) {
    return normalizeClaim(channel, undefined, error);
  }
}

/** 并发签掉所有渠道（部分失败不影响其他）。 */
export async function claimAll(channels = hubChannels(), options = {}) {
  const base = options.base ?? channelCall;
  return mapChannels(channels, (channel) => claimOne(channel, { base }));
}

/** 签到汇总：给"一键签到"的按钮文案用。 */
export function summarizeClaims(results) {
  const summary = {
    total: results.length,
    claimed: 0,
    done: 0,
    manual: 0,
    unsupported: 0,
    failed: 0,
    unavailable: 0,
  };
  for (const row of results) {
    if (row.state === "claimed") summary.claimed += 1;
    else if (row.state === "done") summary.done += 1;
    else if (row.state === "manual") summary.manual += 1;
    else if (row.state === "unsupported") summary.unsupported += 1;
    else if (row.state === "unavailable" || row.state === "signed-out") summary.unavailable += 1;
    else summary.failed += 1;
  }
  return summary;
}

//#endregion

//#region 面板入口

/**
 * 把面板挂到宿主 ctx 上（由 lib/index.js 的编排调用，**不再自己是一个 cordis 插件**）。
 *
 * 无硬依赖：webServer / settings 都用可选注入，缺哪个就少一半能力。
 */
export function registerPanel(ctx, config) {
  let stopped = false;
  let settingsApi;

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
      return unwrapConfig(config) ?? {};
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

  // provider 侧（`disabledModelsFor` / `hubChannels`）读的就是这个活值。
  // 在**这里**（而不是等 settings 注入）就赋上，这样即使 settings 一直不来、
  // 或插件正在热重载，面板偏好也照样是活的。
  livePrefs = () => resolvePrefs(source());

  const deps = {
    prefs,
    /**
     * 用于签到与单渠道路由注册：**已配置**的槽位（空槽位不参与），
     * 但**包含被隐藏的渠道** —— 隐藏只是"面板里不显示"。
     * `/status` 自己会用 `hideAll` 再滤一次，所以两处口径不冲突。
     */
    channels: () => hubChannels({ includeHidden: true }),
    settingsApi: () => settingsApi,
    /** 由编排层注入：模型禁用列表变化后，通知宿主刷新各 provider 的模型列表。 */
    onModelsChanged: typeof config?.onModelsChanged === "function" ? config.onModelsChanged : undefined,

    refreshChannel: typeof config?.refreshChannel === "function" ? config.refreshChannel : undefined,
  };

  ctx.inject(["webServer"], (webCtx) => {
    if (stopped) return;
    try {
      registerHubRoutes(webCtx, deps);
      ctx.logger?.info?.(`dsh-connect: 面板路由已挂载（注册表渠道 ${registryChannels().length} 条）`);
    } catch (error) {
      ctx.logger?.warn?.("dsh-connect: 面板路由注册失败（面板不可用，各渠道不受影响）", error);
    }
  });

  ctx.inject(["settings"], (settingsCtx) => {
    if (stopped) return;
    // 0.1.7-rc.2：`installSection` / `section` 已从 settings 服务移除。
    // 新模型下"本插件的偏好"就是 `Config`（= HUB_SECTION，字段带 volatile）本身，
    // 所以不再"安装一个设置段" —— 这里只需要**写**入通道：
    //   写 → update(ns, patch)（签名与旧版一致，调用点不用动）
    //   读 → 主路径是 ownConfig()，见上面的说明。
    const svc = settingsCtx.settings;
    if (typeof svc?.update !== "function") {
      ctx.logger?.warn?.("dsh-connect: 宿主 settings 无 update，偏好项不可改（面板其余功能正常）");
      return;
    }
    settingsApi = svc;
    // provider 侧（workbuddy 的窗口档位偏好）借这条已经修好的写缝落盘。
    hubPreferences.write = async (patch) => {
      await svc.update(HUB_SETTINGS_NS, patch);
      return resolvePrefs(source());
    };
  });

  ctx.effect(() => () => {
    stopped = true;
  });
}

//#endregion
