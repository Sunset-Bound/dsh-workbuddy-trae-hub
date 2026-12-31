import { disabledModelsFor, preferencePatch, bindPreferences, hubPreferences, HUB_SETTINGS_NS } from "./preferences.js";
export { HUB_SETTINGS_NS, HUB_SECTION, HUB_DEFAULTS, readHubSection, resolvePrefs, hubPreferences, disabledModelsFor } from "./preferences.js";
import { KIND_ADAPTERS, normalizeChannel, normalizeClaim } from "./channel-status.js";
export { maskAccount, normalizeChannel, normalizeClaim } from "./channel-status.js";
import {browserLogin} from "./trae-browser.js";
import {authTargets, authDir, candidatePaths, slotConfigured, importAccount} from "./accounts.js";
export {slotConfigured};
import { invalidateLogin } from "./providers/workbuddy/login.js";
import { performanceSnapshot } from "./shared/performance.js";
import { routingMode } from "./shared/routing.js";
import { channelCall, mapChannels } from "./shared/channel-call.js";
import { removeSlot } from "./shared/storage.js";
import { briefMessage, loopbackRequest, writeJson } from "./shared/http.js";
import { hiddenMatcher } from "./shared/hidden.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
  const prefs = hubPreferences.read();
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
  // Serialize read-modify-write operations across open panels.
  let modelWrites = Promise.resolve();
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
        const safe = preferencePatch(patch);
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
        let changes;
        const all = body.all === true;
        if (body.changes !== undefined) {
          changes = body.changes;
          if (all || body.model !== undefined || !Array.isArray(changes) ||
              !changes.length || changes.length > 200 ||
              changes.some(m => typeof m?.id !== "string" || !m.id.trim() ||
                m.id.includes("\0") || typeof m.disabled !== "boolean") ||
              new Set(changes.map(m => m.id)).size !== changes.length) {
            return writeJson(res, 400, { error: "invalid-model-changes" });
          }
        } else if (all) {
          const target = knownChannels.find(item => item.provider === channel);
          const row = await probeChannel(target, { base: channelCall });
          changes = (row.models ?? []).map(m => ({ id: m.id, disabled: body.disabled === true }));
        } else {
          if (!model) return writeJson(res, 400, { error: "missing-model" });
          changes = [{ id: model, disabled: body.disabled === true }];
        }
        const write = modelWrites.then(async () => {
          const next = new Set(deps.prefs().disabledModels);
          if (all) for (const id of next) if (id.startsWith(channel + "/")) next.delete(id);
          for (const item of changes) {
            const entry = channel + "/" + item.id;
            if (item.disabled) next.add(entry);
            else next.delete(entry);
          }
          await settingsApi.update(HUB_SETTINGS_NS, { disabledModels: [...next].sort() });
        });
        modelWrites = write.catch(() => {});
        try {
          await write;
        } catch (error) {
          return writeJson(res, 500, { error: briefMessage(error) });
        }
        // 让宿主重新问各 provider 要模型列表（否则模型选择器还是旧的）。
        try {
          deps.onModelsChanged?.();
        } catch {
          /* 通知失败不影响写入结果 */
        }
        writeJson(res, 200, { disabledModels: deps.prefs().disabledModels, changed: changes.length });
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
export function registerPanel(ctx, config, preferences = bindPreferences(ctx, config)) {
  let stopped = false;
  const deps = {
    ...preferences,
    /**
     * 用于签到与单渠道路由注册：**已配置**的槽位（空槽位不参与），
     * 但**包含被隐藏的渠道** —— 隐藏只是"面板里不显示"。
     * `/status` 自己会用 `hideAll` 再滤一次，所以两处口径不冲突。
     */
    channels: () => hubChannels({ includeHidden: true }),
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

  ctx.effect(() => () => {
    stopped = true;
  });
}

//#endregion
