// Track incomplete lines as segments so each input character is scanned once.
// A fragmented tool argument must not force a rescan of the accumulated prefix.
export function createSseReader() {
  const decoder = new TextDecoder();
  let pieces = [],
    blocks = [],
    name = "",
    fields = [],
    size = 0,
    afterCR = false,
    closed = false;
  function flush(out) {
    if (name || fields.length) {
      const raw = fields.join("\n");
      let data = raw;
      if (raw)
        try {
          data = JSON.parse(raw);
        } catch {
          /* plain text event */
        }
      if (name || raw) out.push({ event: name || "message", data });
    }
    name = "";
    fields = [];
    size = 0;
  }
  function line(value, out) {
    if (value.endsWith("\r")) value = value.slice(0, -1);
    if (!value) flush(out);
    else if (value.startsWith("event:")) name = value.slice(6).trim();
    else if (value.startsWith("data:")) fields.push(value.slice(value[5] === " " ? 6 : 5));
  }
  function consume(text, final) {
    if (closed) return [];
    // Accept CR, LF and CRLF, including a CRLF split across network reads.
    if (text.length) {
      if (afterCR && text.startsWith("\n")) text = text.slice(1);
      afterCR = text.endsWith("\r");
      if (text.includes("\r")) text = text.replace(/\r\n?/g, "\n");
    }
    const out = [];
    let i = 0;
    while (i < text.length) {
      const end = text.indexOf("\n", i);
      const part = text.slice(i, end === -1 ? text.length : end);
      size += part.length + Number(end !== -1);
      if (size > 16 * 1024 * 1024) throw new RangeError("Trae SSE event exceeds 16 Mi characters");
      if (end === -1) {
        pieces.push(part);
        if (pieces.length === 1024) {
          blocks.push(pieces.join(""));
          pieces = [];
        }
        break;
      }
      if (pieces.length || blocks.length) {
        pieces.push(part);
        blocks.push(pieces.join(""));
        line(blocks.join(""), out);
        blocks = [];
        pieces = [];
      } else line(part, out);
      i = end + 1;
    }
    if (final) {
      if (pieces.length || blocks.length) line(blocks.join("") + pieces.join(""), out);
      blocks = [];
      pieces = [];
      flush(out);
      closed = true;
    }
    return out;
  }
  return {
    push: (bytes) => consume(decoder.decode(bytes, { stream: true }), false),
    end: () => consume(decoder.decode(), true),
    pending: () => [],
  };
}

// Metadata and keepalives must not commit HTTP 200 ahead of an initial error.
// Preserve usage records and the parser's partial UTF-8 state across reads.
export async function readOpening(reader, parser) {
  const events = [];
  for (;;) {
    const { done, value } = await reader.read();
    const batch = done ? parser.end() : parser.push(value);
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      if (item.event === "error") return [item];
      if (item.event === "token_usage") {
        if (events.length >= 256) throw new RangeError("Too many opening usage events");
        events.push(item);
      }
      if (item.event === "done" || (item.event === "output" &&
          (item.data?.response || item.data?.reasoning_content || item.data?.tool_calls?.length))) {
        return !events.length && i === 0 ? batch : events.concat(batch.slice(i));
      }
    }
    if (done) return [];
  }
}
