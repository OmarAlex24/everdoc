#!/usr/bin/env node
// Packs every publishable workspace package with `npm pack --dry-run --json` and checks that the
// tarball holds everything the manifest points at (main, types, exports, bin) plus a README and
// LICENSE-compatible metadata. Run after `pnpm build`. Exits 1 with a list of problems.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const problems = [];
const targets = (value, out = []) => {
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) if (key !== "@everdoc/source") targets(item, out);
  return out;
};
for (const dir of readdirSync(join(root, "packages")).sort()) {
  const cwd = join(root, "packages", dir);
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  if (pkg.private) continue;
  const [report] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const files = new Set(report.files.map((file) => file.path));
  const need = [pkg.main, pkg.types, ...targets(pkg.exports), ...targets(pkg.bin), "README.md", "package.json"].filter(Boolean).map((path) => path.replace(/^\.\//, ""));
  for (const path of new Set(need)) if (!files.has(path)) problems.push(`${pkg.name}: ${path} is not in the tarball`);
  for (const [field, ok] of [["license MIT", pkg.license === "MIT"], ["publishConfig.access public", pkg.publishConfig?.access === "public"], ["repository", !!pkg.repository?.url], ["homepage", !!pkg.homepage], ["files", Array.isArray(pkg.files)], ["engines.node >=22", pkg.engines?.node === ">=22"]]) {
    if (!ok) problems.push(`${pkg.name}: missing ${field}`);
  }
  console.log(`${pkg.name.padEnd(26)} ${String(report.entryCount).padStart(4)} files  ${(report.size / 1024).toFixed(1).padStart(8)} kB packed  ${report.filename}`);
}
if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s):\n${problems.map((line) => `  - ${line}`).join("\n")}`);
  process.exit(1);
}
console.log("\nEvery package packs cleanly with its entry points, types, and bins.");
