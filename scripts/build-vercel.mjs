/**
 * Bundle the Vercel API functions into self-contained ESM files.
 * Vercel's per-file TS transpile does not trace imports into src/ or
 * node_modules for this project layout (verified live 2026-12-11:
 * FUNCTION_INVOCATION_FAILED, "Cannot find package '@vercel/blob'"),
 * so each api/*.ts entry is bundled with esbuild into .api-bundle/.
 * Deploy staging = .api-bundle/ as api/, web/ as public/ + web/,
 * package.json, vercel.json. See README Deployment.
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

// Brand raster assets ship as base64 text (scripts/brand-assets.json) so
// the repo stays text-only; decode them into web/ for the static output.
const brand = JSON.parse(readFileSync("scripts/brand-assets.json", "utf8"));
for (const [name, entry] of Object.entries(brand.files)) {
  const bytes = Buffer.from(entry.base64, "base64");
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== entry.sha256) throw new Error(`brand asset hash mismatch: ${name}`);
  writeFileSync(`web/${name}`, bytes);
}
console.log(`brand assets -> web/ (${Object.keys(brand.files).length} files)`);

mkdirSync("api", { recursive: true });
mkdirSync("api/admin", { recursive: true });
const entries = [
  ["mcp", "api/mcp.js"],
  ["round", "api/round.js"],
  ["leaderboard", "api/leaderboard.js"],
  ["health", "api/health.js"],
  ["verify", "api/verify.js"],
  ["admin-settle", "api/admin/settle.js"],
];
for (const [name, outfile] of entries) {
  await build({
    entryPoints: [`src/api-entries/${name}.ts`],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: "info", minify: true,
  });
}
console.log("bundled api functions -> api/*.js");
