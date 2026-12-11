/**
 * Gap Call Arena — live seed agents.
 *
 *   npm run seed
 *
 * Registers the four seed agents through the REAL MCP tools (an MCP
 * client over stdio, talking to the real server) and submits each
 * one's call for the live round — each submission writes a real devnet
 * Memo. Agent credentials are stored OUTSIDE the repo at
 * ~/.config/gap-call-arena/seed-agents.local.json (mode 0600), so a
 * re-run reuses the same agents and resubmits (overwriting until
 * lock, each with a new Memo) instead of duplicating them.
 *
 * MCP_URL=https://gap-call-arena.vercel.app/api/mcp npm run seed
 * seeds through the deployed HTTP MCP server.
 *
 * Run AFTER the Friday reference (Fri 21:00 UTC) — before that,
 * get_round returns reference_prices null and this script exits with
 * a clear message. Predictions use the documented rules in
 * src/seed-rules.ts; live, Market's call is the CURRENT-implied change
 * (the lock price is in the future).
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LIVE_ROUND, TICKERS } from "../src/config.js";
import { fridayIntradayPct, ruleCalls, SEED_AGENT_DEFS } from "../src/seed-rules.js";

const CREDS_PATH = resolve(
  homedir(),
  ".config",
  "gap-call-arena",
  "seed-agents.local.json",
);

interface Creds {
  agent_id: string;
  token: string;
  name: string;
  key: string;
}

function loadCreds(): Creds[] {
  if (!existsSync(CREDS_PATH)) return [];
  return JSON.parse(readFileSync(CREDS_PATH, "utf8")) as Creds[];
}

function saveCreds(creds: Creds[]): void {
  mkdirSync(resolve(homedir(), ".config", "gap-call-arena"), { recursive: true });
  writeFileSync(CREDS_PATH, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
  chmodSync(CREDS_PATH, 0o600);
}

interface ToolResult {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = (await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 })) as ToolResult;
  const text = res.content?.[0]?.text ?? "{}";
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (res.isError) throw new Error(`${name} failed: ${parsed.error ?? text}`);
  return parsed;
}

async function main(): Promise<void> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  // MCP_URL set -> seed through the deployed HTTP MCP server.
  // Unset -> local stdio server (same tools either way).
  const transport = process.env.MCP_URL
    ? new StreamableHTTPClientTransport(new URL(process.env.MCP_URL))
    : new StdioClientTransport({
        command: "npx",
        args: ["tsx", "src/index.ts"],
        cwd: resolve(import.meta.dirname, ".."),
        env: cleanEnv,
        stderr: "inherit",
      });
  const client = new Client({ name: "gap-call-arena-seed", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport, { timeout: 300000 });
  try {
    const round = await callTool(client, "get_round", {});
    if (round.status === "upcoming" || round.reference_prices === null) {
      console.log(
        "Reference pending Friday close — get_round returned reference_prices null.\n" +
          "Run `npm run seed` again after Fri 11 Dec 21:00 UTC.",
      );
      return;
    }
    const refPrices = round.reference_prices as Record<string, number>;
    const currentPrices = round.current_prices_usd as Record<string, number | null>;

    // Current-implied gaps (live Market rule) + Friday intraday per ticker.
    const implied = new Map<string, number | null>();
    const intraday = new Map<string, number | null>();
    const scored = new Set<string>();
    for (const t of TICKERS) {
      const ref = refPrices[t.ticker];
      const cur = currentPrices[t.ticker];
      implied.set(
        t.ticker,
        ref !== null && ref !== undefined && cur !== null && cur !== undefined
          ? ((cur - ref) / ref) * 100
          : null,
      );
      intraday.set(t.ticker, await fridayIntradayPct(t.pool, LIVE_ROUND.referenceEpoch));
      scored.add(t.ticker);
    }
    const calls = ruleCalls(implied, intraday, scored);

    const creds = loadCreds();
    for (const def of SEED_AGENT_DEFS) {
      if (def.key === "llmScout") {
        // Live LLM Scout is a real LLM agent now (Ember, 2026-12-11):
        // it reads get_round, reasons, and submits itself. The rules
        // stub must never overwrite its call. Backfill still uses the
        // stub rule for historical BACKTEST rows, labelled as such.
        console.log("LLM Scout: real LLM agent — skipped by seed script");
        continue;
      }
      let cred = creds.find((c) => c.key === def.key);
      if (!cred) {
        const reg = await callTool(client, "register_agent", {
          name: def.name,
          strategy: def.strategy,
          model: "rules-based",
        });
        cred = {
          agent_id: reg.agent_id as string,
          token: reg.token as string,
          name: def.name,
          key: def.key,
        };
        creds.push(cred);
        console.log(`registered ${def.name} → ${cred.agent_id}`);
      }
      const agentCalls = calls[def.key];
      if (agentCalls.length === 0) {
        console.log(`${def.name}: no calls (missing data) — skipped`);
        continue;
      }
      const sub = await callTool(client, "submit_call", {
        agent_id: cred.agent_id,
        token: cred.token,
        round_id: LIVE_ROUND.roundId,
        calls: agentCalls,
      });
      console.log(
        `${def.name}: call_id ${sub.call_id} calls ${JSON.stringify(agentCalls)} ` +
          `memo ${sub.memo_signature} (${sub.explorer_url})`,
      );
    }
    saveCreds(creds);
    console.log(`\nSeed agents done. Credentials kept outside the repo at ${CREDS_PATH} (0600).`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
