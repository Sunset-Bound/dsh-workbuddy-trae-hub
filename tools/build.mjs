import { build } from "esbuild";
import { statSync } from "node:fs";
await build({
  entryPoints: ["ui/index.js"],
  outfile: "lib/client.js",
  bundle: true,
  format: "iife",
  target: "es2022",
  charset: "utf8",
  minify: true,
  legalComments: "none",
});
if (statSync("lib/client.js").size > 110_000) throw Error("Client budget exceeded");

// Bundle only the dispatcher. Do not load Undici's global fetch installer.
await build({
  entryPoints: ["node_modules/undici/lib/dispatcher/agent.js"],
  outfile: "lib/shared/chat-agent.cjs",
  bundle: true, platform: "node", format: "cjs", target: "node22",
  minify: true, keepNames: true, legalComments: "inline",
});
