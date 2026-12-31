// One registration for shared providers, one per channel for providers with slot options.
export function mountProviders(ctx, channels, providers, { preferences, hidden }) {
  const handles = new Map();
  for (const { kind, provider, slot } of providers) {
    const entries = channels.filter(entry => entry.kind === kind);
    if (!entries.length) continue;
    try {
      provider.setExternalHidden?.(hidden);
      provider.setPreferences?.(preferences);
    } catch (error) {
      ctx.logger?.error?.("dsh-connect: " + kind + " 偏好注入失败", error);
      continue;
    }
    for (const group of slot ? entries.map(entry => [entry]) : [entries]) {
      try {
        const handle = provider.apply(ctx, slot ? slot(group[0]) : {});
        for (const entry of group) handles.set(entry.id, handle);
      } catch (error) {
        ctx.logger?.error?.("dsh-connect: " + group[0].id + " 加载失败", error);
      }
    }
  }
  // Refresh only the mounted account and preserve other slots.
  const refreshChannel = async (channelId) => {
    const entry = channels.find((item) => item.id === channelId);
    if (!entry) return { ok: false, error: "未知渠道" };
    const adapter = handles.get(channelId);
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

  return refreshChannel;
}
