import { ContextLimit } from "./budget.js";
import { Readable } from "node:stream";
import { startMeasurement } from "./performance.js";

export function streamLimits(env = process.env, provider = "") {
  function seconds(key, defaultValue) {
    const n = Number(env[key]);
    return (Number.isInteger(n) && n >= 5 && n <= 600 ? n : defaultValue) * 1000;
  }
  return { first: seconds("DSH_HUB_FIRST_SECONDS", provider === "trae" ? 240 : 120), idle: seconds("DSH_HUB_IDLE_SECONDS", 90) };
}

// Observe the existing SSE byte stream; never re-encode forwarded bytes.
export function observeSse(trace, onProgress) {
  let buffer = "",
    done = false,
    complete = false,
    error = false,
    terminal = false, plainStop = false, hasTools = false,
    skip = false,
    trailingCR = false,
    fields,
    fieldSize = 0,
    received;
  const decoder = new TextDecoder();
  function flushFields() {
    if (fields) inspect(fields.join("\n"), false);
    fields = undefined;
    fieldSize = 0;
  }
  function line(text) {
    if (!text) {
      flushFields();
      if (done) complete = true;
      return;
    }
    if (!text.startsWith("data:")) return;
    const data = text.slice(5).trim();
    if (data === "[DONE]") {
      flushFields();
      done = true;
      return;
    }
    if (fields) {
      fieldSize += data.length + 1;
      if (fieldSize <= 262144) fields.push(data);
      else fields = undefined;
    } else inspect(data, true);
  }
  function inspect(data, allowSplit) {
    try {
      const packet = JSON.parse(data);
      if (packet?.error) error = true;
      if (packet?.usage) trace.usage(packet.usage);
      const choice = packet?.choices?.[0],
        delta = choice?.delta;
      if (delta?.tool_calls?.length || delta?.function_call || packet?.choices?.length > 1) hasTools = true;
      if (choice?.finish_reason) {
        plainStop = choice.finish_reason === "stop";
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
        received ??= performance.now();
        const visible = delta?.content || choice?.text;
        if (typeof visible === "string" && visible) trace.text?.(received, visible);
        trace.content(received, visible ? "writing" : delta?.tool_calls?.length ? "tools" : "thinking");
        onProgress();
      }
    } catch {
      // SSE allows multiple data lines in a single event.
      if (allowSplit && data.length < 262144 && data.startsWith("{")) {
        fields = [data];
        fieldSize = data.length;
      }
    }
  }
  return {
    push(chunk) {
      received = undefined;
      let text = decoder.decode(chunk, { stream: true });
      if (!text) return;
      // Hold a split CRLF until its LF arrives so the last byte is forwarded.
      if (trailingCR) text = "\r" + text;
      trailingCR = text.endsWith("\r") && !text.endsWith("\r\r");
      if (trailingCR) text = text.slice(0, -1);
      if (text.includes("\r")) text = text.replace(/\r\n?/g, "\n");
      let start = 0,
        i;
      while ((i = text.indexOf("\n", start)) >= 0) {
        if (!skip) line(buffer + text.slice(start, i));
        if (complete) { buffer = ""; return; }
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
      flushFields();
      return error ? "stream-error" : done || terminal ? "ok" : "truncated";
    },
    get plainStop() { return plainStop && !hasTools && !error; },
    get complete() {
      return complete;
    },
    get done() {
      return done;
    },
  };
}

export function upstreamOutcome({ status, kind, deviceIssue }) {
  if (kind === "trae_access_denied") return "access-denied";
  if (deviceIssue) return "device";
  if (kind === "hard_credit" || status === 402) return "quota";
  if (kind === "session_dead" || kind === "auth" || status === 401 || status === 403) return "auth";
  if (status === 429 || kind === "soft_rate") return "limited";
  return status === 0 ? "transport" : "upstream";
}

export function startStream(res, provider, model, started, limits = streamLimits(process.env, provider)) {
  const controller = new AbortController();
  const trace = startMeasurement(provider, model, started);
  let pulse, trailer, lastWrite, boundary = true, previous = 0, prior = 0;
  let timer,
    body,
    ended = false,
    first = true;
  function finish(outcome, retryMs) {
    if (ended) return false;
    ended = true;
    clearTimeout(timer);
    clearTimeout(pulse);
    clearTimeout(trailer);
    trace.finish(outcome, undefined, undefined, retryMs);
    return true;
  }
  // A comment may only follow a complete SSE frame. Do not extend model deadlines.
  function noteWrite(bytes) {
    lastWrite = performance.now();
    const n = bytes.length;
    if (!n) return;
    const prev = n > 1 ? bytes[n - 2] : previous;
    const before = n > 2 ? bytes[n - 3] : n === 2 ? previous : prior;
    boundary = bytes[n - 1] === 10 && (prev === 10 || (prev === 13 && before === 10));
    prior = prev;
    previous = bytes[n - 1];
  }
  function interrupt(code, message) {
    body?.unpipe(res);
    controller.abort();
    body?.destroy();
    if (res.destroyed || res.writableEnded) return;
    if (!boundary || res.writableNeedDrain || typeof res.end !== "function") return res.destroy();
    res.end("data: " + JSON.stringify({error:{type:"upstream_error",code,message}}) + "\n\n");
  }
  function expire() {
    if (!finish(first ? "first-timeout" : "idle-timeout")) return;
    if (body) return interrupt(first ? "first_timeout" : "idle_timeout",
      first ? `等待首段输出超时（${limits.first / 1000} 秒，${body ? "已接入输出流，未收到有效内容" : "尚未取得输出流"}）。` : "输出停顿超时，本轮未完成。请核对已执行的工具后再继续。");
    controller.abort();
    if (!res.headersSent) {
      res.writeHead(504, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({ error: { message: `等待首段输出超时（${limits.first / 1000} 秒，${body ? "已接入输出流，未收到有效内容" : "尚未取得输出流"}）。`, code: "timeout", type: "timeout" } }),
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
    report(delta, reason, usage, failureKind) {
      if (ended) return;
      if (usage) trace.usage(usage);
      if (reason) translatedOutcome = reason === "error" ? (failureKind ?? "stream-error") : "ok";
      if (delta.content || delta.reasoning_content || delta.tool_calls?.length) {
        const now = performance.now();
        if (delta.content) trace.text(now, delta.content);
        trace.content(now, delta.content ? "writing" : delta.tool_calls?.length ? "tools" : "thinking");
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
      // Queue the original bytes for delivery before parsing telemetry.
      lastWrite = performance.now();
      const interval = limits.heartbeat ?? 15000;
      if (interval > 0) {
        const beat = () => {
          if (ended || res.destroyed || res.writableEnded) return;
          const remaining = interval - (performance.now() - lastWrite);
          if (remaining <= 0 && boundary && !res.writableNeedDrain && !body.isPaused()) {
            res.write(": keep-alive\n\n");
          }
          pulse = setTimeout(beat, remaining > 0 ? Math.ceil(remaining) : interval);
          pulse.unref?.();
        };
        pulse = setTimeout(beat, interval);
        pulse.unref?.();
      }
      body.pipe(res);
      body.on("data", noteWrite);
      if (observed) body.prependOnceListener("end", () => finish(translatedOutcome));
      else {
        let advanced = false;
        const observer = observeSse(trace, () => { advanced = true; });
        body.on("data", (bytes) => {
          if (ended) return;
          observer.push(bytes);
          if (advanced) {
            progress();
            advanced = false;
          }
          // Let pipe forward the terminating blank line before releasing an
          // upstream that keeps the HTTP response open after [DONE].
          // Some compatible endpoints omit DONE and leave the socket open.
          // Allow final usage frames, never invent a successful tool completion.
          if (observer.plainStop && !observer.complete && boundary && !trailer) {
            trailer = setTimeout(() => {
              trailer = undefined;
              if (ended || !boundary || res.writableNeedDrain || body.isPaused()) return;
              if (!finish(observer.outcome())) return;
              body.unpipe(res);
              res.end();
              body.destroy();
            }, limits.trailer ?? 3000);
            trailer.unref?.();
          }
          if (observer.complete) {
            body.pause();
            queueMicrotask(() => {
              if (ended || !finish(observer.outcome())) return;
              body.unpipe(res);
              res.end();
              // Let fetch consume the HTTP terminator for connection reuse.
              // Do not hold up the client or drain an unlimited trailing stream.
              const timer = setTimeout(() => body.destroy(), 120);
              timer.unref?.();
              body.once("close", () => clearTimeout(timer));
              body.once("data", () => body.destroy());
              body.resume();
            });
          }
        });
        body.prependOnceListener("end", () => {
          if (ended) return;
          const outcome = observer.outcome();
          if (finish(outcome) && outcome === "truncated" && !res.destroyed && !res.writableEnded) {
            // A clean TCP EOF without a protocol terminator is still a failed turn.
            // Leave the original bytes intact and make the failure visible to SSE clients.
            res.write('\n\ndata: {"error":{"type":"upstream_error","code":"stream_truncated","message":"WorkBuddy 流提前中断，本轮未完成"}}\n\n');
          }
        });
      }
      body.once("error", () => {
        if (finish("transport")) {
          interrupt("stream_interrupted", "上游连接中断，本轮未完成。请核对已执行的工具后再继续。");
        }
      });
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
