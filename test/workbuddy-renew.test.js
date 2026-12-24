import { tmpdir } from "node:os";
import { join } from "node:path";
import { renew, unauthorized, due } from "../lib/providers/workbuddy/renew.js";
import { writeFile, readFile, mkdtemp } from "node:fs/promises";
import assert from "node:assert/strict";
const path =
  (await mkdtemp(join(tmpdir(), "wb-test-"))) + "/.workbuddy1-auth.json";
let c = {
  uid: "a",
  accessToken: "one",
  refreshToken: "r1",
  expiresAtMs: Date.now() + 25 * 86400000,
  signedInBy: "scan",
};
const save = async (c) => writeFile(path, JSON.stringify({ credential: c }));
await save(c);
let n = 0;
const refresh = async () => {
  n++;
  return { accessToken: "two", refreshToken: "r2", expiresInSec: 2592000 };
};
await renew(path, c, refresh);
assert.equal(n, 0);
unauthorized(c);
await Promise.all(Array.from({ length: 8 }, () => renew(path, c, refresh)));
assert.equal(n, 1);
await renew(path, c, refresh);
assert.equal(n, 1);
c = JSON.parse(await readFile(path)).credential;
assert.equal(c.refreshToken, "r2");
assert.equal(c.signedInBy, "scan");
assert(!due(c));
c.expiresAtMs = Date.now() + 100;
c.accessToken = "third";
await save(c);
const fail = async () => {
  n++;
  throw Error("invalid_grant");
};
await renew(path, c, fail);
await renew(path, c, fail, true);
assert.equal(n, 2);
c.accessToken = "four";
await save(c);
await renew(path, c, async () => {
  n++;
  throw Error("timeout");
});
await renew(path, c, refresh);
assert.equal(n, 3);
c.accessToken = "five";
await save(c);
await renew(path, c, async () => {
  await save({ ...c, accessToken: "manual" });
  return refresh();
});
assert.equal(JSON.parse(await readFile(path)).credential.accessToken, "manual");
console.log("PASS");
