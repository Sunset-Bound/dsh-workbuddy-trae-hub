import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const origins = new Set([
  "https://copilot.tencent.com", "https://www.workbuddy.ai",
  "https://trae-api-cn.mchost.guru", "https://api5-normal.mchost.guru",
]);
let pool, taskPool;

// No synthetic traffic or keep-warm requests. Only reuse idle connections
// from inference POSTs. Retain host networking for proxies and custom origins.
export function chatTransport(url, env = process.env) {
  if (env.DSH_HUB_CHAT_POOL === "0" ||
      env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy ||
      env.ALL_PROXY || env.all_proxy || env.NODE_USE_ENV_PROXY === "1") return {};
  try {
    if (!origins.has(new URL(url).origin)) return {};
    const host = globalThis[Symbol.for("undici.globalDispatcher.2")] ?? globalThis[Symbol.for("undici.globalDispatcher.1")];
    if (host && host.constructor?.name !== "Agent") return {};
    // Avoid reusing idle sockets across long tool calls on the Trae task gateway.
    if (new URL(url).origin === "https://api5-normal.mchost.guru") {
      const Agent = require("./chat-agent.cjs");
      taskPool ??= new Agent({ pipelining: 1, keepAliveTimeout: 2000, keepAliveMaxTimeout: 2000, allowH2: false, connect: { keepAlive: true, keepAliveInitialDelay: 10000 } });
      return {dispatcher: taskPool};
    }
    if (!pool) {
      const Agent = require("./chat-agent.cjs");
      pool = new Agent({
        keepAliveTimeout: 90000, keepAliveMaxTimeout: 90000,
        keepAliveTimeoutThreshold: 2000, pipelining: 1,
        allowH2: false, maxOrigins: origins.size,
      });
    }
    return {dispatcher:pool};
  } catch {
    return {};
  }
}
