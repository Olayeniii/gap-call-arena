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

mkdirSync("api", { recursive: true });
for (const name of ["mcp", "round", "leaderboard", "health"]) {
  await build({
    entryPoints: [`src/api-entries/${name}.ts`],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: `api/${name}.js`,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: "info", minify: true,
  });
}
console.log("bundled api functions -> api/*.js");
