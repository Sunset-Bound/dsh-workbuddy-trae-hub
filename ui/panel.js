import { createAccounts } from "./accounts.js";
import { createPerformanceView } from "./performance.js";
import { messages } from "./editor.js";
// Use viewport coordinates because the panel is portalled to document.body.
export function panelPlacement(rect, width, height) {
  const panelWidth = Math.min(560, Math.max(0, width - 32));
  const maxHeight = Math.max(0, Math.min(640, height * 0.68, height - 16));
  return {
    left: Math.max(8, Math.min(rect.right + 10, width - panelWidth - 12)),
    bottom: Math.max(8, Math.min(height - rect.bottom, height - maxHeight - 8)),
    maxHeight,
    width: panelWidth,
  };
}

export function panel(require) {
  const react = require("react");
  /** `createPortal` 在 react-dom 上，不在 react 上 —— 写成 react.createPortal 是 undefined。 */
  const reactDom = require("react-dom");

  //#region 常量

  /** 与宿主侧 index.js 的字面量必须逐字一致。 */
  const STATUS_PATH = "/plugins/dsh-connect/status";
  const CHECKIN_PATH = "/plugins/dsh-connect/checkin";
  const SETTINGS_PATH = "/plugins/dsh-connect/settings";
  const MODELS_PATH = "/plugins/dsh-connect/models";
  const AUTH_PATH = "/plugins/dsh-connect/auth";
  /** 渠道管理动作的协议字段名（不能用 `action`，见下）。 */


  /** 弹窗打开时的刷新间隔。面板关着时**不轮询** —— 一次扇出会打 5 个上游额度接口。 */
  const OPEN_REFRESH_MS = 120000;
  /** 焦点/可见性抖动的保护间隔。 */
  const MIN_GAP_MS = 15000;

  const CHECKIN_STATES = {
    busy: { key: "checkinBusy", tone: "muted" },
    claimable: { key: "checkinClaim", tone: "action" },
    pending: { key: "balanceUnconfirmed", tone: "warn" },
    claimed: { key: "checkinClaimed", tone: "ok" },
    done: { key: "checkinDone", tone: "ok" },
    manual: { key: "checkinManual", tone: "warn" },
    /**
     * 渠道**明确**不支持签到（企业版账号、活动未开放）—— 与 `unavailable`
     * （现在问不到，重试可能就好）分开：这一态不给动作入口，只给一个灰色说明。
     */
    unsupported: { key: "checkinUnsupported", tone: "muted" },
    unavailable: { key: "checkinUnavailable", tone: "muted" },
    "signed-out": { key: "checkinNone", tone: "muted" },
    unknown: { key: "checkinUnknown", tone: "muted" },
    failed: { key: "checkinRetry", tone: "error" },
  };

  //#endregion

  //#region 样式

  /**
   * 侧栏条目的样式表。
   *
   * 侧栏里已有的条目（用量统计 / 上下文洞察 / 设置）都是「图标 + 文字」的整行
   * 无边框行，hover 只换一层底色 —— 这里照抄宿主菜单项的语言：`gap: 8px`、
   * `padding: 7px 10px`、`border-radius: 8px`、hover 用 `-interactive-bg-hover`；
   * 「可签 N」用宿主 tag 的 warning 配色（12% 底色 + warn 前景）。
   *
   * 内联样式写不了 `:hover` / `:focus-visible`，所以这一块走 <style>，
   * 布局之外的东西仍按本文件惯例内联。
   */
  const HUB_CSS = [
    ".dshc-side{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;padding:7px 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:var(--dsh-content-font-size-secondary, 13px);line-height:18px;text-align:left;cursor:pointer;transition:background .12s ease,color .12s ease}",
    ".dshc-side:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
    ".dshc-side:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}",
    ".dshc-side__ico{display:inline-flex;flex:none;align-items:center;justify-content:center;width:16px;height:16px;color:inherit}",
    ".dshc-side__ico svg{width:16px;height:16px}",
    ".dshc-side__label{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}",
    ".dshc-side__tag{flex:none;padding:1px 8px;border-radius:999px;font-size:11px;line-height:17px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)}",
    ".dshc-side__count{flex:none;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}",
    ".dshc-side--rail{position:relative;justify-content:center;padding:7px 0}",
    ".dshc-side--rail .dshc-side__label,.dshc-side--rail .dshc-side__tag,.dshc-side--rail .dshc-side__count{display:none}",
    ".dshc-side__badge{position:absolute;top:4px;right:calc(50% - 10px);width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary)}",
  ].join("");

  /**
   * 注入侧栏样式：`<style>` 放 head，不参与条目 diff。
   * 判据是 DOM 里有没有该节点，不用模块标记——节点被清掉时标记仍是 true，
   * 样式就再也补不回来（图标随之铺开、间距消失）。
   */
  function ensureHubStyle() {
    if (typeof document === "undefined" || document.head === undefined) return;
    if (document.head.querySelector('style[data-dsh-connect="sidebar-entry"]') !== null) return;
    const node = document.createElement("style");
    node.setAttribute("data-dsh-connect", "sidebar-entry");
    node.textContent = HUB_CSS;
    document.head.appendChild(node);
  }

  /**
   * 侧栏图标：中心节点 + 三个卫星 —— 一个"渠道汇聚"的记号，跟随文字色。
   * `width`/`height` 写在 SVG 上：只给 viewBox 的话，样式一旦没生效就会铺开。
   */
  const HUB_ICON = react.createElement(
    "svg",
    {
      width: "16",
      height: "16",
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.3,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
    },
    react.createElement("circle", { cx: "8", cy: "8", r: "2.1" }),
    react.createElement("circle", { cx: "8", cy: "2.9", r: "1.5" }),
    react.createElement("circle", { cx: "3.6", cy: "12.1", r: "1.5" }),
    react.createElement("circle", { cx: "12.4", cy: "12.1", r: "1.5" }),
    react.createElement("path", { d: "M8 4.4v1.5M6.4 9.6 4.6 10.9M9.6 9.6l1.8 1.3" }),
  );

  const S = {
    scrim: { position: "fixed", inset: 0, zIndex: 9998, background: "transparent" },
    /**
     * 弹窗骨架：竖向三段 —— **头部固定 / 内容滚动 / 底部固定**。
     *
     * 这是这次布局调整的要点：改之前所有东西（标题、摘要、五行渠道、一键签到、
     * 认证区、偏好区）堆在一个滚动体里，渠道一多就得滚到底才能按"一键签到"，
     * 而那个按钮看起来又不属于底部。现在它钉在底部，内容区自己滚。
     *
     * `overflow: hidden` 是为了让内部滚动条被圆角裁掉；`maxHeight` 用 vh + px 双上限，
     * 小窗口时仍留出页面边距。
     */
    popover: {
      position: "fixed",
      zIndex: 9999,
      boxSizing: "border-box",
      display: "flex",
      flexDirection: "column",
      width: "min(560px, calc(100vw - 32px))",
      maxHeight: "min(68vh, 640px)",
      overflow: "hidden",
      borderRadius: "12px",
      border: "1px solid var(--dsw-alias-border-l2)",
      background: "var(--dsw-alias-bg-layer-1)",
      boxShadow: "var(--dsw-shadow-lv2, 0 8px 28px rgba(0,0,0,.18))",
      color: "var(--dsw-alias-label-primary)",
      fontSize: "13px",
    },
    /** 头部：标题在左，操作按钮在右。 */
    panelHead: { display: "flex", alignItems: "center", gap: "6px", flex: "none", padding: "12px 14px 10px" },
    /** 摘要行：贴在头部下方、**不参与滚动**，滚多远都能看见总数。 */
    panelMeta: {
      flex: "none",
      padding: "0 14px 10px",
      color: "var(--dsw-alias-label-tertiary)",
      fontSize: "12px",
      lineHeight: "18px",
      fontVariantNumeric: "tabular-nums",
    },
    /** 内容区：唯一可滚动的部分。 */
    panelBody: {
      flex: "1 1 auto",
      minHeight: "0",
      overflowY: "auto",
      overflowX: "hidden",
      padding: "0 14px 6px",
    },
    card: {
      boxSizing: "border-box",
      padding: "12px",
      borderRadius: "10px",
      border: "1px solid var(--dsw-alias-border-l2)",
      background: "var(--dsw-alias-bg-module-platform)",
      color: "var(--dsw-alias-label-primary)",
      fontSize: "13px",
    },
    /**
     * 卡片嵌入设置页（layout:"card"）时的**滚动上限**（2026-10-08 加）。
     *
     * 设置页外层不归本插件管，内容一高就溢出到可视区外 —— 用户实测：4 个
     * WorkBuddy 账号时认证区直接画到方框下面，点不到。给卡片本体一个高度
     * 上限让它**内部滚动**。上限用固定 px 而非 vh：vh 在设置页里量的是整屏，
     * 会显得过高。弹窗布局不需要（panelBody 自己会滚）。
     *
     * 只能放在使用点：`layout` 是 HubPanel 的 prop，S 是外层常量，够不着。
     */
    cardScroll: { maxHeight: "560px", overflowY: "auto" },
    /** 一条渠道。行间靠 borderTop 分隔，第一行由 rowFirst 去掉顶线。 */
    row: {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
      padding: "10px 0",
      borderTop: "1px solid var(--dsw-alias-border-l2)",
    },
    rowFirst: { borderTop: "none", paddingTop: "2px" },
    rowHead: { display: "flex", alignItems: "center", gap: "8px", minHeight: "24px" },
    /** 第二行：额度 / 重置时间 / 模型数。允许换行，窄窗口不挤成一条。 */
    rowSub: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
    name: { fontWeight: 600, color: "var(--dsw-alias-label-primary)" },
    account: { color: "var(--dsw-alias-label-tertiary)", fontVariantNumeric: "tabular-nums" },
    spacer: { marginLeft: "auto" },
    quota: { color: "var(--dsw-alias-label-secondary)", fontVariantNumeric: "tabular-nums" },
    muted: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px" },
    /**
     * 说明块：整块浅底 + 内边距。用于"这一页是干什么的"（认证页顶部）——
     * 一行灰字压不住导语的分量，看起来会像注释而不是说明。
     */
    hint: {
      padding: "8px 10px",
      borderRadius: "8px",
      background: "var(--dsw-alias-bg-module-platform, rgba(127,127,127,.08))",
      color: "var(--dsw-alias-label-tertiary)",
      fontSize: "12px",
      lineHeight: "18px",
    },
    /** 单行省略：落点路径很长，别把行撑破。 */
    ellipsis: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    chip: {
      font: "inherit",
      fontSize: "12px",
      lineHeight: "20px",
      height: "22px",
      padding: "0 8px",
      borderRadius: "6px",
      border: "1px solid var(--dsw-alias-border-l2)",
      background: "transparent",
      color: "var(--dsw-alias-label-secondary)",
      cursor: "pointer",
      /**
       * chip 是 flex 行里的小按钮：行空间不足时 flex 默认允许收缩，
       * 宽度小于文字宽度后 22px 高的按钮逐字换行 → 文字"变竖"。
       * nowrap 禁换行、flex:none 禁收缩，两头堵死（改名行展开时最明显）。
       */
      whiteSpace: "nowrap",
      flex: "none",
    },
    modelList: {
      display: "flex",
      flexDirection: "column",
      gap: "2px",
      maxHeight: "180px",
      overflowY: "auto",
      marginTop: "2px",
      paddingLeft: "10px",
      borderLeft: "2px solid var(--dsw-alias-border-l2)",
    },
    modelItem: {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      cursor: "pointer",
      fontSize: "12px",
      lineHeight: "20px",
    },
    modelName: { color: "var(--dsw-alias-label-secondary)" },
    modelId: { color: "var(--dsw-alias-label-tertiary)", fontVariantNumeric: "tabular-nums" },
    textarea: {
      flex: "1 1 auto",
      minWidth: "0",
      font: "inherit",
      fontSize: "12px",
      lineHeight: "16px",
      padding: "5px 8px",
      borderRadius: "6px",
      border: "1px solid var(--dsw-alias-border-l2)",
      background: "transparent",
      color: "var(--dsw-alias-label-primary)",
      resize: "vertical",
    },
    bar: { height: "4px", borderRadius: "2px", background: "var(--dsw-alias-border-l2)", overflow: "hidden" },
    barFill: { height: "100%", background: "var(--dsw-alias-brand-primary)" },
    /** 行内次要按钮（签到 / 认证）。统一 26px 高，与 chip 形成两级尺寸。 */
    linkBtn: {
      font: "inherit",
      fontSize: "12px",
      lineHeight: "20px",
      minHeight: "26px",
      padding: "2px 12px",
      borderRadius: "6px",
      border: "1px solid var(--dsw-alias-border-l2)",
      background: "transparent",
      color: "var(--dsw-alias-state-business-primary)",
      cursor: "pointer",
    },
    /** 主按钮：底部的"一键签到"。整行撑满，是这张弹窗唯一的强调动作。 */
    primaryBtn: {
      font: "inherit",
      fontSize: "13px",
      fontWeight: 600,
      lineHeight: "20px",
      minHeight: "32px",
      padding: "5px 14px",
      borderRadius: "8px",
      border: "none",
      background: "var(--dsw-alias-button-primary-fill)",
      color: "var(--dsw-alias-label-primary-foreground)",
      cursor: "pointer",
    },
    disabledBtn: { opacity: 0.55, cursor: "default" },
    /** 底部动作条：钉在弹窗底部，不随内容滚动。 */
    footer: {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      flexWrap: "wrap",
      flex: "none",
      padding: "10px 14px 12px",
      borderTop: "1px solid var(--dsw-alias-border-l2)",
    },
    title: { fontWeight: 600, fontSize: "14px", lineHeight: "20px", marginRight: "auto" },
  };

  const TONE = {
    ok: "var(--dsw-alias-state-success-primary)",
    warn: "var(--dsw-alias-state-warning-primary)",
    error: "var(--dsw-alias-state-error-primary)",
    action: "var(--dsw-alias-state-business-primary)",
    muted: "var(--dsw-alias-label-tertiary)",
  };

  const DOT = { signed: "#2ea043", warn: "#d29922", off: "#8b949e" };

  //#endregion

  //#region 工具

  /**
   * 文案函数兜底：locale 未绑定时 `ctx.locale.bind()` 拿到的可能不是函数，
   * 取不到就回落到 key。绝不让"翻不出文案"升级成"渲染期抛错"。
   */
  function safeT(t) {
    return (key, vars) => {
      try {
        const value = typeof t === "function" ? t(key, vars) : undefined;
        return typeof value === "string" && value !== "" ? value : key;
      } catch {
        return key;
      }
    };
  }

  /** 后端契约的最小校验；形状不对就当没读到，绝不把半成品放进 state。 */
  function isStatusDocument(value) {
    return (
      typeof value === "object" &&
      value !== null &&
      Array.isArray(value.channels) &&
      typeof value.summary === "object" &&
      value.summary !== null
    );
  }

  function stateDot(row) {
    if (row.state === "signed-in") {
      if (row.checkin !== undefined && row.checkin.state === "claimable") return DOT.warn;
      return DOT.signed;
    }
    return DOT.off;
  }

  /** 把一条签到结果并回它所在的行（只改 checkin，不动额度）。 */
  function mergeClaim(rows, result) {
    return rows.map((row) =>
      row.id === result.id
        ? {
            ...row,
            checkin: {
              state: result.state,
              ...(result.note === undefined ? {} : { note: result.note }),
              ...(result.campaignUrl === undefined ? {} : { campaignUrl: result.campaignUrl }),
            },
          }
        : row,
    );
  }

  //#endregion

  //#region 数据

  function useHubStatus(live) {
    const [status, setStatus] = react.useState(undefined);
    const [loadedAt, setLoadedAt] = react.useState(0);
    const [failure, setFailure] = react.useState("");
    const loadRef = react.useRef(undefined);

    react.useEffect(() => {
      let alive = true;
      let lastAt = 0,
        sequence = 0;
      const controller = new AbortController();
      const load = async (force, auto = false) => {
        if (!force) {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          if (Date.now() - lastAt < MIN_GAP_MS) return;
        }
        lastAt = Date.now();
        const requestId = ++sequence;
        try {
          const response = await fetch(STATUS_PATH, {
            method: live && auto ? "POST" : "GET",
            credentials: "same-origin",
            headers: { accept: "application/json" },
            signal: controller.signal,
          });
          if (!response.ok) throw Error("HTTP " + response.status);
          const value = await response.json().catch(() => undefined);
          if (!isStatusDocument(value)) throw Error("Invalid response");
          if (alive && requestId === sequence && !controller.signal.aborted) {
            setFailure("");
            setStatus(value);
            setLoadedAt(Date.now());
            return value;
          }
        } catch (error) {
          if (alive && requestId === sequence && !controller.signal.aborted)
            setFailure(/^HTTP \d+$/.test(error.message) ? error.message : "—");
        }
      };
      loadRef.current = load;
      void load(true, true);
      const onFocus = () => void load(false);
      const onVisibility = () => {
        if (document.visibilityState === "visible") void load(false);
      };
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisibility);
      let timer;
      if (live === true) timer = window.setInterval(() => void load(false), OPEN_REFRESH_MS);
      return () => {
        alive = false;
        controller.abort();
        if (timer !== undefined) window.clearInterval(timer);
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVisibility);
        loadRef.current = undefined;
      };
    }, [live]);

    const reload = react.useCallback(() => {
      const fn = loadRef.current;
      if (fn !== undefined) return fn(true);
    }, []);

    return { status, setStatus, loadedAt, reload, failure };
  }

  //#endregion

  //#region 组件

  /** 小按钮的"激活"态：brand 色文字 + 同色边框。 */
  const ON = {
    color: "var(--dsw-alias-brand-primary, currentColor)",
    borderColor: "var(--dsw-alias-brand-primary, currentColor)",
  };

  function RefreshModelsButton(props) {
    const { row, t, onUpdated } = props;
    const [busy, setBusy] = react.useState(false);
    const [note, setNote] = react.useState(null);
    const timer = react.useRef(null);

    const showNote = (next) => {
      setNote(next);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setNote(null), 6000);
    };
    react.useEffect(
      () => () => {
        if (timer.current !== null) clearTimeout(timer.current);
      },
      [],
    );

    const run = async () => {
      if (busy) return;
      setBusy(true);
      setNote(null);
      try {
        const response = await fetch(AUTH_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ op: "refresh", channel: row.id }),
        });
        const body = await response.json().catch(() => undefined);
        if (response.ok !== true || body?.ok === false) {
          showNote({ tone: "error", text: body?.error ?? t("refreshFailed") });
        } else {
          const changes = [];
          for (const [key, items] of [["addedModels", body?.added], ["removedModels", body?.removed],
            ["changedEfforts", body?.efforts?.changed], ["changedContext", body?.contextChanged],
            ["changedRates", body?.ratesChanged]]) {
            if (Array.isArray(items) && items.length) {
              const names = items.slice(0, 3).map(x => x.id ?? x).join(", ");
              changes.push(t(key) + " " + items.length + " (" + names + (items.length > 3 ? "…" : "") + ")");
            }
          }
          const state = body?.sync?.state;
          const warning = ["failed", "missing", "ambiguous", "fallback", "stale", "offline"].includes(state);
          if (warning || state === "custom") changes.unshift(t("sync_" + state));
          showNote({ tone: warning ? "error" : changes.length ? "ok" : "muted",
            text: changes.join(" · ") || t("refreshCurrent", { count: String(body?.count ?? "") }) });
          onUpdated?.();
        }
      } catch (error) {
        showNote({ tone: "error", text: String(error) });
      } finally {
        setBusy(false);
      }
    };

    return react.createElement(
      "span",
      { style: { position: "relative", display: "inline-flex", flex: "none" } },
      react.createElement(
        "button",
        {
          type: "button",
          style: { ...S.chip, ...(busy ? S.disabledBtn : {}) },
          disabled: busy,
          title: t("refreshModelsHint"),
          onClick: () => void run(),
        },
        busy ? t("refreshBusy") : t("refreshModels"),
      ),
      note === null
        ? null
        : react.createElement(
            "span",
            {
              style: {
                position: "absolute",
                right: "calc(100% + 8px)",
                top: "50%",
                transform: "translateY(-50%)",
                zIndex: 50,
                // 固定宽度而不是 maxWidth：气泡贴在按钮左侧时可用空间被
                // 压窄，只给 maxWidth 会塌成一个字一列。220px 足够放下
                // 「已是最新（24 个模型）」，长模型名清单再在内部换行。
                width: "220px",
                boxSizing: "border-box",
                padding: "4px 8px",
                borderRadius: "6px",
                whiteSpace: "normal",
                overflowWrap: "anywhere",
                fontSize: "12px",
                lineHeight: "16px",
                textAlign: "left",
                color: note.tone === "error" ? TONE.error : note.tone === "ok" ? TONE.ok : TONE.muted,
                background: "var(--dsw-alias-surface-raised, #fff)",
                border: "1px solid var(--dsw-alias-border-subtle, rgba(0,0,0,0.08))",
                boxShadow: "0 2px 8px rgba(0,0,0,0.12)",
              },
            },
            note.text,
          ),
    );
  }

  /** 单条渠道行。 */
  function ChannelRow(props) {
    const { row, t, busy, onCheckin, onToggleModel, onToggleAll, onToggleMaximumContext, busyAll, first } =
      props;
    const checkin = row.checkin === undefined ? { state: "unknown" } : row.checkin;
    const meta = CHECKIN_STATES[checkin.state] ?? CHECKIN_STATES.unknown;
    const credits = row.credits;

    /** 模型清单及其禁用状态（勾选 = 在模型选择器里显示）。 */
    const models = Array.isArray(row.models) ? row.models : [];
    const disabledCount = models.filter((model) => model.disabled === true).length;
    const [showModels, setShowModels] = react.useState(false);
    const [busyModel, setBusyModel] = react.useState(undefined);
    const toggleModel = async (model) => {
      if (busyModel !== undefined) return;
      setBusyModel(model.id);
      try {
        await onToggleModel(row, model.id, model.disabled !== true);
      } finally {
        setBusyModel(undefined);
      }
    };

    const right =
      meta.tone === "action" || meta.tone === "error"
        ? react.createElement(
            "button",
            {
              key: "act",
              type: "button",
              style: { ...S.linkBtn, ...(busy === true ? S.disabledBtn : {}) },
              disabled: busy === true,
              title: checkin.note ?? t(meta.key),
              onClick: () => onCheckin(row),
            },
            busy === true ? t("checkinBusy") : t(meta.key),
          )
        : checkin.campaignUrl !== undefined
          ? react.createElement(
              "a",
              {
                key: "act",
                href: checkin.campaignUrl,
                target: "_blank",
                rel: "noreferrer",
                style: { ...S.linkBtn, textDecoration: "none", color: TONE[meta.tone] },
                title: checkin.note === undefined ? t(meta.key) : checkin.note,
              },
              t(meta.key),
            )
          : react.createElement(
              "span",
              {
                key: "act",
                /**
                 * 不支持做成**虚边标签**而不是一行灰字：它和"已签/未知"不是一类东西
                 * —— 那两个是状态，这个是"这个渠道压根没有这个动作"，需要一眼看出
                 * 是"有意如此"而不是"没渲染出来"。虚线边框是"不可操作"的通用暗示。
                 */
                style:
                  checkin.state === "unsupported"
                    ? { ...S.chip, cursor: "default", color: TONE[meta.tone], borderStyle: "dashed" }
                    : { color: TONE[meta.tone], fontSize: "12px" },
                title: checkin.note,
              },
              t(meta.key),
            );

    const quotaText =
      credits === undefined
        ? row.creditsError !== undefined
          ? t("creditsUnavailable")
          : row.state === "signed-out"
            ? t("signedOut")
            : "—"
        : credits.label !== undefined
          ? `${t("creditsLabel")} ${credits.label}`
          : t("creditsUnknown");

    const sub =
      row.state === "signed-in"
        ? [
            react.createElement("span", { key: "q", style: S.quota }, quotaText),
            credits !== undefined && typeof credits.resetAt === "string"
              ? react.createElement(
                  "span",
                  { key: "r", style: S.muted },
                  t("resetAt", { time: credits.resetAt }),
                )
              : null,
            // 个人版的额度是几十个"裂变包"加起来的，点明包数免得这个数字显得来历不明。
            credits !== undefined && typeof credits.packages === "number"
              ? react.createElement(
                  "span",
                  { key: "pk", style: S.muted },
                  t("creditsPackages", { count: String(credits.packages) }),
                )
              : null,
            models.length > 0
              ? react.createElement(
                  "button",
                  {
                    key: "m",
                    type: "button",
                    /**
                     * 有模型被隐藏时换成警示色。
                     *
                     * "模型选择器里没有模型"最常见的成因就是这里的隐藏名单被写满了，
                     * 而它原来和普通 chip 长得一模一样，很容易被当成装饰忽略掉。
                     */
                    style:
                      disabledCount === 0 ? S.chip : { ...S.chip, color: TONE.warn, borderColor: TONE.warn },
                    title: t("modelsHint"),
                    onClick: () => setShowModels((value) => !value),
                  },
                  t("modelsSelected", {
                    selected: String(models.length - disabledCount),
                    count: String(models.length),
                  }),
                )
              : row.modelCount !== undefined
                ? react.createElement(
                    "span",
                    { key: "m", style: S.muted },
                    t("models", { count: String(row.modelCount) }),
                  )
                : null,
            row.sync?.state && react.createElement("span", {
              key: "sync", style: S.muted,
              title: [row.sync.extras?.length && t("onlineExtra") + " " + row.sync.extras.join(", "),
                row.sync.checkedAt && t("catalogCheck") + " " + new Date(row.sync.checkedAt).toLocaleString(),
                row.sync.exportedAt && t("catalogTime") + " " + new Date(row.sync.exportedAt).toLocaleString()].filter(Boolean).join("\n"),
            }, t("sync_" + row.sync.state), row.sync.extras?.length ? " +" + row.sync.extras.length : "", row.sync.preferred && row.sync.preferred !== row.sync.active ? " · " + row.sync.preferred + " → " + row.sync.active : ""),
            /**
             * 「最大上下文窗口」开关 —— 紧挨模型数，因为它管的就是这批模型的窗口。
             *
             * 后端只对国际版槽位下发 `maximumContextWindow`（见 panel.js 的
             * normalizeChannel），所以字段在不在就是"该不该显示"的答案。
             *
             * ⚠️ 它是**全局**偏好（settings 里只有一个键）：在这里点，所有国际版
             * 槽位一起变。tooltip 里写明了，免得以为是单槽位设置。
             */
            row.maximumContextWindow === undefined
              ? null
              : react.createElement(
                  "button",
                  {
                    key: "ctx",
                    type: "button",
                    style: row.maximumContextWindow === true ? { ...S.chip, ...ON } : S.chip,
                    disabled: busy === true,
                    title: t(row.maximumContextWindow === true ? "maxContextOnHint" : "maxContextOffHint"),
                    onClick: () => onToggleMaximumContext(row, row.maximumContextWindow !== true),
                  },
                  t(row.maximumContextWindow === true ? "maxContextOn" : "maxContextOff"),
                ),
          ].filter(Boolean)
        : [
            react.createElement(
              "span",
              { key: "e", style: S.muted },
              row.state === "signed-out"
                ? `${t("signedOut")} · ${row.credentialHint ?? ""}`
                : (row.error ?? t("unavailable")),
            ),
          ];

    return react.createElement(
      "div",
      { style: first === true ? { ...S.row, ...S.rowFirst } : S.row },
      react.createElement(
        "div",
        { style: S.rowHead },
        react.createElement("span", {
          style: {
            width: "8px",
            height: "8px",
            borderRadius: "50%",
            // 被禁用的渠道连状态点都该是灰的 —— 它已经不参与任何动作了
            background: row.disabled === true ? DOT.off : stateDot(row),
            flex: "none",
          },
        }),
        react.createElement("span", { style: S.name }, row.displayName),
        /**
         * Trae 的产品标签（现役是 `Trae CN（IDE）`；`TRAE SOLO CN（已并入 Trae CN IDE）`
         * 只出现在还拿着并入前那份旧快照的机器上）。
         *
         * 为什么单列一个小 chip 而不是拼进 displayName：displayName 是用户在
         * 认证页「改名」写的，插件覆盖它等于吃掉用户的命名。两条产品线共用同一份
         * 凭据文件（最后一次导出者赢），界面上没有这一格就看不出当前接的是哪个
         * 产品 —— 而「模型比预期少」「倍率空白」多半就是导出时选错了产品。
         */
        row.productLabel != null && row.productLabel !== ""
          ? react.createElement(
              "span",
              {
                key: "p",
                style: { ...S.chip, flex: "none" },
                title: t("productHint", { product: row.productLabel }),
              },
              row.productLabel,
            )
          : null,
        row.disabled === true
          ? react.createElement(
              "span",
              {
                style: { ...S.chip, cursor: "default", color: TONE.muted, borderStyle: "dashed" },
                title: t("authDeleteWarn"),
              },
              t("channelDisabled"),
            )
          : null,
        row.account === undefined ? null : react.createElement("span", { style: S.account }, row.account),
        react.createElement("span", { style: S.spacer }),
        right,
      ),
      react.createElement("div", { style: S.rowSub }, ...sub),
      credits !== undefined && typeof credits.progress === "number"
        ? react.createElement(
            "div",
            { style: S.bar },
            react.createElement("div", {
              style: { ...S.barFill, width: `${Math.max(0, Math.min(1, credits.progress)) * 100}%` },
            }),
          )
        : null,
      // —— 模型配置：勾选 = 在模型选择器里显示；取消勾选即"禁用" ——
      showModels && models.length > 0
        ? react.createElement(
            "div",
            { style: S.modelList },
            react.createElement(
              "div",
              { key: "cap", style: { ...S.modelItem, justifyContent: "space-between", cursor: "default" } },
              react.createElement("span", { style: S.muted }, t("modelsCaption")),
              react.createElement(
                "span",
                { style: { display: "inline-flex", gap: "6px", flex: "none" } },
                react.createElement(
                  "button",
                  {
                    type: "button",
                    style: { ...S.chip, ...(busyAll === true ? S.disabledBtn : {}) },
                    disabled: busyAll === true,
                    onClick: () => onToggleAll(row, false),
                  },
                  t("modelsAllOn"),
                ),
                react.createElement(
                  "button",
                  {
                    type: "button",
                    style: { ...S.chip, ...(busyAll === true ? S.disabledBtn : {}) },
                    disabled: busyAll === true,
                    title: t("modelsAllOffHint"),
                    onClick: () => onToggleAll(row, true),
                  },
                  t("modelsAllOff"),
                ),
              ),
            ),
            ...models.map((model) =>
              react.createElement(
                "label",
                { key: model.id, style: S.modelItem, title: model.id },
                react.createElement("input", {
                  type: "checkbox",
                  checked: model.disabled !== true,
                  disabled: busyModel !== undefined,
                  onChange: () => void toggleModel(model),
                }),
                react.createElement("span", { style: S.modelName }, model.name),

                typeof model.rate === "string" && model.rate !== ""
                  ? react.createElement("span", { style: { ...S.muted, flex: "none" } }, model.rate)
                  : null,
                react.createElement("span", { style: S.modelId }, model.id),
              ),
            ),
          )
        : null,
    );
  }

  /** 偏好区（弹窗底部 / 卡片底部共用）。 */
  function Preferences(props) {
    const { prefs, t, onPatch, busy } = props;
    const box = (key, labelKey) =>
      react.createElement(
        "label",
        { key, style: { display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" } },
        react.createElement("input", {
          type: "checkbox",
          checked: prefs[key] === true,
          disabled: busy === true,
          onChange: (event) => onPatch({ [key]: event.target.checked }),
        }),
        react.createElement("span", null, t(labelKey)),
      );
    const fingerprint = prefs.workbuddyFingerprintScrub === "off" ||
      prefs.workbuddyFingerprintScrub === "strict"
      ? prefs.workbuddyFingerprintScrub
      : "standard";
    const option = (value, labelKey) =>
      react.createElement("option", { key: value, value }, t(labelKey));
    return react.createElement(
      "div",
      { style: { display: "flex", gap: "16px", flexWrap: "wrap", alignItems: "center", paddingTop: "8px" } },
      box("autoCheckin", "prefAutoCheckin"),
      box("showDockButton", "prefShowDock"),
      react.createElement(
        "label",
        {
          key: "workbuddyFingerprintScrub",
          title: t("prefFingerprintTitle"),
          style: { display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" },
        },
        react.createElement("span", null, t("prefFingerprint")),
        react.createElement(
          "select",
          {
            value: fingerprint,
            disabled: busy === true,
            "aria-label": t("prefFingerprint"),
            title: t("prefFingerprintTitle"),
            style: S.chip,
            onChange: (event) => onPatch({ workbuddyFingerprintScrub: event.target.value }),
          },
          option("off", "prefFingerprintOff"),
          option("standard", "prefFingerprintStandard"),
          option("strict", "prefFingerprintStrict"),
        ),
      ),
    );
  }

  /** 面板主体：渠道列表 + 汇总 + 一键签到 + 偏好。 */
  function HubPanel(props) {
    const [refreshId, bump] = react.useReducer((v) => v + 1, 0);
    const { t, status, setStatus, reload, layout } = props;
    const [claim, setClaim] = react.useState("idle");
    const [busyId, setBusyId] = react.useState(undefined);
    const [note, setNote] = react.useState(undefined);
    const [patchBusy, setPatchBusy] = react.useState(false);
    const [busyAll, setBusyAll] = react.useState(undefined);
    /**
     * 弹窗分两页：`channels`（渠道状态 + 一键签到）与 `auth`（认证）。
     *
     * 为什么不是"在同一页往下堆"：两者共用一条滚动流时，认证区一展开就把渠道行
     * 顶下去、整页都得滚；而且滚轮落在 textarea 上还会被吃掉，手感就是"滚不动"。
     * 拆成两页后各自独占滚动区，谁也不挤谁。
     */
    const [view, setView] = react.useState("channels");

    const rows = status === undefined ? [] : status.channels;
    const summary = status === undefined ? undefined : status.summary;
    const prefs = status === undefined ? undefined : status.preferences;

    const [pending, setPending] = react.useState("");
    const refreshBalances = async (results) => {
      const latest = await reload();
      const unconfirmed = results.filter((result) => {
        if (result.state !== "claimed") return false;
        const before = rows.find((row) => row.id === result.id);
        const after = latest?.channels?.find((row) => row.id === result.id);
        return !after || before?.account !== after.account ||
          !(after.credits?.value > before?.credits?.value);
      });
      setPending(unconfirmed.map((row) => row.displayName || row.id).join(", "));
    };

    /** 一键签到：先落每行结果，再整体刷一次（顺带把新额度带回来）。 */
    const onCheckinAll = async () => {
      if (claim === "busy") return;
      setClaim("busy");
      setNote(undefined);
      try {
        const response = await fetch(CHECKIN_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { accept: "application/json" },
        });
        const body = await response.json().catch(() => undefined);
        if (body === undefined || !Array.isArray(body.results)) {
          setClaim("failed");
          setNote(`HTTP ${response.status}`);
          return;
        }
        if (status !== undefined) {
          let next = status.channels;
          for (const result of body.results) next = mergeClaim(next, result);
          setStatus({ ...status, channels: next, summary: { ...status.summary } });
        }
        const failures = body.results.filter((item) => item.state === "failed");
        if (failures.length) setNote(failures.map((item) => item.id + " " + item.note).join(" / "));
        setClaim(failures.length ? "failed" : "done");
        await refreshBalances(body.results);
      } catch (error) {
        setClaim("failed");
        setNote(error instanceof Error ? error.message : String(error));
      }
    };

    const onCheckinOne = async (row) => {
      if (busyId !== undefined) return;
      setBusyId(row.id);
      setNote(undefined);
      try {
        const response = await fetch(`${CHECKIN_PATH}/${encodeURIComponent(row.id)}`, {
          method: "POST",
          credentials: "same-origin",
          headers: { accept: "application/json" },
        });
        const body = await response.json().catch(() => undefined);
        if (!response.ok || !body?.state) throw Error("HTTP " + response.status);
        if (body.state === "failed") setNote(body.note || row.id);
        if (status !== undefined) {
          setStatus({ ...status, channels: mergeClaim(status.channels, body) });
        }
        await refreshBalances([body]);
      } catch (error) {
        setNote(error.message);
      } finally {
        setBusyId(undefined);
      }
    };

    /** 全选 / 全不选：让宿主一次写完该渠道的所有模型条目。 */
    const onToggleAll = async (row, disabled) => {
      if (busyAll !== undefined) return;
      setBusyAll(row.id);
      try {
        const response = await fetch(MODELS_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ channel: row.provider, all: true, disabled }),
        });
        if (!response.ok) return;
        if (status !== undefined) {
          setStatus({
            ...status,
            channels: status.channels.map((channel) =>
              channel.id === row.id
                ? { ...channel, models: (channel.models ?? []).map((model) => ({ ...model, disabled })) }
                : channel,
            ),
          });
        }
      } catch {
        /* 写失败就不动 UI，用户重试即可 */
      } finally {
        setBusyAll(undefined);
      }
    };

    /** 勾选/取消一个模型：写回面板设置，并就地更新这一行（避免整份重拉）。 */
    const onToggleModel = async (row, modelId, disabled) => {
      try {
        const response = await fetch(MODELS_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ channel: row.provider, model: modelId, disabled }),
        });
        if (!response.ok) return;
        if (status !== undefined) {
          setStatus({
            ...status,
            channels: status.channels.map((channel) =>
              channel.id === row.id
                ? {
                    ...channel,
                    models: (channel.models ?? []).map((model) =>
                      model.id === modelId ? { ...model, disabled } : model,
                    ),
                  }
                : channel,
            ),
          });
        }
      } catch {
        /* 写失败就不动 UI，用户重试即可 */
      }
    };

    /**
     * 切换「取上游声明的最大上下文窗口」。
     *
     * 走的是面板自己的 `/settings`（写 `useMaximumContextWindow`），不是
     * provider 的探针路由：这个偏好本来就是面板设置段里的一个键，走同一条路
     * 才只有一处写入白名单、一处权限判定。
     *
     * ⚠️ 它是**全局**的：后端写完会让宿主重列所有渠道的模型，所以这里把
     * 每一行的 `maximumContextWindow` 一起更新 —— 只改被点的那一行，会出现
     * 「workbuddy4 显示已关、workbuddy5 还显示开着」而两者其实是同一个键。
     */
    const onToggleMaximumContext = async (row, enabled) => {
      try {
        const response = await fetch(SETTINGS_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ useMaximumContextWindow: enabled }),
        });
        if (!response.ok || status === undefined) return;
        // 窗口档位变了 ⇒ 模型列表也变了（provider 会重新广告窗口），整份重拉。
        if (reload !== undefined) void reload();
      } catch {
        /* 写失败就不动 UI，用户重试即可 */
      }
    };

    const onPatch = async (patch) => {
      setPatchBusy(true);
      try {
        const response = await fetch(SETTINGS_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
        const body = await response.json().catch(() => undefined);
        if (response.ok && body !== undefined && status !== undefined) {
          setStatus({ ...status, preferences: body });
        }
      } catch {
        /* 写失败就保持原值，用户重试即可 */
      } finally {
        setPatchBusy(false);
      }
    };

    const claimable = summary === undefined ? 0 : summary.claimable;
    const claimLabel =
      claim === "busy"
        ? t("checkinAllBusy")
        : claimable === 0
          ? t("checkinAllNone")
          : t("checkinAll", { count: String(claimable) });

    const summaryLine =
      summary === undefined
        ? t("loading")
        : t("summaryLine", {
            signedIn: String(summary.signedIn),
            total: String(summary.total),
            done: String(summary.done),
            manual: String(summary.manual),
            // [dsh-connect 2026-09-27] 模板里有 {unsupported}，漏传会让汇总行
            // 原样显示出「不适用 {unsupported}」。
            unsupported: String(summary.unsupported),
          });

    const inPerf = view === "performance";
    const inAuth = view !== "channels";
    const body = [
      // ① 头部（固定）：标题在左，动作在右。认证页里把它换成「返回」。
      react.createElement(
        "div",
        { key: "head", style: S.panelHead },
        react.createElement(
          "span",
          { style: S.title },
          inPerf ? t("perfTitle") : inAuth ? t("authTitle") : t("panelTitle"),
        ),
        !inAuth
          ? react.createElement(
              "button",
              { key: "performance", type: "button", style: S.linkBtn, onClick: () => setView("performance") },
              t("perfTitle"),
            )
          : null,
        inAuth
          ? react.createElement(
              "button",
              { key: "back", type: "button", style: S.linkBtn, onClick: () => {setView("channels"); if (!inPerf) void reload();} },
              t("authBack"),
            )
          : react.createElement(
              "button",
              { key: "auth", type: "button", style: S.linkBtn, onClick: () => setView("auth") },
              t("authTitle"),
            ),
        react.createElement(
          "button",
          {
            key: "refresh",
            type: "button",
            style: S.linkBtn,
            onClick: () => (inAuth ? bump() : reload()),
          },
          t("refresh"),
        ),
      ),
      // 摘要行只在渠道页有意义（认证页讲的是凭据，不是登录态汇总）。
      inAuth ? null : react.createElement("div", { key: "summary", style: S.panelMeta }, summaryLine),
      // ② 内容区（唯一可滚动）：两页共用同一个滚动容器，但各自独占内容。
      react.createElement(
        "div",
        { key: "body", style: S.panelBody },
        inPerf
          ? react.createElement(PerformanceView, { t, refreshId, onAuth: () => setView("auth") })
          : inAuth
            ? react.createElement(AuthSection, { t, refreshId })
            : react.createElement(
                react.Fragment,
                null,
                ...rows.map((row, index) =>
                  react.createElement(ChannelRow, {
                    key: row.id,
                    row,
                    t,
                    first: index === 0,
                    busy: busyId === row.id || claim === "busy",
                    onCheckin: onCheckinOne,
                    onToggleModel,
                    onToggleAll,
                    onToggleMaximumContext,
                    busyAll: busyAll === row.id,
                  }),
                ),
                props.failure
                  ? react.createElement(
                      "div",
                      { key: "error", role: "alert", style: S.muted },
                      t("loadFailed") + " " + props.failure,
                    )
                  : rows.length === 0
                    ? react.createElement(
                        "div",
                        { key: "empty", style: S.muted },
                        t(status ? "emptyHub" : "loading"),
                      )
                    : null,
                prefs === undefined
                  ? null
                  : react.createElement(Preferences, { key: "prefs", prefs, t, onPatch, busy: patchBusy }),
              ),
      ),
      // ③ 底部动作条（固定）：只有渠道页有动作，认证页不摆按钮。
      inAuth
        ? null
        : react.createElement(
            "div",
            { key: "footer", style: S.footer },
            react.createElement(
              "button",
              {
                type: "button",
                style: {
                  ...S.primaryBtn,
                  flex: "1 1 auto",
                  ...(claim === "busy" || claimable === 0 ? S.disabledBtn : {}),
                },
                disabled: claim === "busy" || claimable === 0,
                onClick: onCheckinAll,
              },
              claimLabel,
            ),
            pending ? react.createElement("span", { style: { color: TONE.warn, fontSize: "12px", flexBasis: "100%" } },
              t("balancePending", { names: pending })) : null,
            note === undefined
              ? null
              : react.createElement(
                  "span",
                  { style: { color: TONE.error, fontSize: "12px", flexBasis: "100%" } },
                  t("checkinFailed", { message: note }),
                ),
          ),
    ];

    /**
     * 两种布局的根元素都必须是**有界高度的 flex 列**：panelBody 的
     * `flex:1 1 auto; minHeight:0` 只在 flex 父级里生效，否则内容撑破
     * 容器、被 overflow:hidden 裁走，界面上就是「没有滚动、点不到」。
     *
     * · card：设置页不给高度，卡片自带 px 上限（vh 在这里量的是整屏，会
     *   显得过高）+ overflowY，与弹窗同构。
     * · popover：外壳 S.popover 已有 maxHeight，根 div 被父高钳制即可。
     */
    return react.createElement(
      "div",
      {
        style:
          layout === "card"
            ? { ...S.card, ...S.cardScroll, display: "flex", flexDirection: "column" }
            : { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 },
      },
      ...body,
    );
  }

  function HubSidebarEntry(props) {
    const t = typeof props.t === "function" ? props.t : (key) => key;
    /** 侧栏折叠成图标条时 `wide === false`。 */
    const wide = props.wide !== false;
    const [open, setOpen] = react.useState(false);
    const [pos, setPos] = react.useState(undefined);
    const buttonRef = react.useRef(null);
    const panel = useHubStatus(open);
    const { status } = panel;

    ensureHubStyle();

    /** 沿用原来那枚胶囊的开关：偏好关掉整条就不渲染。 */
    const preferences = status === undefined ? undefined : status.preferences;
    const hidden = preferences !== undefined && preferences.showDockButton === false;

    /**
     * 把条目的坐标算出来给弹层用。
     *
     * 必须在**打开之前**先算：首帧若没有 left/bottom，`position: fixed` 的元素会停在它
     * 的 static 位置（通常在视口外），看起来就是"点了没反应"。
     *
     * 条目贴在视口左下角（侧栏底部），所以弹层朝**右上**长：左边贴在条目右缘外
     * 10px，`bottom` 与条目底边对齐 —— 面板越高越往上顶，不会盖住侧栏本身，也
     * 不会被视口下沿切掉。右边界仍按弹层宽度回收，避免溢出。
     */
    const place = react.useCallback(() => {
      const node = buttonRef.current;
      if (node === null || node === undefined || typeof node.getBoundingClientRect !== "function") return;
      const rect = node.getBoundingClientRect();
      setPos(panelPlacement(rect, window.innerWidth, window.innerHeight));
    }, []);

    react.useEffect(() => {
      if (!open) return undefined;
      place();
      const onDown = (event) => {
        const node = buttonRef.current;
        const panelNode = document.getElementById("dsh-connect-panel");
        if (node !== null && node.contains(event.target)) return;
        if (panelNode !== null && panelNode.contains(event.target)) return;
        setOpen(false);
      };
      const onKey = (event) => {
        if (event.key === "Escape") setOpen(false);
      };
      document.addEventListener("mousedown", onDown);
      document.addEventListener("keydown", onKey);
      window.addEventListener("resize", place);
      const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
      if (buttonRef.current) observer?.observe(buttonRef.current);
      if (buttonRef.current?.parentElement) observer?.observe(buttonRef.current.parentElement);
      return () => {
        document.removeEventListener("mousedown", onDown);
        document.removeEventListener("keydown", onKey);
        observer?.disconnect();
        window.removeEventListener("resize", place);
      };
    }, [open, place]);

    const onToggle = () => {
      place();
      setOpen((value) => !value);
    };

    /**
     * 右侧尾标：有可签的就亮一枚 warning 标签（宿主 tag 的配色），
     * 否则退回灰字"N 渠道" —— 两种状态都让这一行看得出内容量。
     */
    const summary = status === undefined ? undefined : status.summary;
    const claimable = summary === undefined ? 0 : summary.claimable;
    const tail =
      summary === undefined
        ? null
        : claimable > 0
          ? react.createElement(
              "span",
              { className: "dshc-side__tag" },
              t("sideTag", { claimable: String(claimable) }),
            )
          : react.createElement(
              "span",
              { className: "dshc-side__count" },
              t("sideCount", { count: String(summary.total) }),
            );

    // 偏好关掉就整条消失 —— 放在所有 hook 之后，钩子顺序不受影响。
    if (hidden) return null;

    return react.createElement(
      react.Fragment,
      null,
      react.createElement(
        "button",
        {
          ref: buttonRef,
          type: "button",
          className: wide ? "dshc-side" : "dshc-side dshc-side--rail",
          title: t("triggerHint"),
          "aria-label": t("nav"),
          "aria-expanded": open ? "true" : "false",
          onClick: onToggle,
        },
        react.createElement("span", { className: "dshc-side__ico" }, HUB_ICON),
        wide ? react.createElement("span", { className: "dshc-side__label" }, t("nav")) : null,
        wide ? tail : null,
        // 折叠成图标条时没有文字，用右上角一个小圆点替代"可签"提示。
        wide || claimable === 0 ? null : react.createElement("span", { className: "dshc-side__badge" }),
      ),
      open
        ? reactDom.createPortal(
            react.createElement(
              react.Fragment,
              null,
              react.createElement("div", { style: S.scrim, onClick: () => setOpen(false) }),
              react.createElement(
                "div",
                {
                  id: "dsh-connect-panel",
                  style:
                    pos === undefined
                      ? S.popover
                      : { ...S.popover, ...pos },
                },
                react.createElement(HubPanel, {
                  t,
                  status: panel.status,
                  setStatus: panel.setStatus,
                  reload: panel.reload,
                  failure: panel.failure,
                  layout: "popover",
                }),
              ),
            ),
            document.body,
          )
        : null,
    );
  }

  /** 宿主设置页的卡片形态：同一份面板，只是不弹层。 */
  function HubSettingsCard(props) {
    const { status, setStatus, reload, failure } = useHubStatus(false);
    return react.createElement(HubPanel, { t: props.t, status, setStatus, reload, failure, layout: "card" });
  }

  //#endregion

  //#region 文案

  const zh = {
    panelTitle: "渠道中心",
    perfTitle: "性能",
    perfTrim: "最近请求精简", perfTrimText: "文本段", perfTrimImages: "历史图片",
    perfQuota: "额度不足",
    perfQuotaHelp: "回到渠道页核对积分或账单，确认额度恢复后再试。",
    perfDevice: "Trae 4011",
    perfDeviceHelp: "先核对 HTTP 状态和上游原文。403 / U002 表示请求被拒，不能只凭 4011 判断密钥失效或额度耗尽。",
    perfIssues: "仅看异常",
    perfGroups: "异常组 / 总组数",
    perfErrors: "失败分布",
    perfRemaining: "冷却剩余",
    perfReason: "冷却原因",
    perfAuthHelp: "核对槽位、区域及模型权限，必要时重新授权并新建对话。",
    perfLimitHelp: "检查额度和并发数，等待限流解除后再试。",
    perfTimeHelp: "展开耗时分解，检查网关连接与输出停顿。",
    perfOtherHelp: "检查上游服务和模型状态，重试前确认上次请求是否已执行。",
    perfOk: "成功",
    perfAuth: "认证或权限",
    perfLimit: "限流",
    perfTransport: "连接异常",
    perfFirstTimeout: "首响超时",
    perfIdleTimeout: "输出停顿超时",
    perfStream: "流错误",
    perfEmptyBody: "空响应",
    perfCut: "流中断",
    perfUpstream: "上游异常",
    perfUnknown: "其他",
    perfSave: "保存本地快照", perfReplace: "覆盖快照", perfLive: "返回实时", perfSaved: "历史快照", perfDelete: "删除快照", perfStorageError: "本地存储不可用",
    perfTrend: "最近首字延迟 · 从左到右，橙色为失败",
    perfHint:
      "实时页每 3 秒更新，查看历史时暂停。显示最近一小时内每组至多 64 次请求。速度依据服务端输出用量估算，缺失时显示 —。首个有效输出包含推理或工具调用。",
    perfFilter: "按渠道或模型筛选",
    perfSort: "排序",
    perf_recent: "最近使用",
    perf_ttft: "首字最快",
    perf_tps: "吞吐最高",
    perfEmpty: "暂无请求。使用本插件的模型完成一次对话后再查看。",
    perfNoMatch: "没有匹配的记录",
    perfSuccess: "成功 / 请求",
    perfPrep:"发送前准备 P50", perfWait:"发起至首响 P50", perfGap:"最长输出间隔 P95", perfTail:"结束等待 P50", perfCompare:"相对快照的首响变化", perfPhases:"查看耗时分解",
    perfDuration: "总耗时 P50 / P95",
    perfCache: "输入缓存命中",
    perfTokens: "输入 / 输出",
    perfLast: "最近结果",
    perfLiveOnly:"只看进行中", perfStage_waiting:"等待首段", perfStage_writing:"正文输出", perfStage_thinking:"推理中",
    perfStage_tools:"生成工具调用", perfElapsed:"已用时", perfQuiet:"距上次输出", perfLongest:"显示等待最久的请求",
    perfActive: "进行中",
    perf_healthy: "正常",
    perf_cooldown: "冷却中",
    perf_degraded: "异常",
    perf_new: "采集中",
    loadFailed: "刷新失败，请重试。已有数据可能过期。",
    emptyHub: "暂无可见渠道，请打开「认证」添加账号或检查隐藏设置。",
    nav: "渠道中心",
    refreshModels: "更新模型",
    refreshModelsHint: "更新 WorkBuddy 目录，或从 Trae 客户端同步本地模型",
    refreshBusy: "更新中…",
    refreshAdded: "新增 {count} 个模型，已自动勾选：{names}",
    refreshEfforts: "{count} 个模型的思考档位已更新",
    perfCps: "正文字符/秒 · P50", perfText: "首段正文 P50", perfWindow: "上次上下文模式",
    addedModels: "新增", removedModels: "下架", changedEfforts: "档位", changedContext: "上下文", changedRates: "倍率",
    sync_online: "线上已同步", sync_cached: "使用上次线上目录", sync_stale: "线上更新失败，沿用上次目录",
    sync_offline: "线上更新失败，使用本地目录", onlineExtra: "线上补充的模型",
    sync_current: "本地已同步", sync_updated: "已同步", sync_custom: "指定目录", catalogTime: "目录生成时间", catalogCheck: "上次检查成功",
    sync_missing: "未找到客户端数据库，使用缓存", sync_failed: "同步失败，使用缓存",
    sync_ambiguous: "无法确定账号模型表，使用缓存", sync_fallback: "使用内置列表",
    refreshCurrent: "已是最新（{count} 个模型）",
    refreshFailed: "更新失败",
    sideTag: "可签 {claimable}",
    sideCount: "{count} 渠道",
    triggerHint: "查看各渠道额度与签到状态，可一键签到",
    refresh: "刷新",
    loading: "读取中…",
    summaryLine: "已登录 {signedIn}/{total} · 已签 {done} · 不适用 {unsupported} · 待手动 {manual}",
    creditsLabel: "额度",
    creditsPackages: "{count} 个包",
    creditsUnknown: "额度未知",
    creditsUnavailable: "额度查询失败",
    resetAt: "重置 {time}",
    models: "{count} 个模型",
    modelsSelected: "已选 {selected} / {count} 个模型",
    modelsHint: "点开配置该渠道在模型选择器里显示的模型",
    maxContextOn: "1M 上下文",
    maxContextOff: "默认窗口",
    maxContextOnHint:
      "正在用上游声明的最大窗口（如 deepseek-v4.1-flash 的 1M）。点击退回上游默认档。⚠️ 这是全局设置，所有国际版槽位一起变。",
    maxContextOffHint:
      "正在用上游声明的默认窗口（如 deepseek-v4.1-flash 的 300K）。点击改用最大窗口。⚠️ 这是全局设置，所有国际版槽位一起变。",
    productHint: "当前接入的产品：{product}（同一份凭据文件，由宿主导出时选择的产品决定）",
    modelsAllOffHint: "取消全部勾选 = 该渠道的模型不再出现在模型选择器里（仍然可以在这里全部勾回）",
    modelsCaption: "勾选 = 在模型选择器里显示；取消勾选即禁用该模型",
    modelsAllOn: "全选",
    modelsAllOff: "全不选",
    ...messages.zh,
    authTitle: "认证",
    authIntro:
      "WorkBuddy 和 Trae CN IDE 可用浏览器授权。勾选替换后可换绑其他账号。请先在 Trae 官网确认当前账号，验证额度后更新。只使用你信任的文件，切勿将凭据发给他人。",
    authSignedIn: "已登录",
    authSignedOut: "未登录",
    authNoTarget: "此配置由外部管理，面板不可写",
    authSave: "保存",
    authSaving: "写入中…",
    authSaved: "已保存",
    authPaste: "换号",
    authCollapse: "收起",
    authBack: "返回",
    authMigrate: "导入后约 30 秒生效。新增或删除账号槽位后请重启 DSH。",
    channelDisabled: "已禁用",
    channelDisable: "禁用",
    channelEnable: "启用",
    authIdle: "空闲",
    authAdd: "登录",
    authDelete: "删除",
    authConfirmDelete: "确认删除",
    authSlotHint: "点击登录开始配置",
    authDeleteWarn: "移除渠道及插件管理的本地凭据。外部配置文件保留。",
    authSectionActive: "已配置",
    authSectionIdle: "可用槽位",
    authAddChannel: "+ 添加渠道",
    authFormKind: "类型",
    authFormRegion: "区域",
    authRegionCn: "国区（WorkBuddy）",
    authRegionGlobal: "国际版（WorkBuddy AI）",
    authFormId: "渠道 ID",
    authFormName: "显示名称",

    authCreate: "创建槽位",
    authCancel: "取消",
    authRename: "改名",
    authRenameOk: "保存名称",
    signedOut: "未登录",
    unavailable: "不可用",
    balanceUnconfirmed: "到账未确认",
    balancePending: "{names} 签到请求成功，刷新时未确认余额增加，请稍后核对账单。",
    checkinClaim: "签到",
    checkinClaimed: "✓ 签到成功",
    checkinDone: "✓ 已签到",
    checkinManual: "去 App 领取",
    checkinUnsupported: "不适用",
    checkinUnavailable: "无签到活动",
    checkinUnknown: "签到状态未知",
    checkinNone: "—",
    checkinBusy: "签到中…",
    checkinRetry: "重试签到",
    checkinAll: "一键签到（{count}）",
    checkinAllBusy: "签到中…",
    checkinAllNone: "今日无可签",
    checkinFailed: "签到请求失败：{message}",
    prefAutoCheckin: "打开面板时自动签到（WorkBuddy 按北京时间跨日重置）",
    prefShowDock: "在左侧栏显示渠道中心入口",
    prefFingerprint: "Trae / WorkBuddy 提示语清洗",
    prefFingerprintTitle:
      "标准仅处理系统提示，严格额外处理工具描述。用户消息、工具结果和历史参数始终保留。关闭时仅做协议归一化。",
    prefFingerprintOff: "关闭",
    prefFingerprintStandard: "标准",
    prefFingerprintStrict: "严格",
  };

  const en = {
    panelTitle: "Connect Hub",
    perfTitle: "Performance",
    perfTrim: "Last request reduced", perfTrimText: "text blocks", perfTrimImages: "historical images",
    perfQuota: "Quota exhausted",
    perfQuotaHelp: "Check credits or billing on the channels page before retrying.",
    perfDevice: "Trae 4011",
    perfDeviceHelp: "Check the HTTP status and upstream message. 403 / U002 means access was denied. 4011 alone does not establish invalid credentials or exhausted credits.",
    perfIssues: "Issues only",
    perfGroups: "Issues / groups",
    perfErrors: "Failures",
    perfRemaining: "Cooldown left",
    perfReason: "Cooldown reason",
    perfAuthHelp: "Check slot, region and model access. Reauthorize if needed and start a new chat.",
    perfLimitHelp: "Check quota and concurrency. Wait before retrying.",
    perfTimeHelp: "Expand timing details and check gateway connectivity and output stalls.",
    perfOtherHelp: "Check service and model availability. Verify the previous request before retrying.",
    perfOk: "Success",
    perfAuth: "Authorization",
    perfLimit: "Rate limit",
    perfTransport: "Transport",
    perfFirstTimeout: "First response timeout",
    perfIdleTimeout: "Idle timeout",
    perfStream: "Stream error",
    perfEmptyBody: "Empty response",
    perfCut: "Truncated",
    perfUpstream: "Upstream",
    perfUnknown: "Other",
    perfTrend: "Recent TTFT · oldest first, orange marks failures",
    perfHint:
      "Updates every 3s. Up to 64 requests per pair within the past hour. Speed uses reported tokens. First output includes reasoning and tool calls.",
    perfSave: "Save locally", perfReplace: "Replace snapshot", perfLive: "Return to live", perfSaved: "Snapshot", perfDelete: "Delete snapshot", perfStorageError: "Storage unavailable",
    perfFilter: "Filter channels or models",
    perfSort: "Order",
    perf_recent: "Recent",
    perf_ttft: "Fastest start",
    perf_tps: "Highest speed",
    perfEmpty: "No traffic yet. Send a message with a connected model.",
    perfNoMatch: "No matching records",
    perfSuccess: "Success / total",
    perfPrep:"Preparation P50", perfWait:"Dispatch to output P50", perfGap:"Longest output gap P95", perfTail:"Finalization P50", perfCompare:"TTFT vs snapshot", perfPhases:"Timing breakdown",
    perfDuration: "Total P50 / P95",
    perfCache: "Cached input",
    perfTokens: "Input / output",
    perfLast: "Last result",
    perfLiveOnly:"Active only", perfStage_waiting:"Waiting for first output", perfStage_writing:"Writing", perfStage_thinking:"Reasoning",
    perfStage_tools:"Preparing tool call", perfElapsed:"Elapsed", perfQuiet:"Since last output", perfLongest:"Showing longest idle request",
    perfActive: "Active",
    perf_healthy: "Healthy",
    perf_cooldown: "Cooling down",
    perf_degraded: "Degraded",
    perf_new: "Collecting",
    loadFailed: "Refresh failed. Data may be stale.",
    emptyHub: "No visible channels. Check accounts and hidden channels.",
    nav: "Connect Hub",
    refreshModels: "Refresh models",
    refreshModelsHint: "Refresh WorkBuddy or sync models from the local Trae client",
    refreshBusy: "Updating…",
    refreshAdded: "{count} new model(s), auto-enabled: {names}",
    refreshEfforts: "Thinking levels updated for {count} model(s)",
    perfCps: "Visible chars/s · P50", perfText: "First text P50", perfWindow: "Last context mode",
    addedModels: "Added", removedModels: "Removed", changedEfforts: "Effort", changedContext: "Context", changedRates: "Rates",
    sync_online: "Synced online", sync_cached: "Cached online catalog", sync_stale: "Refresh failed, using previous catalog",
    sync_offline: "Refresh failed, using local catalog", onlineExtra: "Additional online models",
    sync_current: "In sync", sync_updated: "Updated", sync_custom: "Custom file", catalogTime: "Catalog generated", catalogCheck: "Last successful check",
    sync_missing: "Database missing, using cache", sync_failed: "Sync failed, using cache",
    sync_ambiguous: "Account catalog unclear, using cache", sync_fallback: "Using built-in list",
    refreshCurrent: "Up to date ({count} models)",
    refreshFailed: "Update failed",
    sideTag: "{claimable} to claim",
    sideCount: "{count} channels",
    triggerHint: "See every channel's credit and check-in state; one-click check-in",
    refresh: "Refresh",
    loading: "Loading…",
    summaryLine: "Signed in {signedIn}/{total} · checked in {done} · n/a {unsupported} · manual {manual}",
    creditsLabel: "Credit",
    creditsPackages: "{count} packages",
    creditsUnknown: "credit unknown",
    creditsUnavailable: "credit unavailable",
    resetAt: "resets {time}",
    models: "{count} models",
    modelsSelected: "{selected} / {count} models on",
    modelsHint: "Pick which models this channel shows in the model picker",
    maxContextOn: "1M context",
    maxContextOff: "default window",
    maxContextOnHint:
      "Using the largest window the upstream declares (e.g. deepseek-v4.1-flash's 1M). Click to fall back to the upstream default. ⚠️ Global setting — changes every WorkBuddy AI slot.",
    maxContextOffHint:
      "Using the upstream default window (e.g. deepseek-v4.1-flash's 300K). Click to use the largest declared window. ⚠️ Global setting — changes every WorkBuddy AI slot.",
    productHint:
      "Connected product: {product} (one shared credential file — whichever product the host export picked)",
    modelsAllOffHint:
      "Unchecking all = this channel's models disappear from the model picker (tick them back here)",
    modelsCaption: "Checked = shown in the model picker; uncheck to disable a model",
    modelsAllOn: "All on",
    modelsAllOff: "All off",
    ...messages.en,
    authTitle: "Auth",
    authIntro: "Check the signed-in account on Trae before authorizing. Changes are saved after quota verification. Never send credentials to chat or GitHub.",
    authSignedIn: "signed in",
    authSignedOut: "signed out",
    authNoTarget: "This configuration is managed externally and is read-only.",
    authSave: "Save",
    authSaving: "Writing…",
    authSaved: "Saved",
    authPaste: "Switch account",
    authCollapse: "Collapse",
    authBack: "Back",
    authMigrate: "Imports apply within 30 seconds. Restart DSH after adding or deleting slots.",
    channelDisabled: "disabled",
    channelDisable: "Disable",
    channelEnable: "Enable",
    authIdle: "idle",
    authAdd: "Sign in",
    authDelete: "Delete",
    authConfirmDelete: "Confirm delete",
    authSlotHint: "Paste a credential to use this slot",
    authDeleteWarn: "Remove slot and plugin-managed credentials. External files are retained.",
    authSectionActive: "Configured",
    authSectionIdle: "Idle slots (paste a credential to add a channel)",
    authAddChannel: "+ Add channel",
    authFormKind: "Type",
    authFormRegion: "Region",
    authRegionCn: "China (WorkBuddy)",
    authRegionGlobal: "International (WorkBuddy AI)",
    authFormId: "Channel ID",
    authFormName: "Display name",

    authCreate: "Create slot",
    authCancel: "Cancel",
    authRename: "Rename",
    authRenameOk: "Save name",
    signedOut: "Not signed in",
    unavailable: "unavailable",
    balanceUnconfirmed: "Credit unconfirmed",
    balancePending: "{names} checked in. Balance increase unconfirmed. Check billing later.",
    checkinClaim: "Check in",
    checkinClaimed: "✓ Checked in",
    checkinDone: "✓ Checked in",
    checkinManual: "Claim in App",
    checkinUnsupported: "not applicable",
    checkinUnavailable: "no campaign",
    checkinUnknown: "check-in state unknown",
    checkinNone: "—",
    checkinBusy: "Checking…",
    checkinRetry: "Retry",
    checkinAll: "Check in all ({count})",
    checkinAllBusy: "Checking in…",
    checkinAllNone: "nothing to claim",
    checkinFailed: "Check-in request failed: {message}",
    prefAutoCheckin: "Auto check-in when the panel opens (also how WorkBuddy's state is read)",
    prefShowDock: "Show the Connect Hub entry in the left sidebar",
    prefFingerprint: "Trae / WorkBuddy prompt cleanup",
    prefFingerprintTitle:
      "Standard processes system instructions. Strict includes tool descriptions. Messages from users, tool results and arguments are preserved. Off only normalizes the protocol.",
    prefFingerprintOff: "Off",
    prefFingerprintStandard: "Standard",
    prefFingerprintStrict: "Strict",
  };

  //#endregion

  //#region 插件入口

  const name = "dsh-connect-panel-client";
  const inject = ["slots", "locale"];

  /** 贡献失败时的统一前缀（加载期与渲染期共用）。 */
  const CONTRIBUTION_FAILED = "[dsh-connect] client contribution failed to load (host routes unaffected):";

  class ContributionBoundary extends react.Component {
    constructor(props) {
      super(props);
      this.state = { failed: false };
    }
    static getDerivedStateFromError() {
      return { failed: true };
    }
    componentDidCatch(error) {
      console.error(CONTRIBUTION_FAILED + " render", error);
    }
    render() {
      return this.state.failed ? null : this.props.children;
    }
  }

  /** 把组件包进错误边界，再交给槽位。 */
  function guarded(Component) {
    function Guarded(props) {
      return react.createElement(ContributionBoundary, null, react.createElement(Component, props));
    }
    Guarded.displayName = `Guarded(${Component.name || "Contribution"})`;
    return Guarded;
  }

  /** 注册期抛错则降级成 console.error，不要毒死整个客户端加载器。 */
  function guard(label, fn) {
    try {
      return fn();
    } catch (error) {
      console.error(CONTRIBUTION_FAILED + " " + label, error);
      return undefined;
    }
  }

  function apply(ctx) {
    const namespace = "dsh-connect";
    guard("copy", () => {
      ctx.effect(() => ctx.locale.register(namespace, { zh, en }), "dsh-connect: copy");
    });
    const t = ctx.locale.bind(namespace);

    /**
     * 左侧栏的常驻入口。
     *
     * 原来这一条挂在 `conversation.composer.dock`（composer 下方居中那枚胶囊），
     * 和 cost-meter 的角落芯片挤在同一条线上；侧栏本来就是「用量统计 / 上下文洞察 /
     * 记忆」这一列状态入口的老家，收进来 composer 下面就干净了。
     *
     * 槽位契约（抄自 memory-eternal / dsh-context）：`order` 决定它在侧栏里的位置
     * —— 0/1/2 是 cost-meter 的额度块，10 是「用量统计」和「上下文洞察」，
     * 100 是「记忆」，所以这里用 20，落在中间那组之后、记忆之前。
     */
    guard("sidebar entry", () => {
      guard("sidebar entry", () =>
        ctx.slots.inject("sidebar.footer.action", () =>
          guard("connect hub sidebar entry", () =>
            ctx.slots.register(
              {
                name: "sidebar.footer.action",
                id: "connect-hub",
                order: 20,
                label: () => safeT(t)("nav"),
                locale: namespace,
              },
              /**
               * 只透传 `wide`，翻译自己兜底：宿主按 `locale` 注入 `t`，
               * 注入不到时用我们自己 bind 过的那份，绝不落到 key 上。
               */
              guarded(function HubSidebarSlot(props) {
                return react.createElement(HubSidebarEntry, {
                  wide: props === undefined ? undefined : props.wide,
                  t: props !== undefined && typeof props.t === "function" ? props.t : safeT(t),
                });
              }),
            ),
          ),
        ),
      );
    });

    // Plugins 页贡献:0.1.x 宿主派发 `settings.plugin.item` 卡片
    // （key = 宿主 settings 命名空间）;0.2+ 改渲染 `settings.plugins.tab`
    // tab 条目(由 settings.section#plugins 的 children 表声明)。
    // slots.inject 只对已声明插槽触发 —— 两条 seam 并存即自动择路。
    guard("settings card", () => {
      guard("settings card (0.1.x seam)", () =>
        ctx.slots.inject("settings.plugin.item", () =>
          guard("connect hub settings card", () =>
            ctx.slots.register(
              {
                name: "settings.plugin.item",
                key: "dsh-connect",
                priority: 25,
                inject: () => ({ t: safeT(t) }),
              },
              guarded(HubSettingsCard),
            ),
          ),
        ),
      );
      guard("settings tab (0.2+ seam)", () =>
        ctx.slots.inject("settings.plugins.tab", () =>
          guard("connect hub settings tab", () =>
            ctx.slots.register(
              {
                name: "settings.plugins.tab",
                id: "dsh-connect",
                order: 10,
                label: () => safeT(t)("panelTitle"),
                locale: namespace,
              },
              /**
               * 新契约的 renderSlot 传空 props、用 `only: entry.id` 选中
               * 本条目渲染；`t` 我们自己兜底，宿主若按 `locale` 注入了
               * 更好的那份就以它为准。
               */
              guarded(function HubSettingsTab(props) {
                return react.createElement(HubSettingsCard, {
                  ...(props ?? {}),
                  t: typeof props?.t === "function" ? props.t : safeT(t),
                });
              }),
            ),
          ),
        ),
      );
    });
  }
  const AuthSection = createAccounts(react, {S, TONE, DOT, ON, RefreshModelsButton});
  const PerformanceView = createPerformanceView(react, S);
  return apply;
}
