import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ContextLimit, fitChat } from "../../shared/budget.js";

// Only tool text participates in the soft budget. Instruction size, image data,
// assistant calls and pairing metadata cannot evict the most recent tool result.
export function compactToolText(messages, limit, report) {
  if (!Array.isArray(messages) || process.env.DSH_HUB_CONTEXT_MODE === "strict") return messages;
  const items = [];
  const positions = [];
  function add(i, j, content) {
    if (typeof content !== "string" || !content.length) return;
    items.push({ role: "tool", content });
    positions.push([i, j]);
  }
  messages.forEach((m, i) => {
    if (m?.role !== "tool" && m?.role !== "function") return;
    if (!Array.isArray(m.content)) return add(i, -1, m.content);
    m.content.forEach((p, j) => add(i, j, typeof p === "string" ? p : p?.type === "text" ? p.text : undefined));
  });
  if (!items.length) return messages;
  const payload = { messages: items };
  const wire = JSON.stringify(payload);
  if (Buffer.byteLength(wire) <= limit) return messages;
  // This is a soft target. Even when minimum excerpts exceed it, retain
  // the complete set of tool pairs and leave hard limits to the transport.
  let stats;
  try {
    fitChat(payload, wire, value => { stats = value; }, limit);
  } catch (error) {
    if (!(error instanceof ContextLimit)) throw error;
    const after = Buffer.byteLength(JSON.stringify(payload));
    const before = Buffer.byteLength(wire);
    if (after >= before) return messages;
    const texts = items.filter(({content}, n) => {
      const [i, j] = positions[n];
      const part = j < 0 ? messages[i].content : messages[i].content[j];
      return content !== (typeof part === "string" ? part : part.text);
    }).length;
    stats = { before, after, texts, images: 0 };
  }
  report?.(stats);
  const copy = messages.slice();
  payload.messages.forEach(({ content }, n) => {
    const [i, j] = positions[n];
    const original = messages[i];
    if (j < 0) copy[i] = { ...original, content };
    else {
      if (copy[i] === original) copy[i] = { ...original, content: original.content.slice() };
      const p = original.content[j];
      copy[i].content[j] = typeof p === "string" ? content : { ...p, text: content };
    }
  });
  return copy;
}

// Limit older tool output only. Preserve the two newest tool batches,
 // including all parallel results, and never modify DSH's stored history.
export function fastTaskHistory(messages, report) {
  if (process.env.DSH_HUB_CONTEXT_MODE === "strict") return messages;
  let groups = 0, inBatch = false, cut = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]?.role;
    const tool = role === "tool" || role === "function";
    if (tool && !inBatch && ++groups === 3) cut = i + 1;
    inBatch = tool;
  }
  if (groups < 5) return messages;
  const old = messages.slice(0, cut);
  const smaller = compactToolText(old, 48 * 1024, report);
  return smaller === old ? messages : smaller.concat(messages.slice(cut));
}

// Keep only bounded, short-lived fingerprints. Never store prompts or tool results.
const recent = new Map();
const timeout = r => !r.ok && r.status === 504 && r.kind === "upstream";
export async function openTrae(send, messages, signal, report, scope = {}) {
  const { session, account, model, channel } = scope;
  const id = typeof session === "string" && session.trim() && session.length <= 256
    ? createHash("sha256").update(JSON.stringify([channel, account, model, session])).digest("hex")
    : undefined;
  const saved = recent.get(id);
  const budget = saved?.until > Date.now() ? saved.budget : 0;
  const first = await send(budget ? compactToolText(messages, budget, report) : messages);
  if (!timeout(first) || signal?.aborted) return first;
  await delay(900, undefined, { signal });
  const nextBudget = budget ? Math.max(32 * 1024, budget / 2) : 96 * 1024;
  const smaller = compactToolText(messages, nextBudget, report);
  signal?.throwIfAborted();
  const next = await send(smaller);
  if (next.ok && id && smaller !== messages && !signal?.aborted) {
    if (recent.size >= 256) recent.delete(recent.keys().next().value);
    recent.set(id, { until: Date.now() + 15 * 60_000, budget: nextBudget });
  }
  if (timeout(next)) {
    return { ...next, message: "Trae 网关连续两次超时，已停止重试。请缩小文件读取范围或稍后再试。" };
  }
  return next;
}
