export function createPerformanceView(react, S) {
  function PerformanceView({ t, refreshId, onAuth }) {
    const h = react.createElement;
    const [rows, setRows] = react.useState(null);
    const [error, setError] = react.useState(false);
    const [filter, setFilter] = react.useState("");
    const [activeOnly, setActiveOnly] = react.useState(false);
    const [issues, setIssues] = react.useState(false);
    const [sort, setSort] = react.useState("recent");
    const [history, setHistory] = react.useState(false);
    react.useEffect(() => {
      if (history) return;
      const controller = new AbortController();
      let pending = false;
      const load = async () => {
        if (document.hidden || pending) return;
        pending = true;
        try {
          const response = await fetch("/plugins/dsh-connect/performance", {
            cache: "no-store",
            credentials: "same-origin",
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          });
          if (!response.ok) throw Error();
          const doc = await response.json();
          if (!Array.isArray(doc.rows)) throw Error();
          if (!controller.signal.aborted) {
            setRows(doc.rows);
            setError(false);
          }
        } catch {
          if (!controller.signal.aborted) setError(true);
        } finally {
          pending = false;
        }
      };
      void load();
      const id = setInterval(load, 3000);
      document.addEventListener("visibilitychange", load);
      return () => {
        clearInterval(id);
        controller.abort();
        document.removeEventListener("visibilitychange", load);
      };
    }, [refreshId, history]);
    // An explicit local snapshot is kept separate from live routing statistics.
    const snapshotKey = "dsh-channel-hub.performance.v1";
    const [saved, setSaved] = react.useState(() => {
      try {
        const s = JSON.parse(localStorage.getItem(snapshotKey));
        return Number.isFinite(s?.at) &&
          Array.isArray(s.rows) &&
          s.rows.every((x) => x && typeof x.model === "string" && typeof x.provider === "string")
          ? s
          : null;
      } catch {
        return null;
      }
    });
    const [storageError, setStorageError] = react.useState(false);
    const save = (value) => {
      try {
        if (value) localStorage.setItem(snapshotKey, JSON.stringify(value));
        else localStorage.removeItem(snapshotKey);
        setSaved(value);
        setHistory(false);
        setStorageError(false);
      } catch {
        setStorageError(true);
      }
    };
    const reference = react.useMemo(
      () => new Map((saved?.rows ?? []).map((row) => [row.provider + "|" + row.model, row])),
      [saved],
    );
    function comparison(r) {
      const old = reference.get(r.provider + "|" + r.model);
      if (history || !old || !Number.isFinite(old.ttft50) || !Number.isFinite(r.ttft50)) return null;
      const change = Math.round((r.ttft50 - old.ttft50) * 10) / 10;
      return cell(t("perfCompare"), (change > 0 ? "+" : "") + num(change, " ms"));
    }
    const data = history && saved ? saved.rows : (rows ?? []);
    const filtered = data.filter((r) =>
      (r.provider + " " + r.model).toLowerCase().includes(filter.trim().toLowerCase()),
    );
    const unhealthy = filtered.filter((r) => r.health === "cooldown" || r.health === "degraded");
    const matches = activeOnly && !history ? filtered.filter(r => r.active) : issues ? unhealthy : filtered;
    const totals = filtered.reduce((a, r) => ({
      active: a.active + (r.active || 0),
      requests: a.requests + (r.requests || 0),
      successes: a.successes + (r.successes || 0),
    }), { active: 0, requests: 0, successes: 0 });
    if (sort !== "recent")
      matches.sort((a, b) =>
        sort === "ttft" ? (a.ttft50 ?? Infinity) - (b.ttft50 ?? Infinity) : (b.tps ?? -1) - (a.tps ?? -1),
      );
    const num = (n, unit = "") => (n == null ? "—" : n.toLocaleString() + unit);
    const cell = (label, value) =>
      h(
        "div",
        { key: label, style: { minWidth: 0 } },
        h("div", { style: { ...S.muted, fontSize: 11 } }, label),
        h(
          "strong",
          { style: { fontVariantNumeric: "tabular-nums", fontSize: 14, overflowWrap: "anywhere" } },
          value,
        ),
      );
    const grid = {
      display: "grid",
      gap: "10px 8px",
      gridTemplateColumns: "repeat(auto-fit,minmax(110px,1fr))",
      marginTop: 10,
    };
    function outcome(key) {
      const names = {
        quota: "perfQuota", device: "perfDevice", ok: "perfOk", auth: "perfAuth", limited: "perfLimit", transport: "perfTransport",
        "first-timeout": "perfFirstTimeout", "idle-timeout": "perfIdleTimeout",
        "stream-error": "perfStream", empty: "perfEmptyBody", truncated: "perfCut", upstream: "perfUpstream", "access-denied": "perfAccessDenied",
      };
      return t(Object.hasOwn(names, key) ? names[key] : "perfUnknown");
    }
    function guidance(row) {
      if (!["cooldown", "degraded"].includes(row.health)) return null;
      const reason = row.cooldownReason ?? row.last;
      const hint = reason === "device" ? "perfDeviceHelp" : reason === "quota" ? "perfQuotaHelp"
        : reason === "auth" ? "perfAuthHelp" : reason === "limited" ? "perfLimitHelp"
        : ["first-timeout", "idle-timeout", "transport"].includes(reason) ? "perfTimeHelp" : "perfOtherHelp";
      const seconds = Math.ceil((row.cooldownUntil - (history ? saved.at : Date.now())) / 1000);
      return h("div", { style: { marginTop: 10, padding: 10, borderRadius: 8, background: "rgba(213,139,28,.11)", fontSize: 12, lineHeight: 1.6 } },
        row.cooldownReason && h("strong", null, t("perfReason") + " · " + outcome(reason)
          + (seconds > 0 ? "  /  " + t("perfRemaining") + " " + seconds + " s" : "")),
        h("div", null, t(hint)),
        !history && ["device", "auth"].includes(reason) && onAuth &&
          h("button", { type: "button", style: S.linkBtn, onClick: onAuth }, t("authTitle")));
    }
    function trend(row) {
      if (!Array.isArray(row.trend) || !row.trend.length) return null;
      const values = row.trend.slice(-16);
      const peak = Math.max(1, ...values.filter(Number.isFinite));
      const labels = values.map((v) => Number.isFinite(v) ? num(v, " ms") : "×");
      return h("div", { style: { marginTop: 12 } },
        h("div", { style: { ...S.muted, fontSize: 11 } }, t("perfTrend")),
        h("div", { role: "img", "aria-label": t("perfTrend") + " · " + labels.join(", "),
          style: { display: "flex", alignItems: "end", gap: 3, height: 34, marginTop: 4 } },
          ...values.map((v, i) => h("span", { key: i, title: labels[i], style: {
            flex: 1, maxWidth: 22, borderRadius: 3, textAlign: "center", fontSize: 12,
            height: Number.isFinite(v) ? Math.max(3, Math.round(v / peak * 32)) : 18,
            background: Number.isFinite(v) ? "#219887" : "#efa644", color: "#30210a",
          } }, Number.isFinite(v) ? null : "×"))));
    }
    return h(
      "section",
      { "aria-label": t("perfTitle"), style: { display: "grid", gap: 10 } },
      h("div", { style: { ...S.muted, fontSize: 12, lineHeight: 1.5 } }, t("perfHint")),
      h(
        "div",
        { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
        !history &&
          h(
            "button",
            {
              type: "button",
              style: S.chip,
              disabled: !rows?.length,
              onClick: () => save({ at: Date.now(), rows }),
            },
            t(saved ? "perfReplace" : "perfSave"),
          ),
        saved &&
          h(
            "button",
            { type: "button", style: S.chip, onClick: () => setHistory(!history) },
            t(history ? "perfLive" : "perfSaved") + " · " + new Date(saved.at).toLocaleString(),
          ),
        saved && h("button", { type: "button", style: S.chip, onClick: () => save(null) }, t("perfDelete")),
        storageError && h("span", { role: "alert" }, t("perfStorageError")),
      ),
      history && saved && h("strong", null, t("perfSaved") + " · " + new Date(saved.at).toLocaleString()),
      h(
        "div",
        { style: { display: "flex", gap: 8 } },
        h("input", {
          type: "search",
          value: filter,
          placeholder: t("perfFilter"),
          "aria-label": t("perfFilter"),
          onChange: (e) => setFilter(e.target.value),
          style: { ...S.chip, flex: 1, minWidth: 0, textAlign: "left", cursor: "text" },
        }),
        h(
          "select",
          {
            style: { ...S.chip, cursor: "pointer" },
            "aria-label": t("perfSort"),
            value: sort,
            onChange: (e) => setSort(e.target.value),
          },
          ...["recent", "ttft", "tps"].map((k) => h("option", { key: k, value: k }, t("perf_" + k))),
        ),
      ),
      filtered.length > 0 && h("div", { style: { ...grid, marginTop: 0, padding: 10, borderRadius: 10, background: "rgba(130,140,150,.09)" } },
        cell(t("perfSuccess"), totals.successes + " / " + totals.requests),
        cell(t("perfActive"), totals.active),
        cell(t("perfGroups"), unhealthy.length + " / " + filtered.length)),
      !history && (data.length > 0 || activeOnly) && h("button", {
        type:"button", "aria-pressed":activeOnly, style:{...S.chip,justifySelf:"start",
          ...(activeOnly ? {background:"rgba(33,152,135,.18)"} : {})},
        onClick:()=>{setActiveOnly(!activeOnly);setIssues(false);}
      },t("perfLiveOnly")+" · "+totals.active),
      (data.length > 0 || issues) && h("label", { style: { fontSize: 12, cursor: "pointer" } },
        h("input", { type: "checkbox", checked: issues, onChange: (e) => {setIssues(e.target.checked);setActiveOnly(false);} }),
        t("perfIssues")),
      error && !history ? h("div", { role: "alert" }, t("loadFailed")) : null,
      !matches.length && (!error || history)
        ? h(
            "div",
            { style: { ...S.muted, padding: "20px 0" } },
            t(!rows && !history ? "loading" : filter || issues || (activeOnly && !history) ? "perfNoMatch" : "perfEmpty"),
          )
        : null,
      ...matches.map((r) =>
        h(
          "article",
          {
            key: r.provider + "|" + r.model,
            style: { border: "1px solid rgba(130,140,150,.32)", borderRadius: 12, padding: 12 },
          },
          !history && !error && r.live && h("div", {style:{display:"flex",gap:8,flexWrap:"wrap",
            fontSize:12,padding:"7px 10px",marginBottom:8,borderRadius:7,
            background:r.live.idle>=15000?"rgba(226,155,44,.16)":"rgba(33,152,135,.12)",fontVariantNumeric:"tabular-nums"}},
            h("strong",null,t("perfStage_"+r.live.phase)), t("perfElapsed")+" "+Math.floor(r.live.elapsed/1000)+" s",
            r.live.phase!=="waiting" && t("perfQuiet")+" "+Math.floor(r.live.idle/1000)+" s",
            r.active>1 && t("perfLongest")),
          h(
            "div",
            { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
            h("strong", { style: { overflowWrap: "anywhere", flex: 1 } }, r.model),
            h(
              "span",
              {
                style: {
                  fontSize: 12,
                  color: r.health === "healthy" ? "#16976a" : r.health === "new" ? "inherit" : "#be761b",
                },
              },
              t("perf_" + r.health),
            ),
          ),
          h(
            "div",
            { style: { ...S.muted, fontSize: 12 } },
            r.provider + " · " + r.mode + " · " + t("perfActive") + " " + r.active,
          ),
          h(
            "div",
            { style: grid },
            cell("TTFT P50 / P95", num(r.ttft50) + " / " + num(r.ttft95, " ms")),
            cell(t("perfText"), num(r.text50, " ms")),
            cell(t("perfCps"), num(r.cps) + (r.textSamples ? " (n=" + r.textSamples + ")" : "")),
            r.maxMode !== undefined && cell(t("perfWindow"), r.maxMode ? "Max" : "Normal"),
            cell("Tokens/s · P50", num(r.tps) + (r.speedSamples ? " (n=" + r.speedSamples + ")" : "")),
            cell("TPM · 60s", num(r.tpm)),
            cell(
              t("perfSuccess"),
              r.requests
                ? Math.round((100 * r.successes) / r.requests) + "% (" + r.successes + "/" + r.requests + ")"
                : "—",
            ),
            cell(t("perfDuration"), num(r.duration50) + " / " + num(r.duration95, " ms")),
            cell(t("perfCache"), num(r.cachePercent, "%")),
            cell(t("perfTokens"), num(r.input) + " / " + num(r.output)),
            cell(t("perfLast"), r.last ? outcome(r.last) : "—"),
            comparison(r),
          ),
          r.compaction && h("div", { style: { ...S.muted, fontSize: 12, marginTop: 10 } },
            t("perfTrim") + " · " + (r.compaction.before / 1048576).toFixed(2) + " → " +
            (r.compaction.after / 1048576).toFixed(2) + " MiB · " +
            t("perfTrimText") + " × " + r.compaction.texts + " · " + t("perfTrimImages") + " × " + r.compaction.images),
          guidance(r),
          trend(r),
          r.failures && Object.keys(r.failures).length > 0 &&
            h("div", { style: { ...S.muted, fontSize: 12, marginTop: 8 } },
              t("perfErrors") + " · " + Object.entries(r.failures).map(([k, n]) => outcome(k) + " × " + n).join(" / ")),
          h(
            "details",
            { style: { marginTop: 10 } },
            h("summary", { style: { ...S.muted, cursor: "pointer" } }, t("perfPhases")),
            h(
              "div",
              { style: grid },
              cell(t("perfPrep"), num(r.prepare50, " ms")),
              cell(t("perfWait"), num(r.wait50, " ms")),
              cell(t("perfGap"), num(r.gap95, " ms")),
              cell(t("perfTail"), num(r.tail50, " ms")),
            ),
          ),
        ),
      ),
    );
  }

  return PerformanceView;
}
