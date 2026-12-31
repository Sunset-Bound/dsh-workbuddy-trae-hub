import { hubApi } from "./hub-api.js";
/** 弹窗打开时的刷新间隔。面板关着时**不轮询** —— 一次扇出会打 5 个上游额度接口。 */
const OPEN_REFRESH_MS = 120000;
/** 焦点/可见性抖动的保护间隔。 */
const MIN_GAP_MS = 15000;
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

/** 把一条签到结果并回它所在的行（只改 checkin，不动额度）。 */
export function mergeClaim(rows, result) {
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


export function createUseHubStatus(react, api = hubApi) {
  return function useHubStatus(live) {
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
          const response = await api.status(live && auto, controller.signal);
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
  };
}
