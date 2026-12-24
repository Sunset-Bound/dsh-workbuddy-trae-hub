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
const day = 86400000;
const rejected = new Set();
const key = (c) => createHash("sha256").update(c.accessToken).digest("hex");
export function unauthorized(c) {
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
      mode: 0o600,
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
    if (Date.now() - (await stat(lock)).mtimeMs > 180000)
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
      const login =
        /invalid_grant|revoked|12153|offline user session not found/i.test(
          String(e),
        );
      const n = (same ? state.failures || 0 : 0) + 1;
      const retry =
        Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(n - 1, 6));
      await atomic(meta, {
        id,
        login,
        failures: n,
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
          ? now + 1000 * result.expiresInSec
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
    const ttl = updated.expiresAtMs - now;
    await atomic(meta, {
      id: key(updated),
      next: now + (ttl > 0 ? Math.max(ttl - 3 * day, ttl * 0.7) : 3600000),
      lastSuccess: now,
    });
    return updated;
  } finally {
    await rmdir(lock).catch(() => {});
  }
}
