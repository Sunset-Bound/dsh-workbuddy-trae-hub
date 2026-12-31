/** 回环主机名白名单（IPv6 两种写法都收）。 */
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Host 头里的主机名：去端口、去大小写、IPv6 方括号保留。
 *
 * `[::1]:3088` → `[::1]`；`127.0.0.1:3088` → `127.0.0.1`；
 * `localhost:abc` → 原样（端口必须是纯数字才剥，否则不猜）。
 */
export function hostnameOfHost(host) {
  const text = String(host ?? "")
    .trim()
    .toLowerCase();
  if (text === "") return "";
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    return end === -1 ? text : text.slice(0, end + 1);
  }
  const colon = text.lastIndexOf(":");
  if (colon === -1) return text;
  // 冒号前还有冒号 = 无方括号的 IPv6，别把最后一段当端口剥掉。
  if (text.slice(0, colon).includes(":")) return text;
  return /^\d+$/.test(text.slice(colon + 1)) ? text.slice(0, colon) : text;
}

/** Host 头是不是回环地址。空/缺失一律 false。 */
export function hostIsLoopback(host) {
  if (host === undefined || host === null || String(host).trim() === "") return false;
  return LOOPBACK_HOSTS.has(hostnameOfHost(host));
}

/**
 * Origin 是回环吗。
 *
 * **缺失即放行**：宿主进程内的 fetch 不带 Origin，而浏览器页面一定带 ——
 * 所以这条规则挡住的是 DNS rebinding/第三方页面，不影响自己人。
 */
export function originIsLoopback(origin) {
  if (origin === undefined || origin === null || String(origin).trim() === "") return true;
  try {
    const { hostname } = new URL(String(origin));
    return LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/** 两条一起判：这是"可以信任的本地调用"吗。所有 /plugins/* 路由都用它。 */
export function loopbackRequest(req) {
  return hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin);
}

/**
 * 从 Host 头得出"回环基址"（`http://127.0.0.1:<port>`），拿不到端口就 undefined。
 *
 * 为什么需要它：面板把状态/签到**扇出**给各渠道自己的 `/plugins/*` 路由，扇出必须
 * 打回**本进程正在监听的端口**。原实现只认 `DSH_PORT`、缺省写死 3079 —— 那是
 * compose 部署的形状（容器里 compose 钉死了 3079）。桌面宿主（`dsh web --port <n>`）
 * 既不设 `DSH_PORT`、端口也不是 3079，于是每一次扇出都打在无人监听的 3079 上，
 * 面板表现为**所有渠道齐刷刷 `fetch failed`**，而各渠道自己的路由其实完全健康
 * （直接 curl 那些路由是 200 signed-in）。凭据、上游、签到逻辑全都没问题，坏的
 * 只是这台"听诊器"接错了管子。
 *
 * 取 Host 而不是环境变量：**进来的那个请求本来就带着正确的 Host**，它是同源的
 * 事实来源，也不受"宿主是否把端口导出成环境变量"影响。非回环或畸形 Host 一律
 * 返回 undefined，调用方再回退到环境变量 —— 这条路径绝不能凭外部输入猜目标地址。
 */
export function loopbackBaseFrom(host) {
  if (!hostIsLoopback(host)) return undefined;
  const text = String(host).trim();
  // `[::1]:3088` / `127.0.0.1:3088` / `localhost:3088` —— 端口取最后一个冒号之后。
  const colon = text.lastIndexOf(":");
  if (colon === -1) return undefined;
  const port = text.slice(colon + 1);
  if (!/^\d{1,5}$/.test(port)) return undefined;
  const value = Number(port);
  if (value < 1 || value > 65535) return undefined;
  return `http://127.0.0.1:${port}`;
}

export function abortOnClientDisconnect(res, controller) {
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
}

/** 回一个 JSON 响应（带 Content-Length）。 */
export function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** 错误信息截断：只读装饰/日志用，没必要把整个栈送出去。 */
export function briefMessage(error, limit = 300) {
  return safeMessage(error, limit);
}

export function safeMessage(error, limit = 500, credential) {
  let text = error instanceof Error ? error.message : String(error);
  // Mask literal echoes before patterns and truncation, including URL-encoded values.
  if (credential) {
    const values = [credential.accessToken, credential.refreshToken, credential.token, credential.apiKey]
      .filter(v => typeof v === "string" && v.length >= 8 && v.length <= 4096)
      .sort((a,b) => b.length - a.length);
    for (const value of values) {
      for (const variant of new Set([value, encodeURIComponent(value.toWellFormed()), JSON.stringify(value).slice(1,-1)]))
        text = text.replaceAll(variant, "[redacted credential]");
    }
  }
  // Decode one embedded JSON string at a time. Keep the surrounding
  // diagnostic intact so fields such as the upstream error code survive.
  return redact(text, 0).slice(0, limit);
}

function redact(text, depth) {
  if (text.includes('\\"')) {
    text = text.replace(/"(?:\\.|[^"\\\r\n])*"/g, (literal) => {
      if (!literal.includes('\\"')) return literal;
      if (depth >= 3) return '"[redacted]"';
      let decoded;
      try { decoded = JSON.parse(literal); } catch { return '"[redacted]"'; }
      return JSON.stringify(redact(decoded, depth + 1));
    });
  }
  return text
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{12,}/giu, "[redacted key]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/giu, "Bearer [redacted]")
    // Cookie values can contain spaces and multiple semicolon-separated secrets.
    .replace(/(^|[\r\n])([ \t]*(?:set-cookie|cookie|authorization|proxy-authorization|x-ide-token|x-api-key)[ \t]*:)[^\r\n]*/gi, "$1$2 [redacted]")
    .replace(/\b(Bearer|Basic|Cloud-IDE-JWT)[ \t]+[^\s,;"']+/gi, "$1 [redacted]")
    // Handle quoted values before the unquoted fallback, including truncated JSON.
    .replace(/(["']?\b(?:auth[_-]?token|id[_-]?token|x-device-token|access[_-]?token|refresh[_-]?token|token|authorization|password|secret|client[_-]?secret|api[_-]?key|cookie|set-cookie|x-ide-token|session[_-]?id|signature|x-amz-signature)["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^"'\s&,;}]+)/gi,
      (_, key, value) => {
        const quote = /^["']/.test(value) ? value[0] : "";
        return key + quote + "[redacted]" + quote;
      })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[redacted token]")
    .replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, "$1[redacted]");
}

export function withLegacyImageBudget(store, pixelBudget) {
  if (store === undefined || store === null) return store;
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property !== "readImageRequest") return Reflect.get(target, property, receiver);
      return (...args) => {
        const [ref, policy, signal] = args;
        const present = policy?.maxPixels;
        const withPixels =
          Number.isSafeInteger(present) && present > 0
            ? policy
            : {
                ...policy,
                maxPixels: pixelBudget,
              };
        return target.readImageRequest(ref, withPixels, signal);
      };
    },
  });
}

// These profiles go directly to PiAiAdapter without its config normalizer.
export const REQUEST_IMAGE_BUDGETS = Object.freeze({
  maxRequestImageBytes: 20971520,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 4194304,
  maxImageBytes: 1048576,
});

// Read only a bounded prefix, including when the gateway sends a large HTML page.
export async function errorPrefix(response, limit = 4096, timeoutMs = 1500) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  // A known failure status must not consume the entire first-token budget.
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, timeoutMs);
  timer.unref?.();
  let text = "";
  try {
    while (limit > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, limit), { stream: true });
      limit -= value.byteLength;
    }
  } catch {
    // Preserve the status even if the error body was interrupted.
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return text + decoder.decode();
}

export function retryDelay(header, now = Date.now()) {
  const value = header?.trim();
  if (!value) return 60000;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000
    : /^[A-Za-z]{3}, .+ GMT$/.test(value) ? Date.parse(value) - now : NaN;
  return ms > 0 ? Math.min(900000, Math.max(1000, ms)) : 60000;
}

// Standard single-line JSON SSE packets. Leave normal assistant and tool
// output untouched, including code that happens to mention credentials.
export function protectErrors(stream, credential) {
  if (!stream?.pipeThrough) return stream;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  function clean(line) {
    if (!line.startsWith("data:") || !line.includes('"error"')) return line;
    let packet;
    try { packet = JSON.parse(line.slice(5)); } catch { return line; }
    if (!packet?.error) return line;
    const raw = packet.error;
    const code = Number(raw.code);
    const error = {
      type: "upstream_error",
      code: Number.isSafeInteger(code) && code > 0 ? code : "upstream_error",
      message: safeMessage(typeof raw === "string" ? raw : raw.message ?? "上游返回错误", 500, credential),
    };
    return "data: " + JSON.stringify({error}) + (line.endsWith("\r") ? "\r" : "");
  }
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const decoded = decoder.decode(chunk,{stream:true});
      if (!decoded.includes("\n")) {
        pending += decoded;
        if (pending.length > 16*1024*1024) throw new Error("SSE line too long");
        return;
      }
      const lines = (pending + decoded).split("\n");
      pending = lines.pop();
      if (pending.length > 16*1024*1024) throw new Error("SSE line too long");
      if (lines.length) controller.enqueue(encoder.encode(lines.map(clean).join("\n")+"\n"));
    },
    flush(controller) {
      const last = pending + decoder.decode();
      if (last) controller.enqueue(encoder.encode(clean(last)));
    }
  }));
}
