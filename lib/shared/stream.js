import { ContextLimit } from "./budget.js";
import { Readable } from "node:stream";
import { startMeasurement } from "./performance.js";

export function streamLimits(env = process.env) {
  function seconds(key, defaultValue) {
    const n = Number(env[key]);
    return (Number.isInteger(n) && n >= 5 && n <= 600 ? n : defaultValue) * 1000;
  }
  return { first: seconds("DSH_HUB_FIRST_SECONDS", 120), idle: seconds("DSH_HUB_IDLE_SECONDS", 90) };
}

// Observe the existing SSE byte stream; never re-encode forwarded bytes.
export function observeSse(trace, onProgress) {
  let buffer = "",
    done = false,
    complete = false,
    error = false,
    terminal = false,
    skip = false;
  const decoder = new TextDecoder();
  function line(text) {
    if (done && (text === "" || text === "\r")) complete = true;
    if (!text.startsWith("data:")) return;
    const data = text.slice(5).trim();
    if (data === "[DONE]") {
      done = true;
      return;
    }
    try {
      const packet = JSON.parse(data);
      if (packet?.error) error = true;
      if (packet?.usage) trace.usage(packet.usage);
      const choice = packet?.choices?.[0],
        delta = choice?.delta;
      if (choice?.finish_reason) {
        terminal = true;
        if (choice.finish_reason === "error") error = true;
      }
      if (
        delta?.content ||
        delta?.reasoning_content ||
        delta?.reasoning ||
        delta?.tool_calls?.length ||
        choice?.text
      ) {
        const visible = delta?.content || choice?.text;
        if (typeof visible === "string" && visible) trace.text?.(undefined, visible);
        trace.content();
        onProgress();
      }
    } catch {
      /* Malformed telemetry must not interrupt the underlying stream. */
    }
  }
  return {
    push(chunk) {
      const text = decoder.decode(chunk, { stream: true });
      let start = 0,
        i;
      while ((i = text.indexOf("\n", start)) >= 0) {
        if (!skip) line(buffer + text.slice(start, i));
        skip = false;
        buffer = "";
        start = i + 1;
      }
      if (!skip) {
        buffer += text.slice(start);
        if (buffer.length > 262144) {
          skip = true;
          buffer = "";
        }
      }
    },
    outcome() {
      if (buffer && !skip) line(buffer + decoder.decode());
      return error ? "stream-error" : done || terminal ? "ok" : "truncated";
    },
    get complete() {
      return complete;
    },
    get done() {
      return done;
    },
  };
}

export function upstreamOutcome({ status, kind, deviceIssue }) {
  if (deviceIssue) return "device";
  if (kind === "hard_credit" || status === 402) return "quota";
  if (kind === "session_dead" || kind === "auth" || status === 401 || status === 403) return "auth";
  if (status === 429 || kind === "soft_rate") return "limited";
  return status === 0 ? "transport" : "upstream";
}

export function startStream(res, provider, model, started, limits = streamLimits()) {
  const controller = new AbortController();
  const trace = startMeasurement(provider, model, started);
  let timer,
    body,
    ended = false,
    first = true;
  function finish(outcome, retryMs) {
    if (ended) return false;
    ended = true;
    clearTimeout(timer);
    trace.finish(outcome, undefined, undefined, retryMs);
    return true;
  }
  function expire() {
    if (!finish(first ? "first-timeout" : "idle-timeout")) return;
    controller.abort();
    body?.destroy();
    if (!res.headersSent) {
      res.writeHead(504, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({ error: { message: "Channel response timeout", code: "timeout", type: "timeout" } }),
      );
    } else res.destroy();
  }
  function arm() {
    if (timer) timer.refresh();
    else {
      timer = setTimeout(expire, first ? Math.max(1, limits.first - (performance.now() - started)) : limits.idle);
      timer.unref?.();
    }
  }
  function progress() {
    if (first) {
      first = false;
      clearTimeout(timer);
      timer = undefined;
    }
    arm();
  }
  let translatedOutcome = "truncated";
  res.once("close", () => {
    if (!ended) {
      finish(res.writableEnded ? "transport" : "cancelled");
      controller.abort();
      body?.destroy();
    }
  });
  arm();
  return {
    signal: controller.signal,
    contextMode: trace.contextMode,
    compacted: trace.compacted,
    dismiss: () => finish("cancelled"),
    // The translator already knows the delta. Do not decode our own wire format.
    report(delta, reason, usage) {
      if (ended) return;
      if (usage) trace.usage(usage);
      if (reason) translatedOutcome = reason === "error" ? "stream-error" : "ok";
      if (delta.content || delta.reasoning_content || delta.tool_calls?.length) {
        const now = performance.now();
        if (delta.content) trace.text(now, delta.content);
        trace.content(now);
        progress();
      }
    },
    failedUpstream(result) {
      return finish(upstreamOutcome(result), result.retryMs);
    },
    async open(action) {
      try {
        trace.dispatched();
        return await action(controller.signal);
      } catch (error) {
        if (error instanceof ContextLimit) return { ok: false, status: 413 };
        finish("transport");
        controller.abort();
        throw error;
      }
    },
    pipe(stream, observed = false) {
      if (ended || res.destroyed) {
        stream?.cancel().catch(() => {});
        return;
      }
      if (!stream) {
        finish("empty");
        res.writeHead(502);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.socket?.setNoDelay?.(true);
      res.flushHeaders();
      body = Readable.fromWeb(stream);
      if (observed) body.once("end", () => finish(translatedOutcome));
      else {
        const observer = observeSse(trace, progress);
        body.on("data", (bytes) => {
          if (ended) return;
          observer.push(bytes);
          // Let pipe forward the terminating blank line before releasing an
          // upstream that keeps the HTTP response open after [DONE].
          if (observer.complete) {
            body.pause();
            queueMicrotask(() => {
              if (ended || !finish(observer.outcome())) return;
              body.unpipe(res);
              res.end();
              body.destroy();
            });
          }
        });
        body.once("end", () => finish(observer.outcome()));
      }
      body.once("error", () => {
        if (finish("transport")) {
          controller.abort();
          res.destroy();
        }
      });
      body.pipe(res);
    },
  };
}

// Bound the loopback upload without buffering an unbounded body or killing a keep-alive connection.
export function readChatRequest(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      if (size < 0) return;
      size += chunk.length;
      if (size > 64 * 1024 * 1024) {
        size = -1;
        chunks.length = 0;
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("aborted", () => reject(new Error("Upload aborted")));
    req.on("error", reject);
    req.on("end", () => {
      if (size >= 0) resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size));
    });
  });
}
export async function beforeDeadline(operation, res, start, ms = streamLimits().first) {
  let timer, onClose;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        onClose = () => reject(new Error("Disconnected"));
        res.once?.("close", onClose);
        timer = setTimeout(
          () => reject(new Error("Preparation timeout")),
          Math.max(1, ms - (performance.now() - start)),
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    res.off?.("close", onClose);
  }
}
// Resolve account and consume the body concurrently; observe both rejection paths.
export async function prepareInput(req, res, store, read = readChatRequest) {
  const started = performance.now();
  let account, body;
  try {
    [account, body] = await beforeDeadline(
      Promise.allSettled([Promise.resolve().then(() => store.resolve()), read(req)]),
      res,
      started,
    );
  } catch {
    return res.destroyed ? { cancelled: true } : { status: 504 };
  }
  if (res.destroyed) return { cancelled: true };
  if (account.status === "rejected") return { status: 401 };
  if (body.status === "rejected") return { status: body.reason?.status ?? 400 };
  try {
    const request = JSON.parse(body.value.toString("utf8"));
    if (!request || typeof request !== "object" || Array.isArray(request) || typeof request.model !== "string")
      return { status: 400 };
    return { request, credential: account.value, started };
  } catch {
    return { status: 400 };
  }
}
