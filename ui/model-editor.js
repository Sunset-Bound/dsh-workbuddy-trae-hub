export function createModelEditor(react, S) {
  const h = react.createElement;
  return function ModelEditor({ row, open, t, save, busy }) {
    const [draft, setDraft] = react.useState(new Map());
    const [query, setQuery] = react.useState("");
    const [filter, setFilter] = react.useState("any");
    const [failed, setFailed] = react.useState(false);
    if (!open) return null;
    const models = row.models ?? [];
    const hidden = m => draft.get(m.id) ?? (m.disabled === true);
    const changed = models.filter(m => hidden(m) !== (m.disabled === true));
    const term = query.trim().toLowerCase();
    const visible = models.filter(m =>
      [m.name, m.id, m.rate].some(s => s?.toLowerCase().includes(term)) &&
      (filter === "any" || (filter === "off") === hidden(m)));
    const edit = (items, disabled) => {
      setFailed(false);
      setDraft(old => {
        const next = new Map(old);
        for (const m of items) {
          if (disabled === (m.disabled === true)) next.delete(m.id);
          else next.set(m.id, disabled);
        }
        return next;
      });
    };
    const reset = () => { setDraft(new Map()); setFailed(false); };
    const commit = async () => {
      setFailed(false);
      try {
        await save(row, changed.map(m => ({ id: m.id, disabled: hidden(m) })));
        reset();
      } catch { setFailed(true); }
    };
    const button = (label, action, disabled) => h("button", {
      type: "button", style: S.chip, disabled: busy || disabled, onClick: action,
    }, label);
    const bar = { ...S.modelItem, flexWrap: "wrap", cursor: "default" };
    return h("div", { style: { display: "grid", gap: 6, minWidth: 0 } },
      h("div", { style: bar },
        h("input", { type: "search", style: { flex: 1, minWidth: 90 }, value: query,
          placeholder: t("modelSearch"), "aria-label": t("modelSearch"),
          onChange: e => setQuery(e.target.value) }),
        h("select", { value: filter, "aria-label": t("modelFilter"), onChange: e => setFilter(e.target.value) },
          ...["any", "on", "off"].map(k => h("option", { key: k, value: k }, t("model_" + k)))),
        h("span", { style: S.muted }, visible.length + "/" + models.length)),
      h("div", { style: bar },
        button(t("pickMatches"), () => edit(visible, false), !visible.length),
        button(t("dropMatches"), () => edit(visible, true), !visible.length)),
      h("div", { style: S.modelList },
        !visible.length && h("span", { style: S.muted }, t("noMatches")),
        ...visible.map(m => h("label", { key: m.id, style: S.modelItem, title: m.id },
          h("input", { type: "checkbox", checked: !hidden(m), disabled: busy,
            onChange: () => edit([m], !hidden(m)) }),
          h("span", { style: S.modelName }, m.name),
          m.rate && h("span", { style: S.muted }, m.rate),
          h("span", { style: S.modelId }, m.id)))),
      h("div", { style: bar },
        h("span", { role: "status" }, t("modelsSelected", {
          selected: String(models.filter(m => !hidden(m)).length), count: String(models.length) })),
        button(t("saveModels") + " (" + changed.length + ")", commit, !changed.length),
        button(t("resetModels"), reset, !draft.size)),
      failed && h("div", { role: "alert" }, t("modelsFailed")));
  };
}
