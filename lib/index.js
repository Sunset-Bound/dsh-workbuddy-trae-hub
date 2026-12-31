// Register each provider independently. Never import desktop secrets on refresh.
import * as workbuddy from "./providers/workbuddy/index.js";
import * as trae from "./providers/trae/index.js";
import { registerPanel } from "./panel.js";
import { mountProviders } from "./provider-runtime.js";
import { bindPreferences, HUB_SETTINGS_NS, disabledModelsFor, hubPreferences, HUB_SECTION } from "./preferences.js";
import { readRegistry, traeSlotOf } from "./channel-registry.js";
/** cordis 插件名，必须与 cordis.patch.yml 里的 `- id:` 逐字一致。 */
export const name = HUB_SETTINGS_NS;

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
 * preferences.js 的 `HUB_SETTINGS_NS` 逐字一致 —— 这两处必须同源，改一处即改两处。
 */
export const Config = HUB_SECTION;

export const inject = ["llm"];

const providers = [
  { kind: "workbuddy", provider: workbuddy },
  { kind: "trae", provider: trae, slot: traeSlotOf },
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

  const preferences = bindPreferences(ctx, config);
  const refreshChannel = mountProviders(ctx, registry.channels, providers, {
    preferences: hubPreferences, hidden: disabledModelsFor,
  });

  // —— 2) 面板与聚合（渠道表 / 状态归一化 / 一键签到 / 偏好 / 禁用模型）——
  try {
    registerPanel(ctx, {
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
    }, preferences);
  } catch (error) {
    ctx.logger?.warn?.("dsh-connect: 面板加载失败（各渠道不受影响）", error);
  }
}
