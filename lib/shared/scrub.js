/**
 * Outbound fingerprint scrubbing for WorkBuddy and Trae chat bodies.
 *
 * Zero-dependency on purpose: the workbuddy provider bundle pulls in host
 * packages that are not available to unit tests, so the text rules and the
 * conversation-id derivation live here where they can be tested directly.
 *
 * Three modes:
 *   off      - leave message text untouched (protocol normalisation still runs)
 *   standard - rewrite the vendor identity sentence, the @-reference sentence
 *              and residual vendor phrases, but never inside code or paths
 *   strict   - standard plus tool descriptions only
 */
import { createHash, randomUUID } from "node:crypto";

export const SCRUB_MODES = ["off", "standard", "strict"];

export function normalizeScrubMode(value) {
  return value === "off" || value === "standard" || value === "strict" ? value : "standard";
}

const IDENTITY_SENTENCE = /You are an AI agent powered by (?:the )?DeepSeek[\s_-]*Harness[.,]?/gi;
const IDENTITY_REWRITE = "You are an AI coding agent.";
const TOKENS_SENTENCE = /Tokens prefixed with @ are paths the user explicitly referenced\./g;
const TOKENS_REWRITE = "Mentions prefixed with @ are explicit user references to paths.";
const VENDOR_PHRASE = /deepseek[\s_-]*harness/gi;
const HOST_PHRASE = /\bthe coding assistant\b/gi;
const VENDOR_REWRITE = "the coding agent";
const HOST_REWRITE = "the coding agent";

/**
 * Spans that must survive scrubbing untouched: fenced code, inline code and
 * filesystem paths (Windows drive/UNC, POSIX absolute, home-relative).
 */
const PROTECTED =
  /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|(?:[a-zA-Z]:[\\/]|\\\\|(?:^|[\t "'=])(?:~|\.{1,2})?\/)[^\r\n`]*|[A-Za-z]:\\[^\s"'<>|]+|\\\\[^\s"'<>|]+|~?\/[\w.@-]+\/[\w.@/-]+/gm;

function rewriteSegment(segment) {
  return segment
    .replace(IDENTITY_SENTENCE, IDENTITY_REWRITE)
    .replace(TOKENS_SENTENCE, TOKENS_REWRITE)
    .replace(VENDOR_PHRASE, VENDOR_REWRITE)
    .replace(HOST_PHRASE, HOST_REWRITE);
}

/**
 * Scrub one text value. Returns the input unchanged when nothing matched.
 * `counts` is an optional accumulator ({ text, tools, args }).
 */
export function scrubText(text, mode, counts) {
  const level = normalizeScrubMode(mode);
  if (level === "off" || typeof text !== "string" || text === "") return text;
  if (!/harness/i.test(text) && !text.includes("Tokens prefixed with @") && !/coding assistant/i.test(text)) {
    return text;
  }
  let out = "";
  let last = 0;
  let match;
  PROTECTED.lastIndex = 0;
  while ((match = PROTECTED.exec(text)) !== null) {
    out += rewriteSegment(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  out += rewriteSegment(text.slice(last));
  if (out !== text && counts !== undefined && counts !== null) {
    counts.text = (counts.text ?? 0) + 1;
  }
  return out;
}

// Only host instructions and optional descriptions. Never parse tool arguments.
export function scrubChatPayload(payload, mode, counts) {
  const level = normalizeScrubMode(mode);
  const acc = counts ?? { text: 0, tools: 0, args: 0 };
  if (level === "off" || payload === null || typeof payload !== "object") return acc;
  const messages = payload.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
      if (message.role !== "system" && message.role !== "developer") continue;
      const content = message.content;
      if (typeof content === "string") {
        message.content = scrubText(content, level, acc);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (part !== null && typeof part === "object" && !Array.isArray(part) && typeof part.text === "string") {
            part.text = scrubText(part.text, level, acc);
          }
        }
      }
    }
  }
  if (level === "strict") {
    for (const key of ["tools", "functions"]) {
      if (!Array.isArray(payload[key])) continue;
      for (const tool of payload[key]) {
        const fn = tool?.function ?? tool;
        if (fn !== null && typeof fn === "object" && typeof fn.description === "string") {
          const next = scrubText(fn.description, level, acc);
          if (next !== fn.description) acc.tools = (acc.tools ?? 0) + 1;
          fn.description = next;
        }
      }
    }
  }
  return acc;
}

/**
 * Pick a stable conversation seed for one shim request. The host's session id
 * arrives as `session_id` / `x-session-affinity` / `x-client-request-id`
 * headers (see pi-ai's session affinity headers) or inside the body as
 * `session_id` / `prompt_cache_key`. Anything longer than the routing limit
 * (256) is ignored rather than truncated.
 */
export function sessionSeedOf(request, headers) {
  const lower = headers !== null && typeof headers === "object" ? headers : {};
  const candidates = [
    request?.session_id,
    request?.prompt_cache_key,
    request?.sessionId,
    lower["session_id"],
    lower["x-session-affinity"],
    lower["x-session-id"],
    lower["x-client-request-id"],
  ];
  for (const value of candidates) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed !== "" && trimmed.length <= 256) return trimmed;
  }
  return undefined;
}

/** Deterministic UUID-shaped id derived from a session seed. */
export function deriveConversationId(seed) {
  const hex = createHash("sha256").update(String(seed)).digest("hex");
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Conversation headers. With a session seed the conversation id stays stable
 * for that seed and the root request id is the first request seen for it
 * (kept in `roots`, a Map, bounded to 512 entries). Without a seed every id
 * is fresh, matching the previous behaviour.
 */
export function conversationHeaders(seed, roots) {
  const requestId = randomUUID();
  const trimmed = typeof seed === "string" ? seed.trim() : "";
  const conversationId = trimmed !== "" ? deriveConversationId(trimmed) : randomUUID();
  let rootRequestId;
  if (roots instanceof Map) {
    rootRequestId = roots.get(conversationId);
    if (typeof rootRequestId !== "string") {
      rootRequestId = requestId;
      roots.set(conversationId, rootRequestId);
      while (roots.size > 512) roots.delete(roots.keys().next().value);
    }
  } else {
    rootRequestId = requestId;
  }
  return {
    "X-Conversation-ID": conversationId,
    "X-Conversation-Request-ID": requestId,
    "X-Conversation-Message-ID": randomUUID(),
    "X-Root-Request-ID": rootRequestId,
  };
}

// Process host instructions before either Trae transport flattens roles.
// Keep conversation history and media by reference, copy only mutable fields.
export function prepareTraePrompt(request, mode) {
  const level = normalizeScrubMode(mode);
  const payload = { messages: request.messages, tools: request.tools };
  if (level === "off") return payload;
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map(m => {
      if (m?.role !== "developer" && m?.role !== "system") return m;
      const content = Array.isArray(m.content)
        ? m.content.map(p => typeof p?.text === "string" ? { ...p } : p)
        : m.content;
      return { ...m, content };
    });
  }
  if (level === "strict" && Array.isArray(payload.tools)) {
    payload.tools = structuredClone(payload.tools);
  }
  scrubChatPayload(payload, level);
  return payload;
}
