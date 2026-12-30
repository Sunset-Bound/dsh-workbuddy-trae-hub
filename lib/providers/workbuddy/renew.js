import {
  readFile,
  writeFile,
  rename,
  unlink,
  mkdir,
  rmdir,
  stat,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
const day = 864e5;
const rejected = new Set();
const rejectionSource = new Map();
const key = (c) => createHash("sha256").update(c.accessToken).digest("hex");
export function unauthorized(c, source = "billing") {
  rejectionSource.set(key(c),source);
  rejected.add(key(c));
}
export function managed(file) {
  return /^\.workbuddy[0-9]+-auth\.json$/i.test(basename(file));
}
export function due(c) {
  return rejected.has(key(c)) || c.expiresAtMs <= Date.now() + 3 * day;
}
async function atomic(file, obj) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(obj, null, 2) + "\n", {
      mode: 384,
      flag: "wx",
    });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
async function read(file) {
  return JSON.parse(await readFile(file, "utf8"));
}
export async function renew(file, c, refresh, force = false) {
  if (!managed(file) || !c?.accessToken || (!force && !due(c))) return c;
  const id = key(c),
    meta = file + ".renew.json",
    lock = file + ".renewing";
  const state = await read(meta).catch(() => ({}));
  const same = state.id === id;
  if (
    same &&
    (state.login ||
      state.retry > Date.now() ||
      (!force && !rejected.has(id) && state.next > Date.now()))
  )
    return c;
  try {
    await mkdir(lock);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    if (Date.now() - (await stat(lock)).mtimeMs > 18e4)
      await rmdir(lock).catch(() => {});
    return c;
  }
  try {
    const doc = await read(file),
      old = doc.credential;
    if (
      old.uid !== c.uid ||
      old.accessToken !== c.accessToken ||
      old.refreshToken !== c.refreshToken
    )
      return old;
    const latest = await read(meta).catch(() => ({}));
    if (
      latest.id === id &&
      (latest.login ||
        latest.retry > Date.now() ||
        (!force && !rejected.has(id) && latest.next > Date.now()))
    )
      return old;
    let result;
    try {
      if (!old.refreshToken) throw Error("invalid_grant");
      result = await refresh(old);
      if (!result?.accessToken || result.ok === false)
        throw Error(result?.reason || "empty");
    } catch (e) {
      const message = String(e);
      const category = !old.refreshToken ? "missing_refresh_token"
        : /offline user session not found/i.test(message) ? "session_not_found"
        : /revoked/i.test(message) ? "revoked"
        : /invalid_grant/i.test(message) ? "invalid_grant"
        : /\b12153\b/.test(message) ? "12153"
        : /timeout/i.test(message) ? "timeout" : "other";
      const login = ["missing_refresh_token","session_not_found","revoked","invalid_grant"].includes(category);
      const n = (same ? state.failures || 0 : 0) + 1;
      const retry = Date.now() + Math.min(36e5, 6e4 * 2 ** Math.min(n - 1, 6));
      await atomic(meta, {
        id,
        login,
        failures: n,
        category,
        failedAt: Date.now(),
        source: rejectionSource.get(id) ?? (force ? "scheduled_check" : "expiry"),
        httpStatus: Number(message.match(/http\s+(\d{3})/i)?.[1]) || undefined,
        retry,
        notice: login ? "请在 DSH 渠道中心重新授权" : "暂时无法续期，稍后重试",
      });
      console.warn(
        basename(file),
        login ? "请在 DSH 渠道中心重新授权" : "自动续期暂时失败，稍后重试",
      );
      return old;
    }
    const now = Date.now();
    const updated = {
      ...old,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken || old.refreshToken,
      domain: result.domain || old.domain,
      source: "dsh",
      expiresAtMs:
        result.expiresInSec > 0
          ? now + 1e3 * result.expiresInSec
          : old.expiresAtMs,
    };
    const check = (await read(file)).credential;
    if (
      check.accessToken !== old.accessToken ||
      check.refreshToken !== old.refreshToken ||
      check.uid !== old.uid
    )
      return check;
    await atomic(file, { ...doc, credential: updated });
    rejected.delete(id);
    rejectionSource.delete(id);
    const ttl = updated.expiresAtMs - now;
    await atomic(meta, {
      id: key(updated),
      next: now + (ttl > 0 ? Math.max(ttl - 3 * day, ttl * 0.7) : 36e5),
      lastSuccess: now,
    });
    return updated;
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

const pendingCredits = new WeakMap();
const loginReason = "WorkBuddy 授权已失效，请在渠道中心「认证」中重新授权";
export async function queryCredits(store, client, c) {
  const id = key(c);
  const active = pendingCredits.get(store);
  if (active?.id === id) return active.task;
  const task = loadCredits(store, client, c);
  pendingCredits.set(store, {id, task});
  try { return await task; }
  finally { if (pendingCredits.get(store)?.task === task) pendingCredits.delete(store); }
}
async function loadCredits(store, client, c) {
  const managedCN = store.managedSession?.(c);
  const needsLogin = async () => {
    if (!managedCN) return false;
    const state = await read(store.ownPath + ".renew.json").catch(() => null);
    return state?.id === key(c) && state.login === true;
  };
  const fetchOnce = async credential => {
    const credits = await client.fetchCredits(credential);
    const latest = await store.current();
    if (!latest || latest.uid !== c.uid || latest.enterpriseId !== c.enterpriseId)
      throw Error("账号已更换，请刷新");
    return {credits, expiresAt: credential.expiresAtMs};
  };
  try { return await fetchOnce(c); }
  catch (err) {
    if (err?.status !== 401) {
      if (err?.name === "TimeoutError" || err?.message === "fetch failed" ||
          /\(http (502|503|504)\)/.test(err?.message)) {
        await new Promise(done => setTimeout(done, 250));
        return fetchOnce(c);
      }
      throw err;
    }
    const current = await store.current();
    if (!current || current.uid !== c.uid || current.enterpriseId !== c.enterpriseId)
      throw Error("账号已更换，请刷新");
    let next = current;
    if (next.accessToken === c.accessToken && managedCN) {
      unauthorized(c);
      next = await store.renewSession(c);
    }
    if (next?.uid !== c.uid || next.enterpriseId !== c.enterpriseId)
      throw Error("账号已更换，请刷新");
    if (next.accessToken !== c.accessToken) return fetchOnce(next);
    if (await needsLogin()) return {status:"signed-out", reason:loginReason};
    return {creditsError: managedCN ? "暂时无法续期，稍后重试" : "授权被拒绝，请检查登录状态"};
  }
}
