import { randomBytes } from "node:crypto";
import { mergeTokenUsage, openAIUsage } from "./cache-usage.js";
import { briefMessage } from "../../shared/http.js";

// A continuation often contains only an argument fragment. Never erase the
// previous id or name when the server sends an empty string.
function toolFragments(items) {
  const calls = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const fn = item.function_call ?? item.function ?? {};
    const args = fn.arguments;
    const call = {
      index: Number.isInteger(item.index) ? item.index : 0,
      function: { arguments: typeof args === "string" ? args : args == null ? "" : JSON.stringify(args) },
    };
    if (typeof item.id === "string" && item.id) call.id = item.id;
    if (typeof item.type === "string" && item.type) call.type = item.type;
    if (typeof fn.name === "string" && fn.name.trim()) call.function.name = fn.name.trim();
    calls.push(call);
  }
  return calls;
}

// Pull only when downstream has room. Never wait for more network input to
// fill a batch. A single upstream read may contain thousands of SSE records.
export function translateOutput({
  reader,
  parser,
  initialEvents,
  body,
  signal,
  report,
  sanitize,
  explain,
  settle,
}) {
  const metadata = {
    id: "chatcmpl-trae-" + randomBytes(8).toString("hex"),
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };
  const prefix = "data: " + JSON.stringify(metadata).slice(0, -1) + ',"choices":[{"index":0,"delta":';
  const tools = Array.isArray(body.tools) && body.tools.length > 0;
  const local = new AbortController();
  const stop = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
  let events = initialEvents,
    cursor = 0,
    eof = false,
    first = true,
    leading = true;
  let hasCalls = false,
    hint, failureKind,
    usage,
    terminal,
    cancelled = false;
  let batch = "";
  function frame(delta, reason, counts) {
    batch +=
      prefix +
      JSON.stringify(delta) +
      ',"finish_reason":' +
      (reason === undefined ? "null" : JSON.stringify(reason)) +
      "}]" +
      (reason === "error" ? ',"error":' + JSON.stringify({
        type: "upstream_error", code: failureKind ?? "stream_error",
        message: hint || "502: Trae 流提前结束，本轮未完成"
      }) : "") +
      (counts == null ? "" : ',"usage":' + JSON.stringify(counts)) +
      "}\n\n";
    report?.(delta, reason, counts, failureKind);
  }
  // Merge only consecutive text of one kind within a single network read.
  // Sanitize each fragment before joining. Never merge across tool boundaries.
  let kind, pending = "";
  function commitText() {
    if (pending) frame({ [kind]: pending });
    pending = "";
  }
  function append(key, text) {
    if (first) return frame({ [key]: text });
    if (key !== kind || pending.length + text.length > 1024) commitText();
    kind = key;
    pending += text;
  }
  function accept({ event, data }) {
    switch (event) {
      case "output": {
        if (typeof data?.reasoning_content === "string" && data.reasoning_content)
          append("reasoning_content", data.reasoning_content);
        if (typeof data?.response === "string" && data.response) {
          const content = sanitize(data.response, tools, leading);
          if (content) {
            leading = false;
            append("content", content);
          }
        }
        if (Array.isArray(data?.tool_calls)) {
          const fragments = toolFragments(data.tool_calls);
          if (fragments.length) {
            commitText();
            hasCalls = true;
            frame({ tool_calls: fragments });
          }
        }
        break;
      }
      case "token_usage":
        usage = mergeTokenUsage(usage, data);
        break;
      case "error":
        commitText();
        hint = explain(data?.message);
        // Preserve the upstream server-failure hint after streaming has begun.
        const extra = data?.extra;
        if (extra && (extra.agentV3Incomplete === true || extra.v5Stall === true ||
          extra.v5StreamError === true || extra.v5ContinuationKind === "server" ||
          extra.transportError === true)) hint = "502: " + hint;
        if (extra?.transportError === true) failureKind = "transport";
        terminal = "error";
        break;
      case "done":
        terminal =
          hint !== undefined || data?.finish_reason === "error"
            ? "error"
            : hasCalls
              ? "tool_calls"
              : data?.finish_reason || "stop";
        break;
    }
  }
  function flush(controller) {
    if (!batch || cancelled) return;
    controller.enqueue(Buffer.from(batch));
    first = false;
    batch = "";
  }
  function abortReader() {
    void reader.cancel().catch(() => {});
  }
  // Some task streams send their HTTP terminator just after the last SSE.
  // Drain a small trailer without delaying DONE, then release a stalled reader.
  async function drainTrailer() {
    const timer = setTimeout(abortReader, 120);
    timer.unref?.();
    try {
      let bytes = 0;
      for (let n = 0; n < 4 && bytes <= 32768 && !stop.aborted; n++) {
        const { done, value } = await reader.read();
        if (done) return;
        bytes += value.byteLength;
      }
      abortReader();
    } catch {
      // The protocol already completed. Disconnects here cannot retract a tool call.
      abortReader();
    } finally {
      clearTimeout(timer);
    }
  }
  stop.addEventListener("abort", abortReader, { once: true });
  function finish(controller) {
    stop.removeEventListener("abort", abortReader);
    if (cancelled) return;
    if (!stop.aborted) {
      frame({}, terminal, usage === undefined ? undefined : openAIUsage(usage));
      batch += "data: [DONE]\n\n";
      flush(controller);
    }
    controller.close();
  }
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          while (!stop.aborted) {
            if (terminal !== undefined) {
              // Final billing can be slow. The last body bytes have already left.
              // Settle before DONE so the host receives one final usage record.
              if (terminal !== "error" && usage && settle) usage = await settle(usage, stop);
              finish(controller);
              return;
            }
            if (cursor === events.length) {
              if (eof) {
                hint ??= "502: Trae 流提前结束，本轮未完成";
                terminal = "error";
                continue;
              }
              const { value, done } = await reader.read();
              if (stop.aborted) break;
              eof = done;
              events = done ? parser.end() : parser.push(value);
              cursor = 0;
            }
            // First visible output is never buffered for a subsequent event.
            while (cursor < events.length && terminal === undefined) {
              accept(events[cursor++]);
              if ((first && batch) || batch.length + pending.length >= 8192) break;
            }
            commitText();
            if (terminal !== undefined && !eof) {
              if (terminal === "error") abortReader();
              else void drainTrailer();
            }
            if (batch) {
              flush(controller);
              return;
            }
          }
          finish(controller);
        } catch (error) {
          abortReader();
          if (!stop.aborted) commitText();
          failureKind = "transport";
          hint = "502: Trae 流中断，回答未完成 " + briefMessage(error).slice(0, 200);
          terminal = "error";
          finish(controller);
        }
      },
      cancel() {
        cancelled = true;
        local.abort();
        events = [];
        batch = "";
      },
    },
    { highWaterMark: 1 },
  );
}
