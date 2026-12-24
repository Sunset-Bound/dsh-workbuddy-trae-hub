// Only touch a request-local copy after provider-specific normalization.
// This is a wire byte budget, independent of context tokens and the upload limit.
export const MAX_WIRE = 8 * 1024 * 1024;
const marker = "\n[…渠道中心因请求过大省略中段，必要时请分段重读原始内容…]\n";
const imageNote = { type: "text", text: "[渠道中心因请求过大省略历史图片，请按需重新读取]" };
const size = (value) => Buffer.byteLength(JSON.stringify(value));
export class ContextLimit extends Error {}

export function isContextLimit(result) {
  return result.status === 413 || (result.status === 422 &&
    typeof result.message === "string" && result.message.includes("bili_gate_oversize_refusal_unattributed_bytes"));
}

export const limitHint = "请求超出可发送大小。请缩小或分批附图、分段读取文件，或压缩历史后新建会话。仅发送“继续”会携带原有历史。";

function excerpt(text, chars) {
  let left = Math.floor(chars / 2), right = text.length - left;
  const low = (i) => (text.charCodeAt(i) & 0xfc00) === 0xdc00;
  if (low(left)) left--;
  if (low(right)) right++;
  return text.slice(0, left) + marker + text.slice(right);
}

export function fitChat(payload, wire, report, limit = MAX_WIRE) {
  // JSON.stringify escapes lone surrogates, so three bytes per code unit is a safe upper bound.
  if (wire.length * 3 <= limit) return wire;
  const before = Buffer.byteLength(wire);
  if (before <= limit) return wire;
  const messages = payload.messages;
  if (process.env.DSH_HUB_CONTEXT_MODE === "strict" || !Array.isArray(messages)) throw new ContextLimit(limitHint);
  const goal = limit - Math.min(65536, Math.floor(limit / 32));
  let bytes = before, texts = 0, images = 0;
  const lastTool = messages.findLastIndex((m) => m?.role === "tool" || m?.role === "function");
  const lastUser = messages.findLastIndex((m) => m?.role === "user");
  const lastImage = messages.findLastIndex((m) =>
    Array.isArray(m?.content) && m.content.some((p) => p?.type === "image_url"));

  function shorten(obj, key) {
    const text = obj[key];
    if (typeof text !== "string" || text.length <= 512) return;
    const old = size(text);
    const target = old - (bytes - goal);
    let chars = Math.max(256, Math.floor(text.length * (target - size(marker)) / old));
    let next = excerpt(text, chars), length = size(next);
    // Escaping and non-ASCII characters can be concentrated at either end.
    if (length > target && bytes - old + length > limit && chars > 256) {
      chars = Math.max(256, Math.floor(chars * Math.max(0, target - size(marker)) / length));
      next = excerpt(text, chars);
      length = size(next);
      if (length > target && bytes - old + length > limit && chars > 256) {
        // Each removed code unit frees at least one JSON byte.
        next = excerpt(text, Math.max(256, chars - (length - target) - 4));
        length = size(next);
      }
    }
    if (length >= old) return;
    obj[key] = next;
    bytes -= old - length;
    texts++;
  }
  // Keep roles, IDs, arguments, tool definitions and system/user text intact.
  // Never splice image data or split a tool call from its result.
  for (const phase of ["oldTools", "assistant", "media", "currentTool"]) {
    if (bytes <= limit) break;
    for (let i = 0; i < messages.length && bytes > goal; i++) {
      const m = messages[i];
      if (!m) continue;
      const tool = m.role === "tool" || m.role === "function";
      if (phase === "media") {
        if (i >= lastImage || (m.role === "user" && i >= lastUser) ||
            !(tool || m.role === "assistant" || m.role === "user") || !Array.isArray(m.content)) continue;
        for (let j = 0; j < m.content.length && bytes > goal; j++) {
          const part = m.content[j];
          if (part?.type !== "image_url" || typeof part.image_url?.url !== "string" ||
              !part.image_url.url.startsWith("data:image/")) continue;
          const saved = size(part) - size(imageNote);
          if (saved <= 0) continue;
          m.content[j] = imageNote;
          bytes -= saved;
          images++;
        }
        continue;
      }
      if (phase === "oldTools" ? !tool || i === lastTool :
          phase === "assistant" ? m.role !== "assistant" || i >= lastUser :
          !tool || i !== lastTool) continue;
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (bytes <= goal) break;
          if (part?.type === "text") shorten(part, "text");
        }
      } else shorten(m, "content");
    }
  }
  if (bytes > limit) throw new ContextLimit(limitHint);
  const body = JSON.stringify(payload);
  const after = Buffer.byteLength(body);
  if (after > limit) throw new ContextLimit(limitHint);
  report?.({ before, after, texts, images });
  return body;
}
