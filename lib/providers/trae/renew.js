import {
  readFile,
  writeFile,
  rename,
  unlink,
  mkdir,
  rmdir,
  stat,
} from "node:fs/promises";
import { join, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
const day = 86400000;
const iso = (x) => {
  const n = typeof x === "number" ? x * (x < 1e12 ? 1000 : 1) : Date.parse(x);
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
};
const read = async (p) => JSON.parse(await readFile(p, "utf8"));
async function save(p, d) {
  const tmp = p + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(d, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await rename(tmp, p);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
function expiry(d) {
  let end = Date.parse(d.expiredAt);
  try {
    const jwt =
      JSON.parse(Buffer.from(d.token.split(".")[1], "base64url")).exp * 1000;
    if (jwt > 0) end = Math.min(end || Infinity, jwt);
  } catch {}
  return end;
}
export async function exchange(d) {
  const res = await fetch(
    "https://api.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ClientID: "ono9krqynydwx5",
        RefreshToken: d.refreshToken,
        ClientSecret: "-",
        UserID: "",
      }),
    },
  );
  const text = await res.text();
  if (!res.ok)
    throw Error(
      /invalid_grant|revoked|refresh.?token.{0,25}(expired|invalid)|已撤销|登录已失效/i.test(
        text,
      )
        ? "login"
        : "retry",
    );
  const data = JSON.parse(text),
    r = data.Result ?? data.result ?? data;
  const token = r.Token ?? r.token,
    refreshToken = r.RefreshToken ?? r.refreshToken;
  if (!token || !refreshToken)
    throw Error(
      /invalid_grant|revoked|refresh.?token.{0,25}(expired|invalid)/i.test(text)
        ? "login"
        : "retry",
    );
  return {
    token,
    refreshToken,
    expiredAt:
      iso(r.TokenExpireAt ?? r.tokenExpireAt) ||
      new Date(Date.now() + 14 * day).toISOString(),
    refreshExpiredAt:
      iso(r.RefreshTokenExpireAt ?? r.refreshTokenExpireAt) ||
      d.refreshExpiredAt,
    exportedAt: new Date().toISOString(),
  };
}
export async function maintain(
  root,
  slot,
  { dry = false, force = false, log = console.log } = {},
) {
  if (!/^trae[0-9]*$/.test(slot)) throw Error("slot");
  const file = join(root, "connect-auth", slot + ".json");
  const lock = join(root, ".trae-renew.lockdir"),
    meta = join(root, "." + slot + "-renew.json");
  try {
    await mkdir(lock);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    if (Date.now() - (await stat(lock)).mtimeMs > 180000)
      await rmdir(lock).catch(() => {});
    return "busy";
  }
  try {
    const d = await read(file);
    if (d.refreshDisabled || d.product !== "cn" || !d.userId || !d.refreshToken)
      return "skip";
    const id = createHash("sha256").update(d.refreshToken).digest("hex");
    const state = await read(meta).catch(() => ({}));
    const same = state.id === id;
    const now = Date.now(),
      end = expiry(d),
      rt = Date.parse(d.refreshExpiredAt);
    const due = Math.min(end - 3 * day, (rt || Infinity) - 3 * day);
    if (!force && now < due) return "valid";
    if (same && state.login) return "login";
    if (same && state.retry > now) return "retry";
    if (!force && same && state.next > now && end > now + 60000) return "valid";
    if (dry) return "due";
    const mirrors = [];
    for (const name of ["trae-cn", "trae"]) {
      const path = join(root, name, "credential.json"),
        m = await read(path).catch(() => null);
      if (
        m &&
        !m.refreshDisabled &&
        m.userId === d.userId &&
        m.refreshToken === d.refreshToken
      )
        mirrors.push(path);
    }
    let pair;
    try {
      if (rt && rt <= now) throw Error("login");
      pair = await exchange(d);
    } catch (e) {
      const login = e.message === "login",
        failures = 1 + (same ? state.failures || 0 : 0);
      await save(meta, {
        id,
        login,
        failures,
        retry: now + Math.min(3600000, 60000 * 2 ** Math.min(failures - 1, 6)),
      });
      log(
        slot + (login ? " 续期授权已失效，请重新登录" : " 续期失败，稍后重试"),
      );
      return login ? "login" : "retry";
    }
    for (const p of [file, ...mirrors]) {
      const current = await read(p);
      if (
        current.userId !== d.userId ||
        current.refreshToken !== d.refreshToken ||
        current.refreshDisabled
      ) {
        if (p === file) return "changed";
        continue;
      }
      await save(p, { ...current, ...pair });
    }
    const nextId = createHash("sha256").update(pair.refreshToken).digest("hex");
    await save(meta, {
      id: nextId,
      lastSuccess: now,
      next:
        now +
        Math.max(
          0,
          Math.min(
            expiry(pair),
            Date.parse(pair.refreshExpiredAt) || Infinity,
          ) - now,
        ) *
          0.5,
    });
    log(slot + " 已自动续期");
    return "renewed";
  } finally {
    await rmdir(lock).catch(() => {});
  }
}
