// DSH uses level names, pi-ai sends wire values. Never advertise implicit defaults.
const levels = { low: "light", high: "high", xhigh: "extra_high" };
export function effortOptions(info, fn) {
  const cfg = info?.reasoningByGroup?.[fn];
  return cfg?.support_thinking && Array.isArray(cfg.options) ? cfg.options : [];
}
export function reasoningFieldsFor(info, fn) {
  const options = effortOptions(info, fn);
  const map = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
  for (const [key, value] of Object.entries(levels)) if (options.includes(value)) map[key] = value;
  return Object.values(map).some(Boolean) ? { reasoning: true, thinkingLevelMap: map } : { reasoning: false };
}
export function resolveEffort(info, fn, requested) {
  const options = effortOptions(info, fn);
  const wire = Object.hasOwn(levels, requested) ? levels[requested] : requested;
  return [wire, info?.reasoningByGroup?.[fn]?.default_level, "light", ...options]
    .find(value => typeof value === "string" && options.includes(value));
}
export function available(info, fn) {
  return !Array.isArray(info.groups) || info.groups.includes(fn);
}

// Clients sometimes remove a function while the channel still names it.
// Switch the whole channel only if its group is absent, never mix per-model settings.
export function activeFunction(product, wanted, models) {
  if (!product.functions.includes(wanted)) return product.defaultFunction;
  if (models.some(m => available(m, wanted))) return wanted;
  return models.some(m => available(m, product.defaultFunction)) ? product.defaultFunction : wanted;
}

function estimate(value) {
  if (!value) return 0;
  if (typeof value === "string") {
    if (value.startsWith("data:image/")) return 1600;
    // Approximate CJK/mixed text without tokenizing full histories on the hot path.
    const bytes = Buffer.byteLength(value);
    return Math.ceil(value.length / 3.5 + (bytes - value.length) * 0.36);
  }
  if (Array.isArray(value)) return value.reduce((n, item) => n + estimate(item) + 4, 0);
  if (typeof value === "object") return estimate(Object.values(value));
  return 1;
}
export function contextPlan(info, fn, request, mode = process.env.DSH_TRAE_CONTEXT) {
  const { dev, max } = info?.contextWindowByGroup?.[fn] ?? {};
  const capable = max > dev && dev > 0 && info?.maxModeByGroup?.[fn] !== false;
  const output = Math.min(request.max_tokens > 0 ? request.max_tokens : 16384, info?.maxTokens ?? 16384);
  const maxMode = capable && mode !== "normal" && (mode === "max" ||
    estimate(request.messages) + estimate(request.tools) + output > dev * 0.95);
  const prompt = info?.promptByGroup?.[fn];
  return { maxMode, promptMaxTokens: maxMode ?
    (prompt > dev && prompt <= max ? prompt : Math.max(dev, max - output)) : undefined };
}
export function contextWindowFor(info, fn, mode = process.env.DSH_TRAE_CONTEXT) {
  const group = info.contextWindowByGroup?.[fn];
  if (mode !== "normal" && info.maxModeByGroup?.[fn] !== false && group?.max > 0) return group.max;
  return group?.dev || info.contextWindow || 128000;
}
