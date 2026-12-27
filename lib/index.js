// Register each provider independently. Never import desktop secrets on refresh.
import * as workbuddy from "./providers/workbuddy/index.js";
import * as trae from "./providers/trae/index.js";
import { registerPanel, disabledModelsFor, hubPreferences, HUB_SECTION } from "./panel.js";
import { readRegistry, traeSlotOf } from "./channel-registry.js";
/** cordis 插件名，必须与 cordis.patch.yml 里的 `- id:` 逐字一致。 */
export const name = "dsh-connect";

/**
 * 本插件的配置 schema（= 面板偏好段）。
 *
 * ## 为什么必须导出它
 *
 * DSH 0.1.7-rc.2 把 `ctx.settings` 从 `SettingsProvider`（插件用
 * `register(ns, schema, {base})` **自建**一个设置命名空间）换成了 `SettingsForms`
 * ——**插件自己导出的 `Config` 就是那张设置表单**：`describe()` 按 profile 条目
 * 遍历，`entry.fiber.runtime.Config` 就是该条目的 schema，且只有带 `.volatile()`
 * 的字段算「可编辑」。
 *
 * 所以这里不导出 `Config`，就会：
 *   - `update('dsh-connect', …)` → `No configurable plugin entry "dsh-connect"`；
 *   - 设置页看不到本插件的卡片；
 *   - 面板的 `/settings`、`/models` 写入全 503。
 *
 * 命名空间（= profile 条目 id）就是 `name`（`dsh-connect`），与
 * panel.js 的 `HUB_SETTINGS_NS` 逐字一致 —— 这两处必须同源，改一处即改两处。
 */
export const Config = HUB_SECTION;

export const inject = ["llm"];

/** 渠道清单：`[标签, 子模块]`。加载顺序即此顺序（互不依赖，只是日志顺序）。 */
const PROVIDERS = [
  ["workbuddy", workbuddy],
  ["trae", trae],
];

export function apply(ctx, config) {
  // —— 0) 渠道注册表快照 ——
  // provider 拓扑（变体表、路由、provider id）在模块加载时已按注册表生成；
  // 这里只打一条日志，把"本次启动装载了哪些渠道"留在 dsh 日志里，方便核对
  // 面板即时视图（registryChannels）与 provider 实际拓扑的差异。
  const registry = readRegistry();
  if (registry.readOnly)
    throw new Error("无法读取渠道注册表，请检查 connect-channels.json 的版本、编号及重复项。");
  ctx.logger?.info?.(
    `dsh-connect: 注册表装载 ${registry.channels.length} 条渠道（${registry.explicit ? "显式" : "默认+孤儿收纳"}）：${registry.channels.map((entry) => entry.id).join(", ")}`,
  );

  // —— 0.5) 先注入"禁用模型"钩子 ——
  // 必须在渠道 apply 之前：它们在 apply 时就会构建首次模型列表。
  for (const [label, mod] of PROVIDERS) {
    if (typeof mod.setExternalHidden !== "function") {
      ctx.logger?.warn?.(`dsh-connect: ${label} 子模块没有 setExternalHidden，禁用模型对它不生效`);
      continue;
    }
    try {
      mod.setExternalHidden(disabledModelsFor);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-connect: ${label} 注入禁用模型钩子失败`, error);
    }
  }

  // —— 0.6) 再注入"面板偏好"读写通道 ——
  // 传给子模块的是 `hubPreferences` **对象本身**（不是它当前的字段值）：
  // 面板的 `write` 要等它自己的 `ctx.inject(["settings"])` 跑完才有值，必须现取。
  trae.setPreferences(hubPreferences);
  if (typeof workbuddy.setPreferences === "function") {
    try {
      workbuddy.setPreferences(hubPreferences);
    } catch (error) {
      ctx.logger?.warn?.("dsh-connect: 注入面板偏好钩子失败（国际版窗口档位偏好将取默认值）", error);
    }
  }

  // 偏好走面板设置段 + 上面的 hubPreferences 钩子），传 {} 即取各自的内置默认值。
  const handles = new Map();
  for (const [label, mod] of PROVIDERS) {
    /**
     * trae 支持多槽位：注册表里每一条 trae 渠道各 apply 一个独立实例
     * （provider id / 回环 shim / 状态文件 / 状态路由 / 凭据文件全部按槽位派生）。
     * 槽位 1（`trae`）的派生值与单例时代逐字一致。
     */
    if (label === "trae") {
      for (const entry of registry.channels.filter((item) => item.kind === "trae")) {
        try {
          if (typeof mod.apply !== "function") throw new Error("子模块没有导出 apply");
          handles.set(entry.id, mod.apply(ctx, traeSlotOf(entry)));
        } catch (error) {
          ctx.logger?.error?.(`dsh-connect: trae 槽位 ${entry.id} 加载失败（其余渠道与面板不受影响）`, error);
        }
      }
      continue;
    }
    if (!registry.channels.some((entry) => entry.kind === label)) continue;
    try {
      if (typeof mod.apply !== "function") throw new Error("子模块没有导出 apply");
      handles.set(label, mod.apply(ctx, {}));
    } catch (error) {
      ctx.logger?.error?.(`dsh-connect: ${label} 渠道加载失败（其余渠道与面板不受影响）`, error);
    }
  }

  // Refresh only the mounted account and preserve other slots.
  const refreshChannel = async (channelId) => {
    const entry = registry.channels.find((item) => item.id === channelId);
    if (!entry) return { ok: false, error: "未知渠道" };
    const adapter = handles.get(entry.kind === "trae" ? entry.id : "workbuddy");
    if (!adapter?.forceRefresh) return { ok: false, error: "渠道未加载，请重启 DSH" };
    const diff = await adapter.forceRefresh(channelId);
    if (diff?.signedOut) return { ok: false, error: "请先登录该账号" };
    if (diff?.error === "catalog-unavailable") {
      const reason = { auth: "请重新登录", limited: "请求受限，请稍后重试", network: "网络异常或超时", format: "目录为空或格式异常" };
      return { ok: false, error: (reason[diff.issue] ?? "上游目录获取失败") + "，保留当前列表" };
    }
    if (diff == null || diff.notFound || diff.notReady || diff.error)
      return { ok: false, error: "渠道暂时无法刷新" };
    return { ok: true, ...diff };
  };

  // —— 2) 面板与聚合（渠道表 / 状态归一化 / 一键签到 / 偏好 / 禁用模型）——
  try {
    registerPanel(ctx, {
      // 先摊开 profile 里的配置，再压上我们自己的回调（避免被 config 里的同名键盖掉）。
      //
      // ⚠️ 这个展开是**有意为之且必须保留**：`config` 里标了 `.volatile()` 的字段是
      // **引用对象**（不是快照），展开后仍是同一个引用 —— panel.js 靠 `config.<字段>.get()`
      // 现读现值，从而免疫"写入 → profile patch 变更 → 本插件热重载"的窗口。
      // 千万不要改成 `structuredClone`/`JSON.parse(JSON.stringify(...))` 之类，
      // 那会把引用拍平成快照，偏好就会变成"改了不生效 / 重载后回退"。
      ...(config ?? {}),
      // 模型列表变了要让宿主重新问各 provider 要列表，否则模型选择器里还是旧的。
      // 与 workbuddy 改可见性时的做法一致：发一次 adapters-updated。
      onModelsChanged: () => {
        try {
          ctx.emit("llm/adapters-updated");
        } catch (error) {
          ctx.logger?.warn?.("dsh-connect: 广播模型列表更新失败（重启后生效）", error);
        }
      },
      // 面板「更新模型」：按渠道重抓目录（Trae 重读本地目录），返回前后差异。
      refreshChannel,
    });
  } catch (error) {
    ctx.logger?.warn?.("dsh-connect: 面板加载失败（各渠道不受影响）", error);
  }
}
