import { mergeTokenUsage } from "./cache-usage.js";
import { accessDenial } from "./access.js";
import { setTimeout as waitForConnection } from "node:timers/promises";
import { chatTransport } from "../../shared/chat-pool.js";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { openTrae, fastTaskHistory } from "./gateway-retry.js";
import { fitChat, MAX_WIRE } from "../../shared/budget.js";
import { errorPrefix, retryDelay, safeMessage } from "../../shared/http.js";
import { translateOutput } from "./output.js";
import { createSseReader } from "./events.js";

/**
 * Trae CN SOLO 任务通道：`POST /api/agent/v3/create_agent_task`。
 *
 * 2026-12-21 起部分账号的 `llm_utils_chat` 对任意模型 / function / 设备号形态统一回
 * `4011 access_rejected [U002]`（积分、Token、签到全部正常），官方客户端改用本任务通道。
 *
 * 线上契约（与官方客户端抓包交叉核对，真机实测）：
 * - 请求体先 AES-256-GCM 加密再 base64：`key = BASE_KEY` 前 8 字节与随机 8 字节 `salt`
 *   逐字节 XOR；`nonce` 为随机 12 字节；AAD 为 `x-requested-at`（unix 秒字符串）；
 *   请求头 `x-request-pin` 为 `salt` 的 hex，`x-requested-at` 为秒时间戳。
 * - 响应为明文 SSE：思考链在 `thought.reasoning_content`，可见正文在 `thought.thought`
 *   （或 `output` / `message` 事件的 `response` 字段）。
 * - 工具声明为 MCP server `"client"`；`mcp_tool_name` 必须是 `{ client: [...] }` 映射（数组会 400）。
 *   模型调用以 `tool_call` 事件的 `run_mcp {server_name, tool_name, args}` 返回，这里解包还原成
 *   OpenAI `tool_calls` 交给 DSH 本地执行。
 * - 图片先走资源上传接口拿 `image_id`，再以 `image` part 放进 `user_input`（不能直接塞 data URL）。
 */

export const TASK_PATH = "/api/agent/v3/create_agent_task";
const DEFAULT_TASK_ORIGIN = "https://api5-normal.mchost.guru";
const UPLOAD_URL_PATH = "/api/ide/v1/get_resource_upload_url";
const UPLOAD_COMMIT_PATH = "/api/ide/v1/commit_resource_upload_result";
const BASE_KEY_HEX = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";
const CLIENT_VERSION = "3.4.38";
const CLIENT_CODE = "20261124";
const IMAGE_MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const OLD_IMAGE_NOTE = "[历史图片（早前轮次已发过，本轮未重新附上）]";
const UNSEEN_IMAGE_NOTE = "[an image, which this model can't see]";
/** 明文任务 JSON 预算：加密后 base64 膨胀约 4/3，仍低于 8 MiB 上限。 */
const PLAIN_JSON_BUDGET = Math.floor(MAX_WIRE * 0.6);
/** 消息副本预算：提示词会在任务体里以多份字段与转义形式出现，留出充足余量。 */
const MESSAGE_JSON_BUDGET = Math.floor(MAX_WIRE * 0.12);
const IMAGE_CACHE_TTL = 60 * 60 * 1000;
const IMAGE_CACHE_MAX = 500;

const uploadedImages = new Map();

function taskOrigin(credential) {
  return String(credential.agentTaskOrigin || process.env.DSH_TRAE_AGENT_TASK_ORIGIN || DEFAULT_TASK_ORIGIN).replace(
    /\/+$/,
    "",
  );
}

/** 请求体加密：返回 { body, pin, at }，pin/at 直接作为 x-request-pin / x-requested-at 请求头。 */
export function sealPayload(
  plain,
  { salt = randomBytes(8), nonce = randomBytes(12), at = Math.floor(Date.now() / 1000) } = {},
) {
  const key = Buffer.from(BASE_KEY_HEX, "hex");
  for (let i = 0; i < 8; i++) key[i] ^= salt[i];
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(String(at), "ascii"));
  const ct = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final()]);
  return {
    body: Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64"),
    pin: Buffer.from(salt).toString("hex"),
    at: String(at),
  };
}

/** 聊天用的稳定设备身份：15 位纯数字 device_id + 64 位 hex machine_id（CN 聊天通道的形态约束）。 */
export function taskIdentity(credential) {
  const uid = String(credential.userId || "");
  const rawDevice = String(credential.deviceId || "");
  const deviceId =
    /^\d{15}$/.test(rawDevice) || (uid === "" && /^\d{1,15}$/.test(rawDevice))
      ? rawDevice
      : (() => {
          const hash = createHash("sha256").update(`trae-cn-device\0${rawDevice}\0${uid}`).digest("hex");
          const n = BigInt("0x" + hash.slice(0, 30));
          return String(100_000_000_000_000n + (n % 900_000_000_000_000n));
        })();
  const machineId = /^[0-9a-f]{64}$/i.test(String(credential.machineId || ""))
    ? String(credential.machineId).toLowerCase()
    : createHash("sha256").update(`trae-cn-machine\0${rawDevice}\0${uid}`).digest("hex");
  return { uid, deviceId, machineId };
}

function taskHeaders(credential, identity, sealed) {
  const trace = randomBytes(16).toString("hex");
  const span = randomBytes(8).toString("hex");
  const token = credential.token;
  return {
    "Content-Type": "application/json",
    Accept: sealed ? "text/event-stream" : "application/json",
    ...(sealed ? { "Accept-Encoding": "identity" } : {}),
    "User-Agent": "TraeClient/TTNet",
    Authorization: `Cloud-IDE-JWT ${token}`,
    "X-Cloudide-Token": token,
    "X-Ide-Token": token,
    "X-Uid": identity.uid,
    "X-App-Id": credential.appId,
    "App-Version": CLIENT_VERSION,
    "X-App-Version": CLIENT_VERSION,
    "X-Ide-Version": CLIENT_VERSION,
    "X-Ide-Version-Code": CLIENT_CODE,
    "X-App-Version-Code": CLIENT_CODE,
    "X-Ide-Version-Type": "stable",
    "X-Plugin-Channel": "stable_cn",
    "Package-Type": "stable_cn",
    "X-Device-Id": identity.deviceId,
    "X-Machine-Id": identity.machineId,
    "X-Device-Type": "windows",
    "X-Device-Cpu": "Intel",
    "X-OS-Version": "Windows 11 Pro",
    "X-Device-Brand": encodeURIComponent("All Series"),
    "Request-Traffic-Type": "prod",
    "X-User-Region": "CN",
    "X-Harness": "1",
    "X-Bridge-Transport": "aha",
    "X-Agent-Host-Type": "0",
    "X-Lgw-Req-Sdk-Type": "3",
    "X-Custom-Trace-Id": trace,
    "X-Helios":"1:abc:def",
    "X-Medusa":"mabc",
    Traceparent: `00-${trace}-${span}-01`,
    "X-Flow-Traceparent": `04-${trace}-${span}-01`,
    "X-Request-Id": "req_" + randomUUID(),
    "X-Trae-Request-Id": randomUUID(),
    ...(sealed
      ? { "X-Request-Pin": sealed.pin, "X-Requested-At": sealed.at, "X-Requested-At-Ms": String(Date.now()) }
      : {}),
  };
}

const isImagePart = (p) =>
  !!p && typeof p === "object" && (p.type === "image_url" || p.type === "image" || p.type === "input_image" || p.image_url != null);

function partText(p) {
  if (typeof p === "string") return p;
  if (!p || typeof p !== "object") return "";
  if (["text", "input_text", "output_text"].includes(p.type) || (!p.type && "text" in p))
    return String(p.text ?? p.content ?? "");
  return "";
}

function partsOf(content) {
  if (content == null) return [];
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) return content;
  return [content];
}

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

/**
 * 把 OpenAI 多轮消息压成任务的一个 `user_input` 提示词：
 * system / developer 单独作为 `raw_rules` 下发；工具调用与工具结果保留 call_id 和名称；
 * 只把当前轮（用户最新提问及其后的工具回传）里的内联图片挑出来准备上传。
 */
export function flattenTaskMessages(messages, { seesImages = true } = {}) {
  if (!Array.isArray(messages)) return null;
  const back = (i, on) => {
    while (i > 0 && on(String(messages[i - 1]?.role ?? "").toLowerCase())) i--;
    return i;
  };
  const end = back(messages.length, (r) => r === "assistant");
  const asked = back(end, (r) => r !== "assistant");
  const userEnd = back(end, (r) => r !== "user");
  const userFrom = back(userEnd, (r) => r === "user");
  const images = [];
  let totalImageBytes = 0;
  let lost = false;
  let at = 0;
  const picture = (p) => {
    if (!seesImages) return UNSEEN_IMAGE_NOTE;
    const image = at >= asked || (at >= userFrom && at < userEnd) ? inlineImage(p) : null;
    if (image && totalImageBytes + image.data.length <= MAX_TOTAL_IMAGE_BYTES) {
      totalImageBytes += image.data.length;
      images.push(image);
      return `[Image #${images.length}]`;
    }
    if (at >= asked) lost = true;
    return OLD_IMAGE_NOTE;
  };
  const said = (content) =>
    partsOf(content)
      .map((p) => (isImagePart(p) ? picture(p) : partText(p)))
      .filter(Boolean)
      .join("\n")
      .trim();
  const names = new Map();
  for (const m of messages) {
    const calls = Array.isArray(m?.tool_calls) ? m.tool_calls : [];
    for (const tc of calls) {
      const fn = tc?.function ?? tc?.function_call;
      const id = tc?.id;
      const name = fn?.name ?? tc?.name;
      if (id && name) names.set(String(id), String(name));
    }
  }
  const blocks = [];
  const system = [];
  for (at = 0; at < messages.length; at++) {
    const m = messages[at];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role ?? "user").toLowerCase();
    if (role === "system" || role === "developer") {
      const t = said(m.content);
      if (t) system.push(t);
      continue;
    }
    if (role === "user") blocks.push("User: " + said(m.content));
    else if (role === "assistant") {
      const t = said(m.content);
      let out = t ? "Assistant: " + t : "Assistant:";
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const fn = tc?.function ?? tc?.function_call ?? {};
        const name = String(fn.name ?? tc?.name ?? "").trim();
        let args = fn.arguments;
        if (args && typeof args === "object") args = JSON.stringify(args);
        out += `\n[Assistant called tool ${name} (call_id=${tc?.id ?? ""}) with arguments: ${args ?? ""}]`;
      }
      blocks.push(out);
    } else if (role === "tool" || role === "function") {
      const id = String(m.tool_call_id ?? "");
      const name = String(m.name ?? names.get(id) ?? "").trim();
      blocks.push(`Tool result (call_id=${id}${name ? ", name=" + name : ""}):\n` + said(m.content));
    } else blocks.push(`${role}: ${said(m.content)}`);
  }
  if (!blocks.length || lost) return null;
  return { prompt: blocks.join("\n\n"), system: system.join("\n\n"), images };
}

async function postJson(fetchImpl, url, headers, body, signal) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  const doc = JSON.parse(text || "{}");
  return doc && typeof doc === "object" ? { ...doc, ...(doc.Result ?? doc.result ?? doc.data ?? {}) } : {};
}

function findOverrideId(v, depth = 0) {
  if (!v || typeof v !== "object" || depth > 6) return "";
  if (typeof v.override_resource_id === "string" && v.override_resource_id) return v.override_resource_id;
  if (typeof v.overrideResourceId === "string" && v.overrideResourceId) return v.overrideResourceId;
  for (const x of Object.values(v)) {
    const found = findOverrideId(x, depth + 1);
    if (found) return found;
  }
  return "";
}

/** 按官方 IDE 资源接口上传一张内联图片（上传 URL → PUT CRC32 → 提交结果），按账号+内容哈希缓存。 */
export async function uploadTaskImage(fetchImpl, origin, credential, identity, image, signal, digest = createHash("sha256").update(image.data).digest("hex")) {
  const key = `${identity.uid || credential.token.slice(-16)}|${digest}`;
  const hit = uploadedImages.get(key);
  if (hit && Date.now() - hit.at < IMAGE_CACHE_TTL) return hit.id;

  const headers = taskHeaders(credential, identity, null);
  const to = await postJson(
    fetchImpl,
    origin + UPLOAD_URL_PATH,
    headers,
    { targets: [`${randomUUID()}.${IMAGE_MIME_EXT[image.mime]}`], biz_type: "image" },
    signal,
  );
  const store = Array.isArray(to.store_infos) ? to.store_infos[0] : undefined;
  const rawHost = Array.isArray(to.upload_hosts) ? to.upload_hosts[0] : to.upload_hosts;
  if (!store?.store_uri || !rawHost) throw new Error("资源上传接口未返回上传地址");
  const host = /^https?:\/\//i.test(String(rawHost)) ? String(rawHost) : "https://" + String(rawHost);
  const putUrl = `${host.replace(/\/+$/, "")}/${String(store.store_uri).replace(/^\/+/, "")}`;
  const crc = (crc32(image.data) >>> 0).toString(16).padStart(8, "0");
  const put = await fetchImpl(putUrl, {
    method: "PUT",
    headers: {
      Authorization: String(store.auth ?? ""),
      "Content-CRC32": crc,
      "Content-Type": image.mime,
    },
    body: image.data,
    signal,
  });
  if (!put.ok) {
    await put.body?.cancel().catch(() => {});
    throw new Error(`图片上传失败（HTTP ${put.status}）`);
  }
  await put.body?.cancel().catch(() => {});

  let committed = {};
  try {
    committed = await postJson(
      fetchImpl,
      origin + UPLOAD_COMMIT_PATH,
      headers,
      {
        oids: [store.store_uri],
        success_oids: [store.store_uri],
        session_key: to.session_key ?? to.sessionKey,
        biz_type: "image",
      },
      signal,
    );
  } catch {
    /* commit 仅用于换取覆盖 ID，失败不影响已上传的对象 */
  }
  signal?.throwIfAborted();
  const id = findOverrideId(committed) || findOverrideId(to) || String(store.store_uri);
  uploadedImages.delete(key);
  uploadedImages.set(key, { id, at: Date.now() });
  if (uploadedImages.size > IMAGE_CACHE_MAX) uploadedImages.delete(uploadedImages.keys().next().value);
  return id;
}

function offeredTools(tools, toolChoice) {
  if (!Array.isArray(tools) || toolChoice === "none") return [];
  let only = "";
  if (typeof toolChoice === "string" && !["auto", "required", "any", ""].includes(toolChoice)) only = toolChoice;
  else if (toolChoice && typeof toolChoice === "object")
    only = String(toolChoice.function?.name ?? toolChoice.name ?? "");
  const seen = new Set();
  const out = [];
  for (const t of tools) {
    const fn = t?.function && typeof t.function === "object" ? t.function : t;
    const name = String(fn?.name ?? "").trim();
    if (!name || name.startsWith(TRAE_SLOT_PREFIX) || seen.has(name) || (only && name !== only)) continue;
    seen.add(name);
    let schema = fn.parameters ?? { type: "object", properties: {} };
    if (typeof schema !== "string") schema = JSON.stringify(schema);
    else {
      try {
        JSON.parse(schema);
      } catch {
        schema = JSON.stringify({ type: "object", properties: {} });
      }
    }
    out.push({ name, full_label: "client_" + name, description: String(fn.description ?? ""), input_schema: schema });
  }
  return out;
}

function toolNote(names) {
  if (!names.length) return "";
  return `Available tools: ${names.join(", ")}.\nOnly these can be run in this conversation. Call one through run_mcp, with server_name "client" and tool_name exactly as written here. A call to any other name fails, even if an earlier turn made one.`;
}

function dayInfo(now) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}${p.month}${p.day} 00:00:00, ${p.weekday}` };
}

function renderVariables(identity, model, prompt, system, now) {
  const d = dayInfo(now);
  return {
    agent_name: "Agent",
    agent_type: "solo_agent",
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: "finish",
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: model,
    date: d.date,
    // 时钟只精确到天，避免每秒变化击穿服务端前缀缓存。
    current_time: d.stamp,
    user_timezone: "Asia/Shanghai",
    workspace_folder: "",
    workspace_folders: "",
    workspace_rule: "",
    global_rule: "",
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: system || null,
    system_type: "Windows",
    locale: "zh-cn",
    language_settings: "zh-cn",
    environment_context: "",
    os_version: "Windows 11 Pro",
    available_commands: null,
    actived_environments: "",
    supported_environments: "",
    init_env_enabled: "true",
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals:
      "<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>",
    terminal_shell_type: "powershell7+",
    memory_info: null,
    project_chat_memory_folder: "",
    chat_memory_folder: "",
    project_id_for_chat_memory: "",
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: "",
    brand: "Trae",
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: "",
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: "",
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: "",
    unique_user_id: identity.deviceId || identity.uid,
    workspace_id: "",
    user_data_dir: "",
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: "",
    raw_input: prompt,
    input: prompt,
    doc_type: "",
    sandbox_mode_enabled: "true",
    sandbox_filesystem_config: "",
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  };
}

function uuidFromHash(text) {
  const b = Buffer.from(createHash("sha256").update(text).digest().subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Trae CN validates the list size even when MCP is disabled.
const TRAE_SLOT_PREFIX = "__trae_client_tool_slot_";
function availableToolList(mcpTools) {
  const names = mcpTools.map(tool => tool.full_label);
  while (names.length < 16) names.push(TRAE_SLOT_PREFIX + names.length);
  return names;
}
function buildTaskBody({
  credential,
  identity,
  model,
  effort,
  prompt,
  system,
  imageIds,
  conversationId,
  sessionId,
  mcpTools,
}) {
  const query = JSON.stringify([
    { type: "text", data: { content: prompt } },
    ...imageIds.map((image_id) => ({ type: "image", data: { image_id } })),
  ]);
  const body = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: "",
    conversation_id: conversationId,
    session_id: sessionId,
    user_id: identity.uid,
    device_id: identity.deviceId,
    ide_version: CLIENT_VERSION,
    plugin_channel: "stable_cn",
    agent_type: "solo_agent",
    function: "solo_agent",
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: "v3",
    mode_type: 2,
    is_solo_mode: true,
    session_type: "side_chat",
    permission_profile_id: "auto_approval",
    extra: { auth_token: credential.token, user_scope: "marscode" },
    query,
    user_input: {
      id: randomBytes(12).toString("hex"),
      messages: [{ type: "text", text_content: prompt }, ...imageIds.map((image_id) => ({ type: "image", image_id }))],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolList(mcpTools),
    mcp_tool_list: mcpTools.length ? [{ server_name: "client", defer_loading_server_name: "client", tools: mcpTools }] : [],
    mcp_tool_name: mcpTools.length ? { client: mcpTools.map((t) => t.name) } : {},
    render_context: {
      variables: JSON.stringify(renderVariables(identity, model, prompt, system, new Date())),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: "",
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: system ? [{ file_path: "SYSTEM_INSTRUCTIONS.md", content: system, rule_type: "always_apply" }] : [],
  };
  if (effort) body.reasoning_effort_level = String(effort);
  return body;
}

function restoreSearchQueries(pieces, args) {
  // Trae can send per-index deltas with empty placeholders for earlier items.
  const last = args.queries;
  if (!Array.isArray(last) || pieces.length < 2 || !last.includes("")) return;
  const merged = [];
  for (const piece of pieces) {
    let obj;
    try { obj = JSON.parse(piece); } catch { return; }
    const q = obj?.queries ?? obj?.args?.queries ?? obj?.arguments?.queries;
    if (q === undefined) continue;
    if (!Array.isArray(q) || q.length > last.length || q.some(v => typeof v !== "string")) return;
    q.forEach((v, i) => {
      const prev = merged[i] ?? "";
      merged[i] = v.startsWith(prev) ? v : prev + v;
    });
  }
  if (merged.length === last.length) merged.forEach((v, i) => { last[i] = v; });
}
/** 合并工具参数分片：先尝试整段拼接 JSON，兼容逐键累计快照。 */
export function mergeTaskArguments(pieces, strict = false) {
  const strings = pieces.filter((p) => typeof p === "string" && p !== "");
  if (strings.length) {
    try {
      const whole = JSON.parse(strings.join(""));
      if (whole && typeof whole === "object" && !Array.isArray(whole)) return whole;
    } catch {
      // Some responses repeat the growing JSON prefix instead of sending
      // deltas. Accept the final snapshot only if every prefix is consistent.
      if (strings.length > 1 && strings.every((v, i) => !i || v.startsWith(strings[i-1]))) {
        try {
          const snapshot = JSON.parse(strings.at(-1));
          if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) return snapshot;
        } catch { /* incomplete snapshots are rejected below */ }
      }
    }
  }
  const keys = new Map();
  for (const piece of pieces) {
    let o = piece;
    if (typeof o === "string") {
      try {
        o = JSON.parse(o);
      } catch {
        if (strict) return undefined;
        continue;
      }
    }
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      if (strict) return undefined;
      continue;
    }
    for (const [k, v] of Object.entries(o)) {
      const slot = keys.get(k) ?? { s: "", str: false, raw: undefined };
      keys.set(k, slot);
      if (typeof v === "string") {
        if (strict && slot.raw !== undefined) return undefined;
        if (!v && slot.str) continue;
        slot.str = true;
        slot.s = slot.s && v.startsWith(slot.s) ? v : slot.s + v;
      } else {
        if (strict && slot.str) return undefined;
        // MCP can send one nested argument per frame. Preserve earlier keys.
        if ((k === "args" || k === "arguments") && v && typeof v === "object" && !Array.isArray(v) &&
            slot.raw && typeof slot.raw === "object" && !Array.isArray(slot.raw)) {
          for (const [field, value] of Object.entries(v))
            Object.defineProperty(slot.raw, field, { value, configurable: true, enumerable: true, writable: true });
        } else slot.raw = v && typeof v === "object" && !Array.isArray(v) ? { ...v } : v;
      }
    }
  }
  const out = {};
  for (const [k, slot] of keys) {
    Object.defineProperty(out, k, { value: slot.str ? slot.s : slot.raw, enumerable: true });
  }
  return out;
}

function unwrapCall(name, args, declared) {
  if (name !== "run_mcp" || !args || typeof args !== "object")
    return { name, args: args && typeof args === "object" ? args : {} };
  let inner = String(args.tool_name ?? args.name ?? "").trim();
  if (!inner) return undefined;
  if (!declared.has(inner) && inner.startsWith("client_") && declared.has(inner.slice(7))) inner = inner.slice(7);
  let a = args.args ?? args.arguments;
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {
      return undefined;
    }
  }
  if (a != null && (typeof a !== "object" || Array.isArray(a))) return undefined;
  return { name: inner, args: a ?? {} };
}

const plainToolName = (name) => String(name).toLowerCase().replace(/[\s_.-]+/g, "");

function mapToDeclared(name, declared) {
  if (declared.has(name)) return name;
  if (name.startsWith("client_") && declared.has(name.slice(7))) return name.slice(7);
  const p = plainToolName(name);
  const candidates = [...declared].filter((d) => plainToolName(d) === p);
  return candidates.length === 1 ? candidates[0] : name;
}

/** 聚合一回合内多次模型调用的 token_usage：prompt 取首轮，输出与思考累加（跳过同 prompt 的重复帧）。 */
function aggregateUsage(usages) {
  // A task can split prompt, cache and completion counters across SSE events.
  // Repeated snapshots replace counters, while a new prompt starts a new call.
  const calls = [];
  for (const event of usages) {
    const next = mergeTokenUsage(undefined, event);
    const last = calls.at(-1);
    if (!last || (next.prompt_tokens != null && last.prompt_tokens != null &&
        next.prompt_tokens !== last.prompt_tokens)) calls.push(next);
    else calls[calls.length - 1] = mergeTokenUsage(last, event);
  }
  const first = calls[0];
  if (!first || !calls.some(u => u.prompt_tokens != null || u.completion_tokens != null)) return;
  const prompt = first.prompt_tokens ?? 0;
  const completion = calls.reduce((sum, u) => sum + (u.completion_tokens ?? 0), 0);
  const reasoning = calls.reduce((sum, u) => sum + (u.reasoning_tokens ?? 0), 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(reasoning ? { reasoning_tokens: reasoning } : {}),
    prompt_tokens_details: first.prompt_tokens_details,
  };
}

const FINISH_MAP = {
  end_turn: "stop",
  tool_use: "tool_calls",
  tool_calls: "tool_calls",
  stop: "stop",
  max_tokens: "length",
  length: "length",
  content_filter: "content_filter",
};

/**
 * 把 `create_agent_task` 的 SSE 流包装成 `translateOutput` 认识的事件解析器，
 * 复用插件已有的背压、首帧即发、abort 清理、用量结算与遥测上报逻辑。
 */
export function createTaskTranslator({ tools, explain }) {
  const inner = createSseReader();
  const declared = new Set();
  const required = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    const name = String(t?.function?.name ?? t?.name ?? "").trim();
    if (!name || name.startsWith(TRAE_SLOT_PREFIX)) continue;
    declared.add(name);
    let schema = t.function?.parameters ?? t.input_schema ?? t.parameters;
    if (typeof schema === "string") {
      try { schema = JSON.parse(schema); } catch { continue; }
    }
    if (Array.isArray(schema?.required)) required.set(name, schema.required);
  }
  const calls = new Map();
  const indexes = new Map();
  const ids = new Map();
  const usages = [];
  const state = { ended: false, failed: false, errorCode: undefined, errorMessage: "", sawProductive: false };
  let argumentBytes = 0;

  function flushTerminal(data = {}) {
    if (state.ended) return [];
    state.ended = true;
    const out = [];
    const reason = String(data?.finish_reason ?? data?.stop_reason ?? "").trim().toLowerCase();
    if (["error", "failed", "cancelled", "canceled"].includes(reason)) {
      state.failed = true;
      state.errorMessage ||= "Trae 任务未正常完成";
    }
    if (!calls.size && ["tool_calls", "tool_use"].includes(reason)) {
      state.failed = true;
      state.errorMessage = "Trae 工具调用缺少参数事件";
    }
    if (calls.size && ["length", "max_tokens", "content_filter"].includes(reason)) {
      state.failed = true;
      state.errorMessage = "Trae 工具调用被截断";
    }
    const callList = [];
    for (const slot of calls.values()) {
      if (state.failed) break; // Never publish a partial tool call after EOF.
      const merged = mergeTaskArguments(slot.pieces, true);
      const u = merged && unwrapCall(slot.name, merged, declared);
      const finalName = u && mapToDeclared(u.name, declared);
      if (!finalName || !declared.has(finalName) || required.get(finalName)?.some(k => !Object.hasOwn(u.args, k))) {
        state.failed = true;
        state.errorMessage = "Trae 工具名未声明或参数不完整，本轮未提交工具调用";
        break;
      }
      if (finalName === "web_search") restoreSearchQueries(slot.pieces, u.args);
      callList.push({
        index: callList.length,
        id: slot.id || "call_" + randomBytes(12).toString("hex"),
        type: "function",
        function: { name: finalName, arguments: JSON.stringify(u.args) },
      });
    }
    if (!state.failed && callList.length) out.push({ event: "output", data: { tool_calls: callList } });
    const usage = aggregateUsage(usages);
    if (usage) out.push({ event: "token_usage", data: usage });
    if (state.failed || (!callList.length && !state.sawProductive)) {
      state.failed = true;
      out.push({
        event: "error",
        data: { message: state.errorMessage || "Trae agent task 未返回任何文本或工具调用" },
      });
    }
    const f = FINISH_MAP[reason];
    out.push({ event: "done", data: { finish_reason: state.failed ? "error" : f || "stop" } });
    return out;
  }

  function handleRaw({ event, data }) {
    const name = String(event || "message");
    const d = data && typeof data === "object" && !Array.isArray(data) ? data : null;
    const isBareError =
      name === "message" &&
      (d ? !d.thought && !d.content && !d.response && (d.code != null || d.error != null) : typeof data === "string");
    if (name === "error" || isBareError) {
      if (state.ended) return [];
      const e = d?.error && typeof d.error === "object" ? d.error : {};
      const message = String(d?.message ?? d?.msg ?? e.message ?? (typeof data === "string" ? data : "") ?? "未知错误");
      const rawCode = Number(d?.code ?? e.code);
      const code = Number.isFinite(rawCode) && rawCode !== 0 ? rawCode : undefined;
      state.ended = true;
      state.failed = true;
      state.errorCode = code;
      state.denied = accessDenial(200, data);
      state.errorMessage = state.denied?.message ?? message;
      const hint = state.denied?.message ?? explain(message);
      return [{ event: "error", data: { message: hint } }, { event: "done", data: { finish_reason: "error" } }];
    }
    if (state.ended || !d) return [];

    if (name === "thought") {
      const reasoning = typeof d.reasoning_content === "string" ? d.reasoning_content : "";
      const text = typeof d.thought === "string" ? d.thought : "";
      if (text) state.sawProductive = true;
      if (!reasoning && !text) return [];
      return [
        { event: "output", data: { ...(reasoning ? { reasoning_content: reasoning } : {}), ...(text ? { response: text } : {}) } },
      ];
    }
    if (name === "output" || name === "message") {
      const reasoning = typeof d.reasoning_content === "string" ? d.reasoning_content : "";
      const text =
        typeof d.response === "string" && d.response ? d.response : typeof d.content === "string" ? d.content : "";
      if (text) state.sawProductive = true;
      if (!reasoning && !text) return [];
      return [
        { event: "output", data: { ...(reasoning ? { reasoning_content: reasoning } : {}), ...(text ? { response: text } : {}) } },
      ];
    }
    if (name === "tool_call") {
      const id = String(d.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? "").trim();
      const tname = String(d.tool_name ?? d.name ?? "").trim();
      const index = Number.isInteger(d.index) ? d.index : undefined;
      const key = id ? "id:" + id : index !== undefined ? "index:" + index : "name:" + tname;
      let slot = ids.get(id) ?? calls.get(key) ?? (index !== undefined ? indexes.get(index) : undefined);
      if (slot && id && slot.id && slot.id !== id) throw new Error("Trae 工具索引冲突");
      if (!id && index === undefined && !tname && calls.size === 1) slot = calls.values().next().value;
      if (!slot && !id && !tname) throw new Error("Trae 工具参数缺少调用标识");
      if (!slot) {
        if (calls.size >= 1024) throw new RangeError("Trae 工具调用数量超限");
        slot = { id, name: tname, pieces: [] };
        calls.set(key, slot);
      }
      if (id) { slot.id = id; ids.set(id, slot); }
      if (index !== undefined) {
        if (indexes.has(index) && indexes.get(index) !== slot) throw new Error("Trae 工具索引冲突");
        indexes.set(index, slot);
      }
      if (slot.name && tname && slot.name !== tname) throw new Error("Trae 工具调用标识冲突");
      if (tname) slot.name = tname;
      const args = d.arguments ?? d.args;
      if (args != null && args !== "") {
        const piece = typeof args === "string" ? args : JSON.stringify(args);
        argumentBytes += Buffer.byteLength(piece);
        if (argumentBytes > MAX_WIRE || slot.pieces.length >= 65536) throw new RangeError("Trae 工具参数超限");
        slot.pieces.push(piece);
      }
      return [];
    }
    if (name === "token_usage") {
      if (usages.length >= 4096) throw new RangeError("Trae 用量事件超限");
      usages.push(d);
      return [];
    }
    if (name === "turn_completion" || name === "done" || name === "chat_done") {
      return flushTerminal(d);
    }
    return [];
  }

  return {
    state,
    push(bytes) {
      return inner.push(bytes).flatMap(handleRaw);
    },
    end() {
      const out = inner.end().flatMap(handleRaw);
      if (state.ended) return out;
      state.failed = true;
      state.errorMessage = state.errorMessage || "Trae agent task 流在完成事件前中断";
      return [...out, ...flushTerminal({ finish_reason: "error" })];
    },
  };
}

// Count only fields sent to the task model. Uploaded images are referenced by
// ID, so their base64 strings and discarded reasoning must not evict history.
export function prepareTaskHistory(messages, limit = MESSAGE_JSON_BUDGET, report) {
  const images = new Map();
  const copy = messages.map(m => {
    if (!m || typeof m !== "object") return m;
    const { role, name, tool_call_id, tool_calls } = m;
    const content = Array.isArray(m.content) ? m.content.map(part => {
      if (isImagePart(part)) {
        const ref = { type: "image", index: images.size };
        images.set(ref, part);
        return ref;
      }
      return typeof part === "string" ? { type: "text", text: part } :
        { type: "text", text: partText(part) };
    }) : m.content;
    return { role, name, tool_call_id, tool_calls, content };
  });
  const payload = { messages: copy };
  const wire = JSON.stringify(payload);
  const size = Buffer.byteLength(wire);
  if (size <= limit) return { messages, size };
  fitChat(payload, wire, report, limit);
  if (images.size) for (const m of copy) {
    if (!Array.isArray(m?.content)) continue;
    m.content = m.content.map(p => images.get(p) ?? p);
  }
  return { messages: copy, size };
}

function firstUserText(messages) {
  for (const m of Array.isArray(messages) ? messages : []) {
    if (String(m?.role ?? "").toLowerCase() !== "user") continue;
    const text = partsOf(m.content)
      .map(partText)
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

function codeFromText(text) {
  try {
    const j = JSON.parse(text);
    const code = Number(j?.code ?? j?.error?.code);
    return Number.isFinite(code) && code !== 0 ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 国内版默认走任务通道，其他产品优先使用旧通道。明确拒绝、认证失败和限流均不回退。
 * 允许回退的 4011 在任务通道成功打开后记住该账号的选择 6 小时。
 * `DSH_TRAE_AGENT_TASK=1` 强制任务通道，`=0` 关闭回退（仅用于排查）。
 */
export function createFallbackChatClient({ legacy, task, logger, env = process.env, home }) {
  const preferences = new Map();
  const ttl = 6 * 3600000;
  return async function chatStream(credential, body, signal, report, reportSize) {
    const mode = env.DSH_TRAE_AGENT_TASK;
    // Keep a single retry allowance across both routes, even during fallback.
    let retried = false;
    function open(send) {
      if (retried) return send(body);
      const original = body.openAIMessages;
      let first = true;
      return openTrae(messages => {
        if (!first) retried = true;
        first = false;
        const input = messages === original ? body : Object.create(body, {
          openAIMessages: { value: messages, enumerable: true },
        });
        return send(input);
      }, original, signal, reportSize, {
        session: body.localSession, model: body.model, account: credential.userId, channel: credential.gateway,
      });
    }
    const run = () => open(input => task.chatStream(credential, input, signal, report, reportSize));
    const runLegacy = () => open(input => legacy(credential, input, signal, report, reportSize));
    if (mode === "1" || (mode !== "0" && (credential.product?.id ?? credential.product) === "cn")) return run();
    if (mode === "0") return runLegacy();
    const key = createHash("sha256").update(JSON.stringify([
      credential.product?.id, credential.gateway, credential.appId, credential.userId || credential.token
    ])).digest("hex");
    const file = home && credential.userId && join(home, ".hub-trae-route-" + key);
    if (!preferences.has(key)) {
      let expires = 0;
      if (file) {
        try { expires = Number(readFileSync(file, "utf8")); } catch { /* optional */ }
      }
      if (preferences.size >= 256) preferences.delete(preferences.keys().next().value);
      preferences.set(key, expires <= Date.now() + ttl ? expires : 0);
    }
    if (preferences.get(key) > Date.now()) {
      const result = await run();
      if (!result.ok && !signal?.aborted && [401, 403, 404, 405].includes(result.status)) {
        preferences.set(key, 0);
        if (file) void unlink(file).catch(() => {});
      }
      return result;
    }
    const result = await runLegacy();
    if (result.ok || signal?.aborted || result.upstreamCode !== 4011 || [401, 403, 429].includes(result.status) || result.kind === "trae_access_denied") return result;
    logger?.info?.("Trae 正在切换至任务通道");
    const next = await run();
    if (next.ok && !signal?.aborted) {
      const expires = Date.now() + ttl;
      preferences.set(key, expires);
      if (file) void writeFile(file, String(expires), { mode: 0o600 }).catch(() => {});
    }
    return next;
  };
}

// Only retry failures before the POST can reach the gateway.
const connectFailures = new Set(["EAI_AGAIN","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH","UND_ERR_CONNECT_TIMEOUT"]);
function canRetryConnect(cause) {
  if (cause?.errors?.length) return cause.errors.every(canRetryConnect);
  if (["UND_ERR_SOCKET","ECONNRESET","EPIPE"].includes(cause?.code) &&
      cause.socket?.bytesWritten === 0 && cause.socket?.bytesRead === 0) return true;
  return connectFailures.has(cause?.code) ||
    (cause?.syscall === "connect" && ["ETIMEDOUT","ECONNRESET"].includes(cause.code));
}
async function openTaskConnection(send, signal) {
  try { return await send(); }
  catch (error) {
    if (signal?.aborted || !canRetryConnect(error?.cause ?? error)) throw error;
    await waitForConnection(750, undefined, {signal});
    signal?.throwIfAborted();
    return send();
  }
}

export function createAgentTaskClient(options) {
  const { logger, explain, sanitize, settleCache } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  /** 会话卡住（上游对同一 conversation_id 反复回 4011）时记住轮换后的盐。 */
  const conversationSalts = new Map();

  async function runTaskRequest(credential, identity, taskBody, body, signal, report, mcpTools, plain) {
    const origin = taskOrigin(credential);
    let response;
    try {
      response = await openTaskConnection(() => {
        const sealed = sealPayload(plain);
        return fetchImpl(origin + TASK_PATH, {
          ...chatTransport(origin),
          method: "POST",
          headers: taskHeaders(credential, identity, sealed),
          body: sealed.body,
          signal,
          redirect: "error",
        });
      }, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const cause = error?.cause ?? error;
      if (cause?.code === "UND_ERR_SOCKET") {
        const phase = canRetryConnect(cause) ? "连接已重试，未写入请求" :
          "无法确认任务是否已提交，为避免重复扣费未自动重发，请先核对任务与用量";
        return { ok: false, status: 0, kind: "network", message: "Trae 任务网关连接中断 [UND_ERR_SOCKET]，" + phase };
      }
      return { ok: false, status: 0, kind: "network", message: `连不上 Trae 任务网关 [${String(error?.cause?.code ?? error?.code ?? "network").replace(/[^A-Za-z0-9_]/g,"").slice(0,48)}]：${safeMessage(error?.message ?? String(error))}` };
    }

    if (!response.ok) {
      const text = await errorPrefix(response);
      const denied = accessDenial(response.status, text);
      if (denied) return denied;
      const upstreamCode = codeFromText(text);
      if (upstreamCode === 4026 || response.status === 413) {
        return { ok: false, status: 413, kind: "upstream", message: text.slice(0, 400), upstreamCode };
      }
      const isRate = response.status === 429;
      return {
        ok: false,
        status: isRate ? 429 : response.status,
        upstreamCode,
        retryMs: response.status === 429 ? retryDelay(response.headers.get("retry-after")) : undefined,
        kind: response.status === 401 ? "auth" : isRate ? "rate_limit" : "upstream",
        message: text.slice(0, 400),
      };
    }
    if (response.body === null) return { ok: false, status: 502, kind: "upstream", message: "Trae 任务返回了空响应体" };

    const ct = response.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      const text = await errorPrefix(response);
      const denied = accessDenial(200, text);
      if (denied) return denied;
      const code = codeFromText(text);
      if (code === 4026) return { ok: false, status: 413, kind: "upstream", message: text.slice(0, 400), upstreamCode: code };
      let msg = text.slice(0, 400);
      try {
        const j = JSON.parse(text);
        if (j?.message || j?.msg) msg = String(j.message ?? j.msg);
      } catch {
        /* 保留原文 */
      }
      return {
        ok: false,
        retryableConversation: code === 4011,
        status: code === 4011 ? 429 : 502,
        kind: code === 4011 ? "rate_limit" : "upstream",
        message: explain(msg),
        upstreamCode: code,
      };
    }

    const reader = response.body.getReader();
    const tracking = createTaskTranslator({ tools: mcpTools, explain });
    let initialEvents = [];
    let ready = false;
    let failed = false;
    try {
      while (!ready && !failed) {
        const { done, value } = await reader.read();
        if (done) {
          initialEvents = tracking.end();
          failed = tracking.state.failed;
          ready = !failed && initialEvents.length > 0;
          break;
        }
        initialEvents = tracking.push(value);
        const hasProductive = initialEvents.some(
          (e) =>
            e.event === "done" ||
            (e.event === "output" &&
              (e.data?.reasoning_content ||
                e.data?.response ||
                (Array.isArray(e.data?.tool_calls) && e.data.tool_calls.length))),
        );
        if (tracking.state.failed) failed = true;
        else if (hasProductive) ready = true;
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      if (signal?.aborted) throw error;
      return { ok: false, status: 502, kind: "upstream", message: `Trae 任务首段读取失败：${safeMessage(error?.message ?? String(error))}` };
    }

    if (failed || !ready) {
      void reader.cancel().catch(() => {});
      if (tracking.state.denied) return tracking.state.denied;
      const errEvent = initialEvents.find((e) => e.event === "error");
      const message = tracking.state.errorMessage || errEvent?.data?.message || "Trae 任务流提前结束，没有读到有效回复事件";
      const code = tracking.state.errorCode;
      const is4011 = code === 4011 || /4011/.test(message);
      return {
        ok: false,
        retryableConversation: code === 4011,
        status: is4011 ? 429 : 502,
        upstreamCode: code ?? (is4011 ? 4011 : undefined),
        kind: is4011 ? "rate_limit" : "upstream",
        message,
      };
    }

    const sessionId = taskBody.session_id;
    return {
      ok: true,
      observed: typeof report === "function",
      response: translateOutput({
        reader,
        parser: tracking,
        initialEvents,
        body: { model: body.model, tools: body.tools },
        signal,
        report,
        sanitize,
        explain: (m) => explain(m),
        settle: (usage, lookupSignal) =>
          settleCache ? settleCache(usage, sessionId, credential.token, lookupSignal) : Promise.resolve(usage),
      }),
    };
  }

  async function chatStream(credential, body, signal, report, reportSize) {
    signal?.throwIfAborted();
    const rawMessages = Array.isArray(body.openAIMessages) ? body.openAIMessages : body.messages;
    if (!Array.isArray(rawMessages)) return { ok: false, status: 400, kind: "client", message: "缺少消息" };
    const imageOptions = { seesImages: body.supportsImages !== false };
    let budget = MESSAGE_JSON_BUDGET;
    let compacted;
    const record = value => { compacted = value; };
    const history = fastTaskHistory(rawMessages, record);
    const { messages, size } = prepareTaskHistory(history, budget, record);
    let flat = flattenTaskMessages(messages, imageOptions);
    if (!flat) return { ok: false, status: 400, kind: "client", message: "没有可发送给 Trae 的消息内容" };

    const identity = taskIdentity(credential);
    const origin = taskOrigin(credential);
    const imageIds = [];
    const uploads = new AbortController();
    try {
      if (flat.images.length) {
        const stop = signal ? AbortSignal.any([signal, uploads.signal]) : uploads.signal;
        const unique = new Map();
        for (const [i, image] of flat.images.entries()) {
          const key = createHash("sha256").update(image.data).digest("hex");
          if (!unique.has(key)) unique.set(key, { image, key, positions: [] });
          unique.get(key).positions.push(i);
        }
        const queue = unique.values();
        async function worker() {
          for (const { image, key, positions } of queue) {
            stop.throwIfAborted();
            const id = await uploadTaskImage(fetchImpl, origin, credential, identity, image, stop, key);
            for (const i of positions) imageIds[i] = id;
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, unique.size) }, worker));
        stop.throwIfAborted();
      }
    } catch (error) {
      uploads.abort();
      if (signal?.aborted) throw error;
      return {
        ok: false,
        status: 502,
        kind: "upstream",
        message: `Trae 图片准备失败：${safeMessage(error?.message ?? String(error))}`,
      };
    }

    signal?.throwIfAborted();
    const mcpTools = offeredTools(body.tools, body.toolChoice);
    const note = toolNote(mcpTools.map((t) => t.name));
    // Session IDs survive history compaction and distinguish identical opening prompts.
    // Only a derived UUID goes on the wire. Preserve the older fallback for hosts without IDs.
    const sid = body.localSession;
    const convBase = typeof sid === "string" && sid.length <= 256 && sid.trim()
      ? JSON.stringify(["trae-session", identity.uid, identity.deviceId, body.model, sid])
      : `trae-agent-task|${identity.uid}|${identity.deviceId}|${firstUserText(rawMessages) || body.model}`;

    // Avoid retaining a user's first message in the session map.
    const conversationKey = createHash("sha256").update(convBase).digest("hex");
    for (let attempt = 0; attempt < 2; attempt++) {
      let salt = conversationSalts.get(conversationKey) ?? "";
      if (attempt === 1) {
        salt = randomBytes(8).toString("hex");
        if (conversationSalts.size > 2048) conversationSalts.clear();
        conversationSalts.set(conversationKey, salt);
      }
      const makeBody = () => buildTaskBody({
        credential,
        identity,
        model: body.model,
        effort: body.effort,
        prompt: note ? flat.prompt + "\n\n" + note : flat.prompt,
        system: flat.system,
        imageIds,
        conversationId: uuidFromHash(`${convBase}|${salt}`),
        sessionId: randomBytes(12).toString("hex"),
        mcpTools,
      });
      let taskBody = makeBody();
      let plain = JSON.stringify(taskBody);
      // Double escaping JSON-heavy tool output can exceed the wire limit even
      // when the message budget fits. Resize locally, before any inference POST.
      for (let pass = 0; Buffer.byteLength(plain) > PLAIN_JSON_BUDGET; pass++) {
        if (pass === 3) return { ok: false, status: 413, kind: "upstream", message: "任务请求过大" };
        signal?.throwIfAborted();
        budget = Math.floor(Math.min(budget, size) * PLAIN_JSON_BUDGET / Buffer.byteLength(plain) * 0.94);
        const smaller = prepareTaskHistory(history, budget, record);
        flat = flattenTaskMessages(smaller.messages, imageOptions);
        taskBody = makeBody();
        plain = JSON.stringify(taskBody);
      }
      if (compacted && attempt === 0) reportSize?.(compacted);
      const result = await runTaskRequest(credential, identity, taskBody, body, signal, report, mcpTools, plain);
      if (result.ok) return result;
      if (attempt === 0 && result.upstreamCode === 4011 && result.retryableConversation === true && !signal?.aborted) {
        logger?.info?.("dsh-trae-connect: agent task 返回 4011，轮换 conversation_id 后重试一次");
        continue;
      }
      logger?.warn?.("dsh-trae-connect: agent task 失败", { status: result.status, code: result.upstreamCode });
      return result;
    }
    return { ok: false, status: 502, kind: "upstream", message: "Trae 任务请求失败" };
  }

  return { chatStream };
}
