import {createHash} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

const connect = new Set(["EAI_AGAIN","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH","UND_ERR_CONNECT_TIMEOUT"]);
const socket = new Set(["UND_ERR_SOCKET","ECONNRESET","EPIPE"]);
function unwritten(e, depth = 0) {
  if (!e || depth > 5 || e.socket?.bytesWritten > 0 || e.socket?.bytesRead > 0) return false;
  if (Array.isArray(e.errors)) return e.errors.length > 0 && e.errors.every(x => unwritten(x, depth+1));
  if (e.cause) return unwritten(e.cause, depth+1);
  return connect.has(e.code) || (e.syscall === "connect" && ["ETIMEDOUT","ECONNRESET"].includes(e.code))
    || (socket.has(e.code) && e.socket?.bytesWritten === 0 && e.socket?.bytesRead === 0);
}

// Only the opening handshake can be repeated. Never wrap a response reader.
export async function openConnection(send, signal) {
  signal?.throwIfAborted();
  try { return await send(); }
  catch (error) {
    if (signal?.aborted || !unwritten(error)) throw error;
    await delay(350 + Math.floor(Math.random()*300), undefined, {signal});
    signal?.throwIfAborted();
    return send();
  }
}

export function connectionFailure(service, error) {
  const cause = error?.cause ?? error;
  const code = cause?.code;
  const known = connect.has(code) || socket.has(code) ||
    ["ENOTFOUND","ETIMEDOUT","UND_ERR_HEADERS_TIMEOUT","CERT_HAS_EXPIRED","UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code);
  const detail = unwritten(error) ? "连接重试后仍未写入请求，请检查网络或代理" :
    code === "ENOTFOUND" ? "域名解析失败，请检查 DNS 设置" :
    ["CERT_HAS_EXPIRED","UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code) ? "证书验证失败，请检查系统时间与证书" :
    "无法确认是否已提交，未自动重发，请先核对任务与用量";
  return {ok:false, status:0, kind:"network", message:service+" 连接失败 ["+(known ? code : "NETWORK")+"]，"+detail};
}

// Keep upstream account errors separate from the local bearer challenge.
export function channelError(result) {
  if (result.status === 0 && result.kind === "network") return [400,"channel_transport",result.message];
  if (result.status === 403) return [400,"channel_denied","渠道拒绝了访问，请核对服务权限（HTTP 403）。"];
  if (result.status === 401 || ["auth","session_dead"].includes(result.kind))
    return [400,"channel_login_required","渠道登录已失效，请在渠道中心重新授权该账号。"];
}

// Per endpoint and account/model, in memory only. A new login clears the block.
const holds = new WeakMap();
export function denialGuard(endpoint, credential, model) {
  let entries = holds.get(endpoint);
  if (!entries) holds.set(endpoint, entries = new Map());
  const key = JSON.stringify([credential.userId,credential.product?.id,model]);
  const login = createHash("sha256").update(credential.token ?? "").digest("hex");
  return {
    remaining() {
      const row = entries.get(key);
      return row?.login === login ? Math.max(0,Math.ceil((row.until-Date.now())/1000)) : 0;
    },
    reason() { return this.remaining() ? entries.get(key)?.reason : undefined; },
    block(reason) {
      if (entries.size >= 128) entries.delete(entries.keys().next().value);
      entries.set(key,{login,reason,until:Date.now()+60000});
    }
  };
}
