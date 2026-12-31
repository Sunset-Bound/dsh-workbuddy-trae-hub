export function accessDenial(status, data) {
  if (![200,401,403].includes(status)) return;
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
  if (status !== 403 && !rejected && !marker) {
    if (status === 401 && code === 4011)
      return {ok:false,status:429,kind:"rate_limit",upstreamCode:4011,message:"Trae 返回请求限制（4011）。"};
    return;
  }
  const reason = [status === 200 ? "响应内拒绝" : "HTTP " + status, code, marker?.toUpperCase()].filter(Boolean).join(" / ");
  return { ok: false, status: 403, kind: "trae_access_denied", upstreamCode: code, message: "TRAE 拒绝了当前聊天请求（" + reason + "）。请在 TRAE 官方客户端用同一账号核实该模型是否可用。若可用，请在渠道中心核对登录账号及产品版本，刷新模型目录。" };
}
