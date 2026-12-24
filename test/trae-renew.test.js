import { tmpdir } from "node:os";
import { join } from "node:path";
import { maintain } from "../lib/providers/trae/renew.js";
import { readFile, writeFile, mkdtemp, mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
const root = await mkdtemp(join(tmpdir(), "trae-test-"));
for (const folder of ["connect-auth", "trae-cn"])
  await mkdir(root + "/" + folder);
const a = root + "/connect-auth/trae.json",
  b = root + "/connect-auth/trae2.json",
  m = root + "/trae-cn/credential.json";
const read = async (f) => JSON.parse(await readFile(f, "utf8"));
const save = (f, obj) => writeFile(f, JSON.stringify(obj));
let d = {
  userId: "user1",
  product: "cn",
  token: "old",
  refreshToken: "oldRT",
  expiredAt: new Date(Date.now() + 10000).toISOString(),
};
await save(a, d);
await save(m, d);
await save(b, { ...d, userId: "user2", refreshToken: "other" });
let n = 0;
global.fetch = async () => {
  n++;
  return Response.json({
    Result: {
      Token: "new",
      RefreshToken: "newRT",
      TokenExpireAt: Date.now() + 14 * 86400000,
    },
  });
};
const run = () => maintain(root, "trae");
await Promise.all([run(), run(), run()]);
assert.equal(n, 1);
assert.equal((await read(m)).refreshToken, "newRT");
assert.equal((await read(b)).refreshToken, "other");
assert.equal(await run(), "valid");
global.fetch = async () => {
  n++;
  throw Error("network");
};
for (let i = 0; i < 2; i++)
  assert.equal(await maintain(root, "trae2"), "retry");
assert.equal(n, 2);
await save(b, { ...d, userId: "user2", refreshToken: "other2" });
global.fetch = async () => {
  n++;
  return new Response("invalid_grant", { status: 401 });
};
for (let i = 0; i < 2; i++)
  assert.equal(await maintain(root, "trae2"), "login");
assert.equal(n, 3);
await save(b, { ...d, userId: "user2", refreshToken: "other3" });
global.fetch = async () => {
  await save(b, { ...d, userId: "switched" });
  return Response.json({
    Result: { Token: "oldresponse", RefreshToken: "obsolete" },
  });
};
assert.equal(await maintain(root, "trae2"), "changed");
assert.equal((await read(b)).userId, "switched");
console.log("PASS");
