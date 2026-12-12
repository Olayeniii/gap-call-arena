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
import { mkdirSync } from "node:fs";

// Brand raster assets are real PNG/ICO files in web/; nothing to generate.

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
