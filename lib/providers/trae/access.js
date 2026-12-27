export function accessDenial(status, data) {
  if (status !== 403 && status !== 200) return;
  let obj = data;
  if (typeof data === "string") {
    try {
      obj = JSON.parse(data);
    } catch {
    }
  }
  const rawCode = Number(obj?.error?.code ?? obj?.code);
  const code = Number.isSafeInteger(rawCode) && rawCode > 0 ? rawCode : void 0;
  const text = [obj?.message, obj?.msg, obj?.error?.message, obj?.error?.msg, typeof obj?.error === "string" ? obj.error : "", typeof obj === "string" ? obj : ""].join(" ");
  const rejected = /\baccess_rejected\b(?:\s*\[\s*(U\d{3})\s*\])?/i.exec(text);
  const marker = rejected?.[1] ?? (code === 4011 && /\bU002\b/i.test(text) ? "U002" : void 0);
  if (status !== 403 && !rejected && !marker) return;
  const reason = [status === 403 ? "HTTP 403" : "响应内拒绝", code, marker?.toUpperCase()].filter(Boolean).join(" / ");
  return { ok: false, status: 403, kind: "trae_access_denied", upstreamCode: code, message: "TRAE 拒绝了当前聊天请求（" + reason + "）。已停止重试。请在 TRAE 官方客户端核对该模型的使用权限。要继续本次会话，可手动选择其他已授权渠道。" };
}
