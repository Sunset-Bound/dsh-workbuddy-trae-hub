import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { accessDenial } from "./access.js";
import { chatTransport } from "../../shared/chat-pool.js";
import { openConnection, connectionFailure } from "../../shared/connection.js";
import { errorPrefix, safeMessage } from "../../shared/http.js";
import { translateOutput } from "./output.js";
import { createSseReader, readOpening } from "./events.js";
import { fastTaskHistory } from "./gateway-retry.js";
import { sealPayload, taskIdentity, uploadTaskImage, prepareTaskHistory } from "./agent-task.js";
import { TRAE_AGENT_V5_TEMPLATE } from "./agent-v5-template.js";

/**
 * Trae CN agent-v5 聊天传输：`POST /api/agent/v5/generate`。
 *
 * 2026-12-26 起 Trae CN 对旧 v3 端点（`llm_utils_chat` / `create_agent_task`）的
 * 第三方形态流量统一回 HTTP 403 + `{"code":4011,"message":"access_rejected [U002]"}`。
 * 官方 3.4.44 客户端已把主对话迁到 v5（请求体 AES-256-GCM 密封），同账号同 token
 * 走 v5 正常 200。本文件移植自 MIT 许可的 dsh-connect-trae（agent-v5.ts），
 * 协议源自 @magpie-community/opencode-trae-auth 的 v5bridge.mjs。
 */

export const TRAE_AGENT_V5_PATH = "/api/agent/v5/generate";
export const TRAE_AGENT_V5_CLIENT = { version: "3.4.44", code: "20261222" };

const BASE_KEY_HEX = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";
const DEFAULT_CHAT_ORIGIN = "https://trae-api-cn.mchost.guru";
const DEFAULT_UPLOAD_ORIGIN = "https://api5-normal.mchost.guru";
const DEFAULT_APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
const V5_INPUT_TOKEN_BUDGET = 180_000;
const STALL_MS = 120_000;
const MAX_DISCOVERY_ROUNDS = 10;
const TOOL_DISCOVERY = new Set(["ToolSearch", "DeferExecuteTool"]);
const HARD_FINISH_REASONS = new Set(["length", "content_filter", "network_error"]);
const PROGRESS_EVENTS = new Set([
  "output_text_delta", "reasoning_delta", "tool_call_delta", "request_completion", "error", "token_usage",
]);
const V5_MODEL_ALIAS = { Doubao_1_6: "Doubao-Seed-Code", "doubao-for-auto": "Doubao-Seed-Code" };

const asRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;

function describeFetchError(error) {
  const text = String(error);
  const cause = error && typeof error === "object" ? error.cause : undefined;
  const code = cause && typeof cause === "object" ? cause.code : undefined;
  if (typeof code === "string" && code !== "") return `${text} [${code}]`;
  const name = cause && cause.constructor ? cause.constructor.name : undefined;
  return name === undefined || name === "Error" ? text : `${text} [${name}]`;
}

/** 与任务通道同一套 AES-256-GCM 密封；返回 { body, pin, requestedAt }。 */
export function sealAgentV5Body(plaintext) {
  const sealed = sealPayload(plaintext);
  return { body: sealed.body, pin: sealed.pin, requestedAt: sealed.at };
}

export function unsealAgentV5BodyForTest(body, pin, requestedAt) {
  const key = Buffer.from(BASE_KEY_HEX, "hex");
  const salt = Buffer.from(pin, "hex");
  for (let i = 0; i < 8 && i < salt.length; i += 1) key[i] ^= salt[i];
  const bytes = Buffer.from(body, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(String(requestedAt), "ascii"));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8");
}

export function buildAgentV5Headers(credential, identity, sealed, url = DEFAULT_CHAT_ORIGIN + TRAE_AGENT_V5_PATH) {
  const trace = randomBytes(16).toString("hex");
  const span = randomBytes(8).toString("hex");
  const { version, code } = TRAE_AGENT_V5_CLIENT;
  const token = credential.token;
  return {
    Authorization: `Cloud-IDE-JWT ${token}`,
    "x-ide-token": token,
    "x-uid": String(identity.uid ?? credential.userId ?? ""),
    "x-app-id": credential.appId || DEFAULT_APP_ID,
    "x-machine-id": identity.machineId,
    "x-device-id": identity.deviceId,
    "x-device-type": "windows",
    "x-device-brand": encodeURIComponent("All Series"),
    "x-device-cpu": "Intel",
    "x-os-version": "Windows 11 Pro",
    "x-app-version": version,
    "x-ide-version": version,
    "x-app-version-code": code,
    "x-ide-version-code": code,
    "x-ide-version-type": "stable",
    "Content-Type": "application/json",
    Accept: "*/*",
    "User-Agent": "TraeClient/TTNet",
    "app-version": version,
    "package-type": "stable_cn",
    "x-user-region": "CN",
    "x-harness": "1",
    "x-bridge-transport": "aha",
    "x-agent-host-type": "0",
    "x-lgw-req-sdk-type": "3",
    "x-trae-exec-review-capability": "exec_review_v1",
    "x-custom-trace-id": trace,
    traceparent: `00-${trace}-${span}-01`,
    "x-flow-traceparent": `04-${trace}-${span}-01`,
    "x-request-id": `req_${randomUUID()}`,
    "x-trae-request-id": `req_${randomBytes(12).toString("hex")}`,
    "x-lscbd-aid": "787976",
    "x-ss-dp": "787976",
    "x-lscbd-platform": "windows",
    "x-ahanet-timeout": "86400",
    referer: url,
    "x-request-pin": sealed.pin,
    "x-requested-at": sealed.requestedAt,
    "x-requested-at-ms": String(Date.now()),
  };
}

// ---- tool schema normalisation (ported from raw-chat.ts) ----

const SCHEMA_CONTAINER_KEYS = new Set(["properties", "parameters"]);

function looksLikePropertyMap(source) {
  const names = Object.keys(source);
  if (names.length === 0) return true;
  for (const name of names) if (SCHEMA_CONTAINER_KEYS.has(name)) return false;
  return names.every((name) => isSchemaLike(source[name]));
}

function isSchemaLike(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (typeof value.type === "string") return true;
  return ["properties", "items", "enum", "oneOf", "anyOf", "allOf"].some((key) => Object.hasOwn(value, key));
}

function compileDslLeaf(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  if (value.type !== "json") return value;
  const { type: _dropped, ...rest } = value;
  return rest;
}

export function normalizeTraeToolSchema(value) {
  return normalizeSchemaNode(value, true);
}

function normalizeSchemaNode(value, allowWrap) {
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = normalizeSchemaNode(item, false);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  if (typeof value !== "object" || value === null) return value;
  const source = value;
  const result = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key === "required" && typeof entry === "boolean") continue;
    result[key] = normalizeSchemaNode(entry, key === "parameters");
  }
  const properties = source.properties;
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    const promoted = [];
    if (Array.isArray(source.required)) {
      for (const name of source.required) if (typeof name === "string" && !promoted.includes(name)) promoted.push(name);
    }
    for (const [name, property] of Object.entries(properties)) {
      if (typeof property === "object" && property !== null && property.required === true && !promoted.includes(name)) {
        promoted.push(name);
      }
    }
    if (promoted.length > 0) result.required = promoted;
  } else if (allowWrap && looksLikePropertyMap(source)) {
    const declared = {};
    const promoted = [];
    for (const [name, entry] of Object.entries(result)) {
      declared[name] = compileDslLeaf(entry);
      if (source[name] && typeof source[name] === "object" && source[name].required === true) promoted.push(name);
    }
    return { type: "object", properties: declared, ...(promoted.length > 0 ? { required: promoted } : {}) };
  }
  return JSON.stringify(result) === JSON.stringify(value) ? value : result;
}

export function declaredToolsOf(payload) {
  const out = new Map();
  const choice = payload?.tool_choice;
  if (choice === "none") return out;
  let only = "";
  if (typeof choice === "string" && !["auto", "required", "any", ""].includes(choice)) only = choice;
  else {
    const choiceRec = asRecord(choice);
    if (choiceRec !== undefined) {
      const fn = asRecord(choiceRec.function);
      only = String(fn?.name ?? choiceRec.name ?? "").trim();
    }
  }
  const tools = payload?.tools;
  if (!Array.isArray(tools)) return out;
  for (const raw of tools) {
    const record = asRecord(raw);
    if (record === undefined) continue;
    const fn = asRecord(record.function) ?? record;
    const name = String(fn.name ?? "").trim();
    if (name === "" || out.has(name) || (only !== "" && name !== only)) continue;
    const params = fn.parameters;
    let schema = params;
    if (typeof schema === "string") {
      try { schema = JSON.parse(schema); } catch { schema = { type: "object", properties: {} }; }
    }
    out.set(name, {
      name,
      description: String(fn.description ?? ""),
      parameters: JSON.stringify(normalizeTraeToolSchema(schema ?? { type: "object", properties: {} })),
    });
  }
  return out;
}

const normName = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function resolveDeclared(tools, raw, loose = false) {
  const key = String(raw ?? "").trim();
  if (key === "") return undefined;
  const hit = tools.get(key) ?? [...tools.values()].find((t) => t.name.toLowerCase() === key.toLowerCase());
  if (hit !== undefined) return hit;
  if (loose) {
    const n = normName(key);
    if (n.length >= 2) {
      const near = [...tools.values()].filter((t) => {
        const xn = normName(t.name);
        return xn.includes(n) || n.includes(xn);
      });
      if (near.length === 1) return near[0];
    }
  }
  return undefined;
}

// ---- message flattening + budget ----

function textOfContent(content, images, currentTurn) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : String(content);
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") parts.push(item);
    else {
      const rec = asRecord(item);
      if (rec === undefined) continue;
      const t = String(rec.type ?? "");
      if (t === "text" || t === "input_text" || t === "output_text" || rec.text !== undefined) {
        const value = String(rec.text ?? rec.text_content ?? "");
        if (value !== "") parts.push(value);
      } else if (rec.image_url !== undefined || t === "image" || t === "image_url") {
        if (currentTurn) {
          images.count += 1;
          parts.push(`[Image #${images.count}]`);
        } else {
          parts.push("[历史图片]");
        }
      }
    }
  }
  return parts.join("\n");
}

function charCost(code) {
  return (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xffef) ? 0.6 : 0.2;
}

export function estimateV5Tokens(text) {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) n += charCost(text.charCodeAt(i));
  return Math.ceil(n);
}

function tailWithinBudget(text, budget) {
  let at = text.length;
  for (let left = budget; at > 0; at -= 1) {
    left -= charCost(text.charCodeAt(at - 1));
    if (left < 0) break;
  }
  const c = text.charCodeAt(at);
  return text.slice(c >= 0xdc00 && c <= 0xdfff ? at + 1 : at);
}

export function flattenForV5(messages) {
  const system = [];
  const blocks = [];
  const toolNames = new Map();
  const images = { count: 0 };
  let currentTurnStart = messages.length;
  const lastMessage = asRecord(messages[messages.length - 1]);
  if (String(lastMessage?.role ?? "").toLowerCase() === "user") {
    currentTurnStart = messages.length - 1;
    while (currentTurnStart > 0 && String(asRecord(messages[currentTurnStart - 1])?.role ?? "").toLowerCase() === "user") currentTurnStart -= 1;
  }
  for (const raw of messages) {
    const m = asRecord(raw);
    if (m === undefined) continue;
    for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
      const c = asRecord(call);
      const fn = asRecord(c?.function);
      if (c?.id && fn?.name) toolNames.set(String(c.id), String(fn.name));
    }
  }
  for (const [messageIndex, raw] of messages.entries()) {
    const m = asRecord(raw);
    if (m === undefined) continue;
    const role = String(m.role ?? "user").toLowerCase();
    const text = textOfContent(m.content, images, messageIndex >= currentTurnStart);
    if (role === "system" || role === "developer") {
      if (text.trim() !== "") system.push(text.trim());
      continue;
    }
    if (role === "user") {
      blocks.push("User: " + text);
    } else if (role === "assistant") {
      let line = text.trim() === "" ? "Assistant:" : "Assistant: " + text;
      for (const rawCall of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const c = asRecord(rawCall);
        const fn = asRecord(c?.function) ?? c ?? {};
        const name = String(fn.name ?? "").trim();
        const rawArgs = fn.arguments;
        const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
        line += `\n[Assistant called tool ${name} (call_id=${String(c?.id ?? "")}) with arguments: ${args}]`;
      }
      blocks.push(line);
    } else if (role === "tool" || role === "function") {
      const id = String(m.tool_call_id ?? m.call_id ?? "");
      const name = String(m.name ?? toolNames.get(id) ?? "");
      blocks.push(`Tool result (call_id=${id}${name !== "" ? ", name=" + name : ""}):\n` + text);
    } else {
      blocks.push(`${role}: ${text}`);
    }
  }
  const prompt = blocks.join("\n\n");
  const last = messages.map(asRecord).filter(Boolean).at(-1);
  const lastRole = String(last?.role ?? "user").toLowerCase();
  if (lastRole !== "user" && blocks.length > 0) {
    const transcript = "## Conversation Transcript\n\n" + prompt
      + "\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.";
    return system.length > 0 ? `${system.join("\n\n")}\n\n${transcript}` : transcript;
  }
  return system.length > 0 ? `${system.join("\n\n")}\n\n${prompt}` : prompt;
}

export function fitPromptBudget(messages, prompt, budget) {
  if (estimateV5Tokens(prompt) <= budget || messages.length <= 1) {
    return estimateV5Tokens(prompt) <= budget ? prompt : tailWithinBudget(prompt, budget);
  }
  const sys = [];
  const rest = [];
  for (const m of messages) {
    const role = String(asRecord(m)?.role ?? "user").toLowerCase();
    if (role === "system" || role === "developer") sys.push(m);
    else rest.push(m);
  }
  const render = (list) => (list === messages ? prompt : flattenForV5(list));
  const cost = (m) => estimateV5Tokens(render([m])) + 10;
  const costs = rest.map(cost);
  let left = budget - sys.reduce((n, m) => n + cost(m), 0) - 10;
  let keepFirst = rest.length > 1 && costs[0] <= left / 4;
  if (keepFirst) left -= costs[0];
  let from = rest.length;
  while (from > (keepFirst ? 1 : 0) && costs[from - 1] <= left) left -= costs[--from];
  if (rest.length > 0 && from === rest.length) from -= 1;
  const assemble = () => flattenForV5([
    ...sys,
    ...(from > (keepFirst ? 1 : 0) ? [{ role: "system", content: "[Earlier messages were omitted.]" }] : []),
    ...(keepFirst ? [rest[0]] : []),
    ...rest.slice(from),
  ]);
  let out = assemble();
  for (let over; (over = estimateV5Tokens(out) - budget) > 0 && (keepFirst || from < rest.length - 1); out = assemble()) {
    if (from === rest.length - 1) keepFirst = false;
    while (over > 0 && from < rest.length - 1) over -= costs[from++];
  }
  if (estimateV5Tokens(out) <= budget) return out;
  const sysText = flattenForV5(sys);
  const sysTokens = estimateV5Tokens(sysText);
  if (sysText !== "" && sysTokens <= budget / 2) return `${sysText}\n\n${tailWithinBudget(out, budget - sysTokens - 20)}`;
  return tailWithinBudget(out, budget);
}

function effortLevel(effort) {
  switch (String(effort ?? "").toLowerCase()) {
    case "max": case "xhigh": case "extra_high": return "extra_high";
    case "low": case "light": case "minimal": case "none": case "off": return "light";
    default: return "high";
  }
}

function beijingClock(now = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "long", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  const hh = p.hour === "24" ? "00" : p.hour;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    stamp: `${p.year}${p.month}${p.day} ${hh}:${p.minute}:${p.second}, ${p.weekday}`,
  };
}

export function buildAgentV5Body(payload, model, credential, identity, imageIds = [], scale = 1) {
  void credential;
  const rawModel = String(model ?? "").trim().replace(/^trae-cn\//i, "");
  const cfg = V5_MODEL_ALIAS[rawModel] ?? rawModel;
  const rawMessages = Array.isArray(payload?.messages) ? payload.messages : [];
  const tools = declaredToolsOf(payload);
  const toolChars = JSON.stringify([...tools.values()]).length;
  const budget = Math.max(
    4_000,
    Math.round(Math.max(Math.ceil(V5_INPUT_TOKEN_BUDGET / 4), V5_INPUT_TOKEN_BUDGET - Math.ceil(toolChars * 0.35) - imageIds.length * 1_024 - 200) * scale),
  );
  const prompt = fitPromptBudget(rawMessages, flattenForV5(rawMessages), budget);
  const retainedImageIds = [...prompt.matchAll(/\[Image #(\d+)\]/gu)]
    .map((match) => imageIds[Number(match[1]) - 1])
    .filter((id) => typeof id === "string" && id !== "");

  const t = JSON.parse(JSON.stringify(TRAE_AGENT_V5_TEMPLATE));
  const umid = randomBytes(12).toString("hex");
  t.turn = {
    user_message_id: umid,
    conversation_id: randomUUID().replaceAll("-", ""),
    agent_run_id: `arun_${randomBytes(10).toString("hex")}`,
  };
  t.run_context.agent.model_name = cfg;
  t.run_context.agent.config_name = cfg;
  t.options.reasoning_effort_level = effortLevel(payload?.reasoning_effort);
  const um = t.input.user_message;
  um.messages = [{ type: "text", text_content: prompt }, ...retainedImageIds.map((image_id) => ({ type: "image", image_id }))];
  um.skill_list_changed = false;
  um.materials.chat_memory_context = { user_profile: null, project_memory: null, recent_topics: [] };
  um.materials.session_initial_items = null;
  t.history_id_list = [];

  const rc = t.run_context.base_render_context.render_context;
  const variables = JSON.parse(String(rc.variables));
  const clock = beijingClock();
  Object.assign(variables, {
    input: prompt,
    raw_input: prompt,
    conversation_name: "New chat",
    date: clock.date,
    current_time: clock.stamp,
    unique_user_id: String(identity?.deviceId || identity?.machineId || ""),
    external_memory_context: JSON.stringify({ schemaVersion: 1, requestId: umid, settingsRevision: 0, enabled: false, status: "disabled", text: "" }),
    workspace_folder: "", workspace_folders: "", workspace_path: "", workspace_id: "",
    project_name: "", project_id_for_chat_memory: "", project_chat_memory_folder: "",
    chat_memory_folder: "", user_data_dir: "", upload_dir: "",
    home_dir: "",
  });
  rc.variables = JSON.stringify(variables);

  const cap = t.run_context.capabilities;
  if (tools.size > 0) {
    cap.available_tool_list = ["ToolSearch", "DeferExecuteTool"];
    cap.mcp_tool_names = { client: [...tools.keys()] };
    cap.mcp_tools = [{
      server_name: "client",
      server_label: null,
      description: null,
      defer_loading_server_name: "client",
      tools: [...tools.values()].map((fn) => ({
        name: fn.name, label: null, full_label: fn.name, description: fn.description, input_schema: fn.parameters,
      })),
    }];
  } else {
    cap.available_tool_list = [];
    cap.mcp_tool_names = {};
    cap.mcp_tools = [];
  }
  return t;
}

function toolSearchResultText(names, tools) {
  const list = Array.isArray(names) ? names : [names];
  const items = [];
  const seen = new Set();
  const render = (fn) => {
    let pretty = fn.parameters;
    try { pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2); } catch { /* keep raw */ }
    return `## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``;
  };
  for (const rawName of list) {
    const fn = resolveDeclared(tools, String(rawName ?? ""), true);
    if (fn === undefined || seen.has(fn.name)) continue;
    seen.add(fn.name);
    items.push(render(fn));
  }
  if (items.length === 0) for (const fn of [...tools.values()].slice(0, 40)) items.push(render(fn));
  if (items.length === 0) return "No tools are available to this client.";
  return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n` + items.join("\n\n");
}

function mergeDeep(dst, src) {
  for (const [k, v] of Object.entries(src)) {
    const cur = dst[k];
    if (typeof v === "string") dst[k] = typeof cur === "string" && cur !== "" ? (v.startsWith(cur) ? v : cur + v) : v;
    else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      dst[k] = mergeDeep(cur !== null && typeof cur === "object" && !Array.isArray(cur) ? cur : {}, v);
    } else dst[k] = v;
  }
  return dst;
}

export function mergeToolArgs(pieces) {
  const effective = pieces.filter((piece) => piece !== "");
  try {
    const whole = JSON.parse(effective.join(""));
    if (whole !== null && typeof whole === "object" && !Array.isArray(whole)) return whole;
  } catch { /* streamed fragments */ }
  let out = {};
  let completePieces = 0;
  for (const p of effective) {
    try {
      const o = JSON.parse(p);
      if (o !== null && typeof o === "object" && !Array.isArray(o)) out = mergeDeep(out, o);
      completePieces += 1;
    } catch { /* partial fragment */ }
  }
  return completePieces === effective.length ? out : undefined;
}

export function unwrapCalls(parsed, tools) {
  const realCalls = [];
  const searches = [];
  let invalid = 0;
  for (const c of parsed) {
    if (c.name === "ToolSearch") { searches.push(c); continue; }
    if (c.name === "DeferExecuteTool") {
      const tn = String(c.args.toolName ?? c.args.tool_name ?? c.args.name ?? "").trim();
      let params = c.args.params ?? c.args.arguments ?? c.args.input ?? c.args.args ?? {};
      if (typeof params === "string") {
        try { params = JSON.parse(params); } catch { invalid += 1; continue; }
      }
      if (params === null || typeof params !== "object" || Array.isArray(params)) { invalid += 1; continue; }
      const declared = resolveDeclared(tools, tn) ?? resolveDeclared(tools, tn.replace(/^client_/, ""));
      if (declared === undefined || TOOL_DISCOVERY.has(declared.name)) continue;
      realCalls.push({
        index: realCalls.length,
        id: c.id || `call_${randomBytes(8).toString("hex")}`,
        type: "function",
        function: { name: declared.name, arguments: JSON.stringify(params) },
      });
      continue;
    }
    const declared = resolveDeclared(tools, c.name) ?? resolveDeclared(tools, c.name.replace(/^client_/, ""));
    if (declared === undefined || TOOL_DISCOVERY.has(declared.name)) continue;
    realCalls.push({
      index: realCalls.length,
      id: c.id || `call_${randomBytes(8).toString("hex")}`,
      type: "function",
      function: { name: declared.name, arguments: JSON.stringify(c.args) },
    });
  }
  return { real: realCalls, searches, invalid };
}

function v5Refusal(status, body) {
  const refusal = accessDenial(status, body);
  if (!refusal) return;
  if (status === 403 && [401,429].includes(classifyV5Failure(status, body)?.status)) return;
  return {...refusal, message: "Trae v5 · " + refusal.message};
}

export function classifyV5Failure(status, body) {
  let code;
  try { code = JSON.parse(body).code; } catch { /* non-json */ }
  if (status === 404 || code === 5900000 || code === "5900000") return undefined;
  if (status === 401) return { status: 401, kind: "authentication" };
  if (status === 403) {
    if (/access_rejected|\bU002\b/i.test(body)) return {status:403,kind:"trae_access_denied"};
    if (Number(code) === 4011) return { status: 429, kind: "soft_rate" };
    if (code === 1001 || code === "1001") return { status: 401, kind: "authentication" };
    return { status: 403, kind: "client" };
  }
  if (status === 429 || code === 4011 || code === "4011") return { status: 429, kind: "soft_rate" };
  if (status === 402 || code === 4008 || code === "4008") return { status: 402, kind: "hard_credit" };
  if (code === 4026 || code === "4026") return { status: 400, kind: "client" };
  if (status >= 500) return { status, kind: "server" };
  return { status, kind: "client" };
}

function mapKind(kind) {
  switch (kind) {
    case "authentication": return "auth";
    case "soft_rate": return "rate_limit";
    case "hard_credit": return "hard_credit";
    case "server": return "upstream";
    default: return "client";
  }
}

export function translateV5Response(initial, context) {
  const encoder = new TextEncoder();
  let closed = false;
  let transportReadError = false;
  let activeReader;
  let requestAbort;
  const stream = new ReadableStream({
    async start(controller) {
      let emittedVisible = false;
      const onCallerAbort = () => {
        closed = true;
        requestAbort?.abort(context.signal?.reason);
        void activeReader?.cancel(context.signal?.reason).catch(() => {});
        try { controller.close(); } catch { /* already closed */ }
      };
      context.signal?.addEventListener("abort", onCallerAbort, { once: true });
      if (context.signal?.aborted === true) onCallerAbort();
      const emit = (event, data) => {
        if (closed) return;
        if (event === "output") emittedVisible = true;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch { closed = true; }
      };
      const emitError = (message, code, extra) => {
        emit("error", { ...(code === undefined || code === null ? {} : { code }), ...extra, message });
      };

      try {
        let resp = initial;
        let ctxId = "";
        const historyIds = [];
        let historyConversationId = "";
        let historyAgentRunId = "";
        let aggUsage;
        const addUsage = (u) => {
          const source = asRecord(u.usage) ?? u;
          const target = aggUsage ?? {};
          for (const key of ["cache_creation_input_tokens", "cache_read_input_tokens", "cached_tokens", "prompt_cache_hit_tokens", "prompt_cache_miss_tokens"]) {
            const value = Number(source[key] ?? 0) || 0;
            if (value > 0) target[key] = Math.max(Number(target[key] ?? 0) || 0, value);
          }
          for (const key of ["credits", "credit", "original_credits"]) {
            if (source[key] !== undefined) target[key] = source[key];
          }
          if (source.billable !== undefined) target.billable = Boolean(source.billable);
          for (const key of ["prompt_tokens_details", "completion_tokens_details"]) {
            const details = asRecord(source[key]);
            if (details !== undefined) target[key] = { ...(asRecord(target[key]) ?? {}), ...details };
          }
          const prompt = Math.max(Number(target.prompt_tokens ?? 0) || 0, Number(source.prompt_tokens ?? source.input_tokens ?? 0) || 0);
          const completion = (Number(target.completion_tokens ?? 0) || 0) + (Number(source.completion_tokens ?? source.output_tokens ?? 0) || 0);
          const reasoning = (Number(target.reasoning_tokens ?? 0) || 0) + (Number(source.reasoning_tokens ?? 0) || 0);
          target.prompt_tokens = prompt;
          target.completion_tokens = completion;
          if (reasoning > 0) target.reasoning_tokens = reasoning;
          target.total_tokens = prompt + completion;
          aggUsage = target;
        };

        for (let round = 0; round < MAX_DISCOVERY_ROUNDS; round += 1) {
          if (closed) return;
          const reader = resp.body?.getReader();
          activeReader = reader;
          if (reader === undefined) {
            emitError("v5 returned an empty stream body");
            closed = true;
            try { controller.close(); } catch { /* closed */ }
            return;
          }
          const decoder = new TextDecoder();
          let buf = "";
          let eventName = "";
          let dataLines = [];
          const slots = new Map();
          let finishReason = "";
          let streamErr;
          let lastProgress = Date.now();
          let stalled = false;

          const handleFrame = () => {
            if (dataLines.length === 0) { eventName = ""; return; }
            const raw = dataLines.join("\n");
            dataLines = [];
            let d = {};
            try {
              const parsed = JSON.parse(raw);
              if (asRecord(parsed) !== undefined) d = parsed;
            } catch { eventName = ""; return; }
            const ev = eventName || String(d.event ?? d.type ?? "");
            eventName = "";
            if (PROGRESS_EVENTS.has(ev)) lastProgress = Date.now();
            // 跳过子代理帧（issue #168）：它们不是主对话的回复，也不计入主 usage。
            if (d.parent_agent_run_id) return;
            if (ev === "error") {
              streamErr = { code: d.code, message: String(d.message ?? d.msg ?? "Trae v5 returned an error") };
            } else if (ev === "context_config") {
              if (ctxId === "" && d.context_id) ctxId = String(d.context_id);
            } else if (ev === "history") {
              const history = asRecord(d.history);
              const hid = history?.history_id;
              if (hid !== undefined && !historyIds.includes(String(hid))) historyIds.push(String(hid));
              if (history?.conversation_id !== undefined) historyConversationId = String(history.conversation_id);
              if (history?.agent_run_id !== undefined) historyAgentRunId = String(history.agent_run_id);
            } else if (ev === "reasoning_delta") {
              const delta = String(d.delta ?? "");
              if (delta !== "") emit("output", { reasoning_content: delta });
            } else if (ev === "output_text_delta") {
              const delta = String(d.delta ?? "");
              if (delta !== "") emit("output", { response: delta });
            } else if (ev === "tool_call_delta") {
              const id = String(d.tool_call_id ?? d.id ?? "");
              const name = String(d.tool_name ?? "");
              const key = id || (d.index !== undefined ? `index:${String(d.index)}` : name !== "" ? `name:${name}` : `anonymous:${String(slots.size)}`);
              const slot = slots.get(key) ?? { id, name: "", pieces: [] };
              slots.set(key, slot);
              if (name !== "") slot.name = name;
              if (typeof d.arguments_delta === "string") slot.pieces.push(d.arguments_delta);
            } else if (ev === "token_usage") {
              addUsage(d);
            } else if (ev === "metadata" || ev === "timing_cost") {
              emit(ev, d);
            } else if (ev === "request_completion") {
              const status = String(d.status ?? "completed");
              finishReason = String(d.finish_reason ?? d.stop_reason ?? (status === "completed" ? "stop" : ""));
            }
          };

          try {
            for (;;) {
              if (closed) break;
              let timer;
              const next = await Promise.race([
                reader.read(),
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error("v5-idle-timeout")), Math.max(1_000, STALL_MS - (Date.now() - lastProgress)));
                }),
              ]).finally(() => { if (timer !== undefined) clearTimeout(timer); }).catch((error) => {
                if (error instanceof Error && error.message === "v5-idle-timeout") return { done: true, value: undefined };
                transportReadError = true;
                throw error;
              });
              if (next.done) { stalled = finishReason === "" && streamErr === undefined; break; }
              buf += decoder.decode(next.value, { stream: true });
              let idx = buf.indexOf("\n");
              while (idx >= 0) {
                const line = buf.slice(0, idx).replace(/\r$/, "");
                buf = buf.slice(idx + 1);
                idx = buf.indexOf("\n");
                if (line === "") handleFrame();
                else if (!line.startsWith(":")) {
                  if (line.startsWith("event:")) eventName = line.slice(6).trim();
                  else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
                }
              }
              if (streamErr !== undefined) break;
            }
            if (!stalled) handleFrame();
          } finally {
            try { await reader.cancel(); } catch { /* already closed */ }
          }

          if (streamErr !== undefined) {
            const is4026 = String(streamErr.code ?? "") === "4026";
            if (is4026 && !emittedVisible && context.retrySmallerBudget !== undefined) {
              const retryFn = context.retrySmallerBudget;
              context.retrySmallerBudget = undefined;
              const retried = await retryFn();
              if (retried !== undefined && retried.response.ok) {
                resp = retried.response;
                context.baseTurn = retried.body;
                ctxId = "";
                historyIds.length = 0;
                historyConversationId = "";
                historyAgentRunId = "";
                aggUsage = undefined;
                round = -1;
                continue;
              }
              if (retried !== undefined) await retried.response.body?.cancel().catch(() => {});
            }
            emitError(streamErr.message, streamErr.code);
            closed = true;
            try { controller.close(); } catch { /* closed */ }
            return;
          }
          if (stalled || finishReason === "") {
            emitError(`Trae v5 模型未在限定时间内给出有效回复（${context.modelLabel}）`, "V5_STALL", { extra: { v5Stall: true } });
            closed = true;
            try { controller.close(); } catch { /* closed */ }
            return;
          }

          const parsedCalls = [];
          let incompleteCalls = 0;
          for (const slot of slots.values()) {
            if (slot.name === "") continue;
            const args = mergeToolArgs(slot.pieces);
            if (args === undefined) { incompleteCalls += 1; continue; }
            parsedCalls.push({ id: slot.id, name: slot.name, args });
          }
          const { real, searches, invalid } = unwrapCalls(parsedCalls, context.tools);

          if (incompleteCalls > 0 || invalid > 0) {
            emitError("Trae v5 returned an incomplete tool call; it was not executed", "V5_INCOMPLETE_TOOL_CALL");
            closed = true;
            try { controller.close(); } catch { /* closed */ }
            return;
          }
          if (finishReason === "tool_calls" && parsedCalls.length > 0 && real.length === 0 && searches.length === 0) {
            emitError("Trae v5 called a tool this client did not declare", "V5_UNDECLARED_TOOL");
            closed = true;
            try { controller.close(); } catch { /* closed */ }
            return;
          }
          if (searches.length > 0 && real.length > 0) {
            context.logger?.info?.("dsh-trae-connect: v5 混合发现轮，直接交付真实工具调用", { searches: searches.length, tools: real.length });
          }

          if (finishReason === "tool_calls" && searches.length > 0 && real.length === 0) {
            if (ctxId === "") {
              emitError("Trae v5 未返回用于续轮的 context_id");
              closed = true;
              try { controller.close(); } catch { /* closed */ }
              return;
            }
            const results = searches.map((c) => {
              const a = c.args;
              const names = Array.isArray(a.tool_names) ? a.tool_names
                : Array.isArray(a.names) ? a.names
                : a.tool_name !== undefined ? [a.tool_name]
                : a.query !== undefined ? [a.query] : [];
              return {
                tool_call_id: c.id || `call_${randomBytes(8).toString("hex")}`,
                tool_name: "ToolSearch",
                status: "success",
                content: toolSearchResultText(names, context.tools),
                is_truncated: false,
              };
            });
            const base = context.baseTurn;
            const payload = {
              context_id: ctxId,
              history_id_list: [...historyIds],
              input: { tool_results: { results, materials: { goal: { reason: 4 }, session_initial_items: null } } },
              turn_context: base.turn_context,
              options: base.options,
              render_state: base.render_state,
              turn: {
                ...base.turn,
                ...(historyConversationId === "" ? {} : { conversation_id: historyConversationId }),
                ...(historyAgentRunId === "" ? {} : { agent_run_id: historyAgentRunId }),
              },
              biz_context: base.biz_context,
              compaction_capabilities: base.compaction_capabilities,
              output_length_recovery_supported: true,
              trustlayer_context: {},
            };
            const sealed = sealAgentV5Body(JSON.stringify(payload));
            const headers = buildAgentV5Headers(context.credential, context.identity, sealed, context.url);
            if (closed || context.signal?.aborted === true) return;
            requestAbort = new AbortController();
            const headerTimer = setTimeout(() => requestAbort?.abort(new Error("v5-continuation-timeout")), 180_000);
            let nextRes;
            try {
              nextRes = await openConnection(() => context.fetchImpl(context.url, {
                ...chatTransport(context.url),
                method: "POST",
                headers,
                body: sealed.body,
                signal: requestAbort.signal,
              }), requestAbort.signal);
            } catch (error) {
              emitError(`Trae v5 工具发现续轮失败：${describeFetchError(error)}`, "V5_STREAM_ERROR", { extra: { transportError: true } });
              closed = true;
              try { controller.close(); } catch { /* closed */ }
              return;
            } finally {
              clearTimeout(headerTimer);
            }
            if (!nextRes.ok) {
              const text = (await nextRes.text().catch(() => "")).slice(0, 512);
              const classified = classifyV5Failure(nextRes.status, text);
              emitError(text || `HTTP ${nextRes.status}`, classified?.status ?? nextRes.status, { extra: { v5ContinuationKind: classified?.kind ?? "client" } });
              closed = true;
              try { controller.close(); } catch { /* closed */ }
              return;
            }
            resp = nextRes;
            continue;
          }

          if (real.length > 0 && !HARD_FINISH_REASONS.has(finishReason)) {
            emit("output", { tool_calls: real });
            if (aggUsage !== undefined) emit("token_usage", aggUsage);
            emit("done", { finish_reason: "tool_calls" });
          } else {
            if (aggUsage !== undefined) emit("token_usage", aggUsage);
            emit("done", { finish_reason: finishReason || "stop" });
          }
          closed = true;
          try { controller.close(); } catch { /* closed */ }
          return;
        }
        emitError("Trae v5 工具发现轮次超出上限");
      } catch (error) {
        emitError(
          `Trae v5 流读取错误：${describeFetchError(error)}`,
          "V5_STREAM_ERROR",
          { extra: transportReadError ? { transportError: true } : { v5StreamError: true } },
        );
      } finally {
        context.signal?.removeEventListener("abort", onCallerAbort);
        if (!closed) {
          closed = true;
          try { controller.close(); } catch { /* closed */ }
        }
      }
    },
    cancel(reason) {
      closed = true;
      requestAbort?.abort(reason);
      return activeReader?.cancel(reason).catch(() => {}) ?? Promise.resolve();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const IMAGE_MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function inlineImage(p) {
  const url = typeof p?.image_url === "string" ? p.image_url : (p?.image_url?.url ?? p?.url);
  const m = typeof url === "string" ? /^data:([^;,]+)(?:;[^;,]*)*;base64,([\s\S]*)$/i.exec(url) : null;
  if (!m) return null;
  const mime = m[1].toLowerCase().replace("image/jpg", "image/jpeg");
  if (!IMAGE_MIME_EXT[mime]) return null;
  const data = Buffer.from(m[2], "base64");
  if (!data.length || data.length > MAX_IMAGE_BYTES) return null;
  return { data, mime };
}

const isImagePart = (p) =>
  !!p && typeof p === "object" && (p.type === "image_url" || p.type === "image" || p.type === "input_image" || p.image_url != null);

/** 与 flattenForV5 的 [Image #N] 编号一一对应的当前轮图片（无效图占 null）。 */
export function currentTurnImageSlots(messages) {
  let turnStart = messages.length;
  const last = asRecord(messages[messages.length - 1]);
  if (last && String(last.role ?? "").toLowerCase() === "user") {
    turnStart = messages.length - 1;
    while (turnStart > 0) {
      const prev = asRecord(messages[turnStart - 1]);
      if (prev && String(prev.role ?? "").toLowerCase() === "user") turnStart -= 1;
      else break;
    }
  }
  const slots = [];
  for (let i = turnStart; i < messages.length; i += 1) {
    const m = asRecord(messages[i]);
    if (!m || String(m.role ?? "").toLowerCase() !== "user") continue;
    const content = Array.isArray(m.content) ? m.content : [m.content];
    for (const part of content) {
      if (!isImagePart(part)) continue;
      slots.push(inlineImage(part));
    }
  }
  return slots;
}

export function createAgentV5Client(options = {}) {
  const { logger, explain, sanitize, settleCache } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function chatStream(credential, body, signal, report, reportSize) {
    const product = credential?.product?.id ?? credential?.product;
    if (product && product !== "cn") return undefined;
    const rawMessages = body?.openAIMessages ?? body?.messages;
    if (!Array.isArray(rawMessages)) return { ok: false, status: 400, kind: "client", message: "缺少消息" };
    const model = String(body.model ?? "").trim();
    if (model === "") return { ok: false, status: 400, kind: "client", message: "request has no model" };

    const prepared = prepareTaskHistory(fastTaskHistory(rawMessages, report), undefined, report);
    const messages = prepared.messages;
    const identity = taskIdentity(credential);
    const uploadOrigin = String(
      credential.agentTaskOrigin || process.env.DSH_TRAE_AGENT_TASK_ORIGIN || DEFAULT_UPLOAD_ORIGIN,
    ).replace(/\/+$/, "");

    const slots = currentTurnImageSlots(messages);
    const imageIds = [];
    try {
      for (const image of slots) {
        if (!image) { imageIds.push(undefined); continue; }
        const digest = createHash("sha256").update(image.data).digest("hex");
        imageIds.push(await uploadTaskImage(fetchImpl, uploadOrigin, credential, identity, image, signal, digest));
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, status: 502, kind: "upstream", message: `Trae 图片准备失败：${safeMessage(error, 300, credential)}` };
    }

    const payload = {
      model,
      messages,
      tools: body.tools,
      tool_choice: body.toolChoice,
      reasoning_effort: body.effort,
    };
    const origin = String(credential.gateway || DEFAULT_CHAT_ORIGIN).replace(/\/+$/, "");
    const url = origin + TRAE_AGENT_V5_PATH;

    const send = async (scale) => {
      const scaled = buildAgentV5Body(payload, model, credential, identity, imageIds, scale);
      const enc = sealAgentV5Body(JSON.stringify(scaled));
      const response = await openConnection(() => fetchImpl(url, {
        ...chatTransport(url),
        method: "POST",
        headers: buildAgentV5Headers(credential, identity, enc, url),
        body: enc.body,
        signal: signal ?? AbortSignal.timeout(180_000),
        redirect: "error",
      }), signal);
      return { response, body: scaled };
    };

    let initial;
    try {
      initial = await send(1);
    } catch (error) {
      if (signal?.aborted) throw error;
      return connectionFailure("Trae v5 网关", error);
    }
    let response = initial.response;
    let baseTurn = initial.body;

    if (!response.ok) {
      const text = (await errorPrefix(response)).slice(0, 1024);
      const refusal = v5Refusal(response.status, text);
      if (refusal) return refusal;
      logger?.warn?.("Trae v5 request failed", { status: response.status });
      if (/\b4026\b/.test(text) || /"code"\s*:\s*"?4026"?/.test(text)) {
        try {
          const retried = await send(0.5);
          if (retried.response.ok) {
            response = retried.response;
            baseTurn = retried.body;
          } else {
            const retryText = (await errorPrefix(retried.response)).slice(0, 1024);
            const refusal = v5Refusal(retried.response.status, retryText);
            if (refusal) return refusal;
            const classified = classifyV5Failure(retried.response.status, retryText);
            return {
              ok: false,
              status: 400,
              kind: mapKind(classified?.kind ?? "client"),
              message: retryText || text || "Trae v5 输入超出模型当前压缩预算，请精简上下文后重试",
            };
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          return { ok: false, status: 400, kind: "client", message: text || "Trae v5 输入超出模型当前压缩预算，请精简上下文后重试" };
        }
      } else {
        const classified = classifyV5Failure(response.status, text);
        if (classified === undefined) return undefined; // 让 fallback 链尝试 task / legacy
        return { ok: false, status: classified.status, kind: mapKind(classified.kind), message: text || `Trae v5 returned HTTP ${response.status}` };
      }
    }

    const sessionId = randomBytes(12).toString("hex");
    const v5Response = translateV5Response(response, {
      url,
      credential,
      identity,
      tools: declaredToolsOf(payload),
      baseTurn,
      signal,
      fetchImpl,
      logger,
      modelLabel: model,
      retrySmallerBudget: async () => {
        try { return await send(0.5); } catch { return undefined; }
      },
    });
    const reader = v5Response.body.getReader();
    const parser = createSseReader();
    let initialEvents;
    try {
      initialEvents = await readOpening(reader, parser);
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, status: 502, kind: "upstream", message: `Trae v5 首段读取失败：${safeMessage(error, 300, credential)}` };
    }
    const openingError = initialEvents.find((e) => e.event === "error");
    const openingProductive = initialEvents.some((e) =>
      e.event === "done" || (e.event === "output" && (e.data?.response || e.data?.reasoning_content || e.data?.tool_calls?.length)));
    if (openingError && !openingProductive) {
      if (openingError.data?.extra?.transportError === true) return connectionFailure("Trae v5", new Error());
      const refusal = v5Refusal(200, openingError.data);
      if (refusal) return refusal;
      const code = openingError.data?.code;
      const text = String(openingError.data?.message ?? "Trae v5 请求失败");
      if (String(code) === "4011" || /\baccess_rejected\b|\bU002\b/i.test(text)) {
        return { ok: false, status: 429, kind: "rate_limit", upstreamCode: 4011, message: safeMessage(text, 300, credential) };
      }
      return { ok: false, status: 502, kind: "upstream", message: safeMessage(text, 300, credential) };
    }

    const stream = translateOutput({
      reader,
      parser,
      initialEvents,
      body: { model: body.model, tools: body.tools },
      signal,
      report,
      sanitize: sanitize ?? ((text) => text),
      explain: (m) => (explain ? explain(m) : m),
      settle: (usage, lookupSignal) => (settleCache ? settleCache(usage, sessionId, credential.token, lookupSignal) : Promise.resolve(usage)),
    });
    return { ok: true, observed: typeof report === "function", response: stream };
  }

  return { chatStream };
}
