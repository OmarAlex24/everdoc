// Bundles src/worker/worker.ts into dist/worker.js: a dependency-free ES module for
// Cloudflare Pages `_worker.js` (no Node built-ins, no nodejs_compat flag required).
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const shim = fileURLToPath(new URL("../src/worker/node-shim.ts", import.meta.url));
const crypto = fileURLToPath(new URL("../src/worker/crypto-shim.ts", import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: ["src/worker/worker.ts"],
  outfile: "dist/worker.js",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  conditions: ["@groundtruth/source", "workerd", "worker", "browser", "import"],
  mainFields: ["module", "main"],
  alias: { "node:fs": shim, "node:path": shim, "node:process": shim, fs: shim, path: shim, "node:crypto": crypto },
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});
