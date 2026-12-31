import { briefMessage } from "./shared/http.js";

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

function workbuddyCredits(doc) {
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

function traeCredits(doc) {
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

function claimState(checkinDoc) {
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
}

function workbuddyCheckin(doc, checkinDoc) {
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

function traeCheckin(doc) {
  const checkin = doc.checkin;
  if (doc.checkinError !== undefined) return { state: "failed", note: String(doc.checkinError).slice(0, 300) };
  if (checkin === undefined || checkin === null) return { state: "unknown" };
  if (checkin.enable === false) return { state: "unsupported", note: "Trae 当前未开放签到" };
  if (checkin.checkedIn === true) return { state: "done" };
  if (checkin.didCheckedIn === true)
    return { state: "claimable", note: "本设备今日已签，当前账号未确认到账" };
  return { state: "claimable", ...(checkin.credits === undefined ? {} : { reward: num(checkin.credits) }) };
}

export const KIND_ADAPTERS = {
  workbuddy: {
    probeCheckin: true, autoClaim: true, account: raw => raw.nickname,
    creditsOf: workbuddyCredits, checkinOf: workbuddyCheckin,
  },
  trae: {
    probeCheckin: false, autoClaim: true,
    account: raw => typeof raw.account === "string" && raw.account !== "" ? raw.account : raw.email,
    creditsOf: traeCredits, checkinOf: traeCheckin,
  },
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
  const account = adapter.account(raw);

  let credits;
  let creditsError;
  try {
    credits = adapter.creditsOf(raw);
  } catch (error) {
    creditsError = briefMessage(error);
  }

  let checkin;
  try {
    checkin = claimState(checkinDoc) ?? adapter.checkinOf(raw, checkinDoc);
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
