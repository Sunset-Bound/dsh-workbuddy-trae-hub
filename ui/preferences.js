export function createPreferences(react, S) {
  return function Preferences(props) {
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
  };
}
