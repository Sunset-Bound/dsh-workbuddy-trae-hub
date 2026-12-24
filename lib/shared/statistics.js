// Aggregate a bounded window in one pass. Scratch columns are local to this
// invocation, so ordering one column cannot mutate request history or trends.
const numeric = (a, b) => a - b;
function quantile(sorted, p = 0.5) {
  return sorted.length ? Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 10) / 10 : null;
}
export function aggregate(row, now) {
  const first = [],
    duration = [],
    text = [],
    cps = [],
    tps = [],
    prepare = [],
    wait = [],
    gap = [],
    tail = [],
    trend = [];
  const failures = new Map();
  let last,
    requests = 0,
    successes = 0,
    input = null,
    output = null,
    reported = 0,
    eligible = 0,
    cached = 0;
  for (const s of row.samples) {
    if (s.at <= now - 3600000) continue;
    last = s;
    requests++;
    if (s.outcome !== "ok") {
      failures.set(s.outcome, (failures.get(s.outcome) ?? 0) + 1);
      trend.push(null);
      continue;
    }
    successes++;
    trend.push(Math.round(s.first));
    if (Number.isFinite(s.first)) first.push(s.first);
    if (Number.isFinite(s.duration)) duration.push(s.duration);
    if (Number.isFinite(s.firstText)) text.push(s.firstText);
    if (Number.isFinite(s.cps)) cps.push(s.cps);
    if (Number.isFinite(s.speed)) tps.push(s.speed);
    if (Number.isFinite(s.prepare)) prepare.push(s.prepare);
    if (Number.isFinite(s.wait)) wait.push(s.wait);
    if (Number.isFinite(s.gap)) gap.push(s.gap);
    if (Number.isFinite(s.tail)) tail.push(s.tail);
    if (s.input !== undefined) input = (input ?? 0) + s.input;
    if (s.output !== undefined) {
      reported++;
      output = (output ?? 0) + s.output;
    }
    if (s.input > 0 && s.cache <= s.input) {
      eligible += s.input;
      cached += s.cache;
    }
  }
  for (const column of [first, duration, text, cps, tps, prepare, wait, gap, tail])
    if (column.length > 1) column.sort(numeric);
  let tpm = null;
  for (const second of row.minute) tpm = (tpm ?? 0) + second.tokens;
  return {
    provider: row.provider,
    model: row.model,
    active: row.active,
    requests,
    successes,
    failures: Object.fromEntries(failures),
    cooldownUntil: row.until > now ? row.until : null,
    cooldownReason: row.until > now ? row.reason : null,
    compaction: last?.compaction,
    last: last?.outcome ?? null,
    updated: last?.at ?? null,
    health: row.until > now ? "cooldown" : !last ? "new" : last.outcome === "ok" ? "healthy" : "degraded",
    maxMode: last?.maxMode,
    prepare50: quantile(prepare),
    wait50: quantile(wait),
    gap95: quantile(gap, 0.95),
    tail50: quantile(tail),
    text50: quantile(text),
    ttft50: quantile(first),
    ttft95: quantile(first, 0.95),
    duration50: quantile(duration),
    duration95: quantile(duration, 0.95),
    cps: quantile(cps),
    textSamples: cps.length,
    tps: quantile(tps),
    speedSamples: tps.length,
    tpm,
    trend: trend.slice(-16),
    input,
    output,
    reported,
    cachePercent: eligible ? Math.round((1000 * cached) / eligible) / 10 : null,
  };
}
