// Standard HTTP negotiation only. Product-specific headers stay with each caller.
export function jsonHeaders(stream = false) {
  return {
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
  };
}

// Some gateways omit the type or label SSE as plain text. Keep those streams readable.
export function responseKind(response) {
  const type = (response.headers?.get?.("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  if (type === "application/json" || type.endsWith("+json")) return "json";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  return "stream";
}

export function rejectHtml(response) {
  void response.body?.cancel().catch(() => {});
  return { ok: false, status: 502, kind: "upstream", message: "Trae 返回了 HTML 页面，未收到聊天事件流" };
}
