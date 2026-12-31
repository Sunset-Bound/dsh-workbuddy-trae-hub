import { aggregate } from "./statistics.js";
// Bounded, process-local statistics. Never store payloads or account material.
const series = new Map();
const summaries = new WeakMap();
const limit = 256;
const clean = (value) => (typeof value === "string" && /^[\w.:@/+~-]{1,128}$/.test(value) ? value : "other");
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : undefined);
function bucket(provider, model) {
  const id = clean(provider),
    name = clean(model),
    key = id + "|" + name;
  let row = series.get(key);
  if (!row) {
    if (series.size >= limit) {
      const free = [...series].find(([, r]) => !r.active);
      if (free) series.delete(free[0]);
      else return { provider: id, model: name, active: 0, samples: [], minute: [], failures: 0, until: 0 };
    }
    row = { provider: id, model: name, active: 0, samples: [], minute: [], failures: 0, until: 0 };
  }
  series.delete(key);
  series.set(key, row);
  return row;
}
function trim(row, now) {
  while (row.minute.length && row.minute[0].at <= now - 60) row.minute.shift();
}
export function startMeasurement(provider, model, start = performance.now()) {
  const row = bucket(provider, model);
  row.active++;
  const live = { start, last: start, phase: "waiting" };
  (row.live ??= new Set()).add(live);
  const epoch = row.epoch ?? 0;
  let compaction, firstText,
    lastText,
    visible = 0,
    dispatched,
    gap,
    maxMode,
    first,
    last,
    usage,
    end = false;
  return {
    dispatched(now = performance.now()) {
      dispatched ??= now;
    },
    compacted(value) {
      compaction = value;
    },
    contextMode(value) {
      maxMode = value;
    },
    text(now = performance.now(), text = "") {
      // The first chunk was already present when the clock started.
      if (firstText === undefined) firstText = now;
      else {
        // Most fragments contain only BMP characters. Count paired surrogates once.
        visible += text.length;
        if (/[\uD800-\uDBFF]/.test(text)) {
          for (let i = 0; i < text.length; i++) {
            if (text.codePointAt(i) > 0xffff) {
              visible--;
              i++;
            }
          }
        }
      }
      lastText = now;
    },
    content(now = performance.now(), phase = "writing") {
      live.last = now;
      live.phase = phase;
      if (last !== undefined) gap = Math.max(gap ?? 0, now - last);
      first ??= now;
      last = now;
    },
    usage(value) {
      if (value && typeof value === "object")
        usage = {
          input: count(value.prompt_tokens),
          output: count(value.completion_tokens),
          cache: count(value.prompt_tokens_details?.cached_tokens),
        };
    },
    finish(outcome, now = performance.now(), wall = Date.now(), retryMs = 60000) {
      if (end) return;
      end = true;
      row.active--;
      row.live.delete(live);
      if (outcome === "cancelled") return;
      if (outcome === "ok" && first === undefined) outcome = "empty";
      const ok = outcome === "ok";
      const output = usage?.output;
      const speed = ok && output > 1 && last - first >= 20 ? ((output - 1) * 1000) / (last - first) : undefined;
      const span = lastText - firstText;
      const cps = ok && span >= 500 && visible >= 200 ? (visible * 1000) / span : undefined;
      const sample = {
        compaction,
        cps,
        gap,
        prepare: dispatched === undefined ? undefined : dispatched - start,
        wait: first === undefined || dispatched === undefined ? undefined : first - dispatched,
        tail: last === undefined ? undefined : now - last,
        at: wall,
        maxMode,
        firstText: firstText === undefined ? undefined : firstText - start,
        outcome,
        first: first === undefined ? undefined : first - start,
        duration: now - start,
        speed,
        ...usage,
      };
      summaries.delete(row);
      row.samples.push(sample);
      if (row.samples.length > 64) row.samples.shift();
      const at = Math.floor(wall / 1000);
      trim(row, at);
      if (ok && output !== undefined) {
        if (row.minute.at(-1)?.at !== at) row.minute.push({ at, tokens: 0 });
        row.minute.at(-1).tokens += output;
      }
      // Only a request started after the latest failure can prove recovery.
      if (ok) {
        if (epoch === (row.epoch ?? 0)) {
          row.failures = 0;
          row.until = 0;
        }
        return;
      }
      if (outcome === "transport" && /^trae/i.test(row.provider)) return;
      row.epoch = (row.epoch ?? 0) + 1;
      if (wall - row.failedAt >= 3600000) row.failures = 0;
      row.failedAt = wall;
      const delay = ["auth", "quota"].includes(outcome) ? 300000
        : outcome === "limited" ? retryMs
        : outcome === "device" ? 60000
        : ++row.failures >= 3 ? 60000 : 0;
      if (delay && wall + delay > row.until) {
        row.until = wall + delay;
        row.reason = outcome;
      }
    },
  };
}
export function summarizePerformance(row, now = Date.now()) {
  trim(row, Math.floor(now / 1000));
  return aggregate(row, now);
}
// Percentile sorting is shared by routing and the dashboard. Expire at the
// first window boundary, even if there are no further requests.
function snapshot(row, now) {
  let entry = summaries.get(row);
  if (!entry || now < entry.at || now >= entry.until) {
    let until = row.until > now ? row.until : Infinity;
    const value = summarizePerformance(row, now);
    for (const sample of row.samples) {
      const expiry = sample.at + 3600000;
      if (expiry > now) until = Math.min(until, expiry);
    }
    if (row.minute.length) until = Math.min(until, (row.minute[0].at + 60) * 1000);
    entry = { at: now, until, value };
    summaries.set(row, entry);
  }
  return { ...entry.value, compaction: entry.value.compaction && { ...entry.value.compaction }, failures: { ...entry.value.failures }, active: row.active, trend: entry.value.trend.slice() };
}
export function performanceSnapshot(now = Date.now()) {
  return [...series.values()]
    .map((r) => {
      const result = snapshot(r, now);
      if (r.live?.size) {
        const tick = performance.now();
        let oldest;
        for (const item of r.live) if (!oldest || item.last < oldest.last) oldest = item;
        result.live = { phase: oldest.phase, elapsed: Math.max(0, Math.round(tick - oldest.start)),
          idle: Math.max(0, Math.round(tick - oldest.last)) };
      }
      return result;
    })
    .filter((r) => r.active || r.requests)
    .reverse();
}
export function measureRoute(provider, model) {
  const r = series.get(clean(provider) + "|" + clean(model));
  return r ? snapshot(r, Date.now()) : undefined;
}
export function resetProvider(id) {
  for (const [key, row] of series) if (row.provider === id) series.delete(key);
}
export function resetPerformance() {
  for (const [key, row] of series) if (!row.active) series.delete(key);
}
