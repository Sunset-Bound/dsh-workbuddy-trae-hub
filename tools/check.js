import { readFileSync, readdirSync, existsSync, lstatSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { Script } from "node:vm";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const ui = readFileSync("lib/client.js", "utf8");
new Script(ui); // DSH loads the browser half as a classic script.
assert.ok(ui.includes(JSON.stringify(manifest.name)));
assert.ok(readFileSync("cordis.patch.yml", "utf8").includes("name: " + manifest.name));
for (const path of [
  "LICENSE",
  "NOTICE",
  "README.md",
  "SECURITY.md",
  "CHANGELOG.md",
  ...Object.values(manifest.exports).map((x) => x.default ?? x),
])
  assert.ok(existsSync(path), path);
const checks = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_|github_pat_|sk-proj-|sk-live-)[A-Za-z0-9_-]{20,}/,
  /\beyJ[\w-]{12,}\.[\w-]{10,}\.[\w-]{10,}/,
  /(?:accessToken|refreshToken|apiKey|password|clientSecret)["']?\s*[:=]\s*["'][^"'\n]{20,}["']/i,
  /(?:[A-Z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)[\w.-]+[\\/]/i,
];
let total = 0;
function inspect(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if ([".git", "node_modules"].includes(item.name)) continue;
    const file = join(dir, item.name);
    // Local channel slots may be numbered and contain live account credentials.
    assert.ok(!/^(?:connect-auth|trae-web|\.credentials\.ya?ml|\.trae\d*-connect-state\.json|credential[s]?\.json|\.workbuddy\d+-auth\.json)$/i.test(item.name),
      "Local account data in release: " + file);
    if (dir === "." && [".tgz",".tgz.sha256"].some(ext => item.name === manifest.name+"-"+manifest.version+ext)) continue;
    assert.ok(!lstatSync(file).isSymbolicLink(), "No symlinks in release: " + file);
    if (item.isDirectory()) {
      inspect(file);
      continue;
    }
    assert.ok(
      !/(\.env|\.log$|\.tgz$|\.zip$|\.pem$|\.key$|connect-channels\.json|auth\.json|catalog\.json|\.bak$)/i.test(
        item.name,
      ),
      "Unexpected artifact: " + file,
    );
    const src = readFileSync(file, "utf8");
    for (const pattern of checks) assert.ok(!pattern.test(src), "Review possible sensitive data in " + file);
    if (/\.[cm]?js$/.test(file)) {
      execFileSync(process.execPath, ["--check", file]);
      for (const match of src.matchAll(/(?:from|import)\s*["'](\.[^"']+)["']/g)) {
        assert.ok(existsSync(resolve(dirname(file), match[1])), "Missing module in " + file + ": " + match[1]);
      }
    }
    total++;
  }
}
inspect(".");
console.log("Release checks passed for " + total + " files");
