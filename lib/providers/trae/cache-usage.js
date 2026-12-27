import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

const BILLING_URL = "https://api5-normal.mchost.guru/api/v1/commercial/get_session_usage";
// A slow optional lookup must not delay every tool turn on the same account.
const paused = new Map();
const BILLING_TIMEOUT_MS = 1200;

function firstTokenCount(...values) {
  for (let value of values) {
    if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return undefined;
}

export function mergeTokenUsage(previous, data) {
  const frame = data?.usage ?? data?.token_usage ?? data ?? {};
  const details = frame.prompt_tokens_details ?? frame.input_tokens_details;
  const oldDetails = previous?.prompt_tokens_details;
  const read = firstTokenCount(
    frame.cache_read_token,
    frame.cacheReadToken,
    frame.cache_read_input_tokens,
    details?.cached_tokens,
    frame.prompt_cache_hit_tokens,
    frame.cached_tokens,
    frame.cache_read_tokens,
  );
  const write = firstTokenCount(
    frame.cache_write_token, frame.cacheWriteToken,
    frame.cache_creation_input_tokens,
    details?.cache_write_tokens,
    frame.prompt_cache_write_tokens,
    frame.cache_write_tokens,
  );
  const cacheRead = read > 0 ? read : (oldDetails?.cached_tokens ?? read);
  const cacheWrite = write > 0 ? write : (oldDetails?.cache_write_tokens ?? write);
  const prompt = firstTokenCount(frame.prompt_tokens, frame.input_tokens, previous?.prompt_tokens);
  const completion = firstTokenCount(frame.completion_tokens, frame.output_tokens, previous?.completion_tokens);
  const total = firstTokenCount(
    frame.total_tokens,
    prompt !== undefined && completion !== undefined ? prompt + completion : previous?.total_tokens,
  );
  const reasoning = firstTokenCount(
    frame.reasoning_tokens,
    frame.completion_tokens_details?.reasoning_tokens,
    frame.output_tokens_details?.reasoning_tokens,
    previous?.reasoning_tokens,
  );
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    reasoning_tokens: reasoning,
    prompt_tokens_details: { cached_tokens: cacheRead, cache_write_tokens: cacheWrite },
  };
}

function checkedCacheDetails(details, prompt) {
  const read = details?.cached_tokens;
  const write = details?.cache_write_tokens;
  if ((read === undefined && write === undefined) || prompt === undefined || (read ?? 0) + (write ?? 0) > prompt)
    return undefined;
  return {
    ...(read === undefined ? {} : { cached_tokens: read }),
    ...(write === undefined ? {} : { cache_write_tokens: write }),
  };
}

export function openAIUsage(usage) {
  const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } = usage;
  const details = checkedCacheDetails(usage.prompt_tokens_details, prompt);
  // Trae SSE sends placeholder zeros. A matching bill can confirm a true zero.
  const read = details?.cached_tokens;
  const write = details?.cache_write_tokens;
  const cache = {};
  if (read > 0 || (read === 0 && usage.cacheReadSettled)) cache.cached_tokens = read;
  if (write > 0 || (write === 0 && usage.cacheWriteSettled)) cache.cache_write_tokens = write;
  const reasoning = usage.reasoning_tokens;
  return {
    prompt_tokens: prompt ?? 0,
    completion_tokens: completion ?? 0,
    total_tokens: total ?? (prompt ?? 0) + (completion ?? 0),
    ...(Object.keys(cache).length === 0 ? {} : { prompt_tokens_details: cache }),
    ...(reasoning === undefined || completion === undefined || reasoning > completion
      ? {}
      : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

function matchingBillDetails(payload, sessionId, usage) {
  let record = payload?.data ?? payload;
  // Read the aggregate once. The detail rows can duplicate the same charge.
  for (let depth = 0; record && depth < 5; depth++) {
    const returnedId = record.session_id ?? record.sessionId;
    if (returnedId !== undefined && returnedId !== sessionId) return undefined;
    const group = record.user_usage_group_by_session ?? record.userUsageGroupBySession;
    if (group !== undefined) {
      record = group;
      continue;
    }
    const extra = record.extra_info ?? record.extraInfo;
    const counters = typeof extra === "string" ? JSON.parse(extra) : extra;
    const prompt = firstTokenCount(
      counters?.input_token,
      counters?.input_tokens,
      counters?.prompt_tokens,
      counters?.inputToken,
      record.input_token,
      record.input_tokens,
      record.prompt_tokens,
      record.inputToken,
    );
    const completion = firstTokenCount(
      counters?.output_token,
      counters?.output_tokens,
      counters?.completion_tokens,
      counters?.outputToken,
      record.output_token,
      record.output_tokens,
      record.completion_tokens,
      record.outputToken,
    );
    if (prompt !== undefined || completion !== undefined) {
      if (prompt !== usage.prompt_tokens || completion !== usage.completion_tokens) return undefined;
      return checkedCacheDetails(
        {
          cached_tokens: firstTokenCount(
            counters?.prompt_tokens_details?.cached_tokens,
            counters?.input_tokens_details?.cached_tokens,
            counters?.cache_read_input_tokens,
            counters?.cached_tokens,
            counters?.prompt_cache_hit_tokens,
            counters?.cache_read_token,
            counters?.cache_read_tokens,
            counters?.cacheReadToken,
            record.prompt_tokens_details?.cached_tokens,
            record.input_tokens_details?.cached_tokens,
            record.cached_tokens,
            record.prompt_cache_hit_tokens,
            record.cache_read_input_tokens,
            record.cache_read_token,
            record.cache_read_tokens,
            record.cacheReadToken,
          ),
          cache_write_tokens: firstTokenCount(
            record.cache_creation_input_tokens,
            counters?.cache_creation_input_tokens,
            counters?.cache_write_token,
            counters?.cache_write_tokens,
            counters?.cacheWriteToken,
            record.cache_write_token,
            record.cache_write_tokens,
            record.cacheWriteToken,
          ),
        },
        prompt,
      );
    }
    record = record.usage ?? record.result ?? record.data;
  }
  return undefined;
}

export async function settleCacheUsage(usage, sessionId, token, signal, localOptIn = false) {
  if (
    (process.env.DSH_CHANNEL_HUB_BILLING ?? (localOptIn ? "1" : "0")) !== "1" ||
    !sessionId ||
    !token ||
    !usage?.prompt_tokens ||
    usage.completion_tokens === undefined
  )
    return usage;
  const live = checkedCacheDetails(usage.prompt_tokens_details, usage.prompt_tokens);
  if (live?.cached_tokens) return usage;

  const key = createHash("sha256").update(token).digest("hex");
  if (paused.get(key) > Date.now()) return usage;
  paused.delete(key);
  const deadline = AbortSignal.timeout(BILLING_TIMEOUT_MS);
  const lookup = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  try {
    for (const delay of [0, 250]) {
      if (delay) await wait(delay, undefined, { signal: lookup });
      lookup.throwIfAborted();
      const response = await fetch(BILLING_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Cloud-IDE-JWT ${token}` },
        body: JSON.stringify({ session_id: sessionId }),
        signal: lookup,
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        break;
      }
      const payload = await response.json();
      if (payload?.code != null && payload.code !== 0 && payload.code !== "0") break;
      const details = matchingBillDetails(payload, sessionId, usage);
      if (details?.cached_tokens !== undefined && checkedCacheDetails({ ...live, ...details }, usage.prompt_tokens))
        return {
          ...usage,
          prompt_tokens_details: { ...live, ...details },
          cacheReadSettled: details.cached_tokens !== undefined,
          cacheWriteSettled: details.cache_write_tokens !== undefined,
        };
    }
  } catch {
    if (deadline.aborted && !signal?.aborted) {
      if (paused.size >= 256) paused.delete(paused.keys().next().value);
      paused.set(key, Date.now() + 15000);
    }
    // Billing is best effort. A timeout, cancellation, or invalid bill cannot fail the chat.
  }
  return usage;
}
