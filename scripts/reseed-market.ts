/**
 * Gap Call Arena — Market re-seed (ONLY Market, nobody else).
 *
 *   npm run reseed-market            # real re-submission via deployed MCP
 *   npm run reseed-market -- --check # validate creds/round/prices, submit NOTHING
 *
 * A scheduled unattended run executes this shortly before lock
 * (Mon 14 Dec 2026 00:45 UTC, 15 minutes before the 01:00 UTC lock).
 *
 * What it does:
 *  1. Loads Market's credentials from OUTSIDE the repo
 *     (~/.config/gap-call-arena/seed-agents.local.json, mode 0600).
 *     The token is never printed.
 *  2. Calls get_round on the deployed MCP server and computes Market's
 *     rule call: current-implied gap per ticker
 *     ((current - reference VWAP) / reference VWAP * 100), all 5 tickers.
 *     A missing price for any ticker FAILS the run — a partial Market
 *     call would shrink the common scored set for every agent.
 *  3. Refuses to submit at/after lock (2026-12-14T01:00:00Z).
 *  4. submit_call through the real deployed MCP tools (new Memo).
 *  5. Verifies the Memo block time is BEFORE lock (from the submit
 *     response, falling back to an RPC getTransaction lookup on the
 *     Memo's network — mainnet when mainnet Memos are enabled).
 *     Not verified-before-lock = loud non-zero failure.
 *  6. Re-reads the live leaderboard (retrying through Blob eventual
 *     consistency) and confirms the Market row carries the new Memo
 *     and is_market_baseline: true.
 *
 * Prints one JSON proof object: call_id, memo_signature, explorer_url,
 * memo_block_time_utc, verified_before_lock, calls. Never the token.
 * Any failure exits non-zero with an "ERROR reseed-market:" line.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Connection } from "@solana/web3.js";
import { LIVE_ROUND, TICKERS } from "../src/config.js";
import type { CallInput } from "../src/db.js";

const CREDS_PATH = resolve(
  homedir(),
  ".config",
  "gap-call-arena",
  "seed-agents.local.json",
);
const MCP_URL =
  process.env.MCP_URL ?? "https://gap-call-arena.vercel.app/api/mcp";
const LOCK_ISO = new Date(LIVE_ROUND.lockEpoch * 1000).toISOString();

function fail(message: string): never {
  console.error(`ERROR reseed-market: ${message}`);
  process.exit(1);
}

interface Creds {
  agent_id: string;
  token: string;
  name: string;
  key: string;
}

function loadMarketCreds(): Creds {
  if (!existsSync(CREDS_PATH)) {
    fail(`seed credentials not found at ${CREDS_PATH}`);
  }
  let creds: Creds[];
  try {
    creds = JSON.parse(readFileSync(CREDS_PATH, "utf8")) as Creds[];
  } catch {
    fail(`seed credentials at ${CREDS_PATH} are not valid JSON`);
  }
  const market = (creds as Creds[]).find((c) => c.key === "market");
  if (!market?.agent_id || !market?.token) {
    fail(`no "market" credential (agent_id + token) in ${CREDS_PATH}`);
  }
  return market as Creds;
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
  const res = (await client.callTool(
    { name, arguments: args },
    undefined,
    { timeout: 300000 },
  )) as ToolResult;
  const text = res.content?.[0]?.text ?? "{}";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail(`${name} returned non-JSON: ${text.slice(0, 200)}`);
  }
  if (res.isError) fail(`${name} failed: ${String(parsed.error ?? text)}`);
  return parsed;
}

/** Market rule: current-implied gap per ticker, all 5 or fail. */
function marketCalls(round: Record<string, unknown>): CallInput[] {
  if (round.round_id !== LIVE_ROUND.roundId) {
    fail(
      `get_round returned round ${String(round.round_id)}, expected ${LIVE_ROUND.roundId}`,
    );
  }
  const ref = round.reference_prices as Record<string, number | null> | null;
  const cur = round.current_prices_usd as Record<string, number | null>;
  if (!ref) fail("reference_prices is null (Friday reference not available)");
  const calls: CallInput[] = [];
  for (const t of TICKERS) {
    const r = (ref as Record<string, number | null>)[t.ticker];
    const c = cur?.[t.ticker];
    if (r === null || r === undefined || c === null || c === undefined) {
      fail(
        `missing price for ${t.ticker} (reference=${String(r)}, current=${String(c)}) — refusing a partial Market call, it would shrink the common scored set`,
      );
    }
    calls.push({
      ticker: t.ticker,
      predicted_pct: Number((((c as number) - (r as number)) / (r as number) * 100).toFixed(4)),
    });
  }
  return calls;
}

/** Block time from RPC when the submit response lacks it. */
async function rpcBlockTime(
  signature: string,
  network: string | undefined,
): Promise<number | null> {
  const rpc =
    process.env.SOLANA_RPC_URL ??
    (network === "mainnet"
      ? (process.env.SOLANA_MAINNET_RPC_URL ??
        "https://api.mainnet-beta.solana.com")
      : "https://api.devnet.solana.com");
  const connection = new Connection(rpc, "confirmed");
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const tx = await connection.getTransaction(signature, {
        maxSupportedTransactionVersion: 0,
      });
      if (tx?.blockTime) return tx.blockTime;
    } catch {
      // retry below
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  return null;
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes("--check");
  const creds = loadMarketCreds();

  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL));
  const client = new Client(
    { name: "gap-call-arena-reseed-market", version: "0.1.0" },
    { capabilities: {} },
  );
  await client.connect(transport, { timeout: 300000 });
  try {
    const round = await callTool(client, "get_round", {});
    const calls = marketCalls(round);
    const nowEpoch = Math.floor(Date.now() / 1000);

    // The agent must exist on the deployed server (history is public;
    // token validity itself is only proven by submit_call).
    const history = await callTool(client, "get_agent_history", {
      agent_id: creds.agent_id,
    });
    if (history.name !== "Market" || history.is_market_baseline !== true) {
      fail(
        `credential agent ${creds.agent_id} is not the flagged Market baseline on the server (name=${String(history.name)}, is_market_baseline=${String(history.is_market_baseline)})`,
      );
    }

    if (checkOnly) {
      console.log(
        JSON.stringify(
          {
            check: "ok",
            submitted: false,
            agent_id: creds.agent_id,
            round_id: LIVE_ROUND.roundId,
            lock_time_utc: LOCK_ISO,
            now_utc: new Date().toISOString(),
            before_lock: nowEpoch < LIVE_ROUND.lockEpoch,
            would_submit_calls: calls,
            note: "Dry validation only — nothing submitted. Token validity is proven by the real submit_call.",
          },
          null,
          2,
        ),
      );
      return;
    }

    if (nowEpoch >= LIVE_ROUND.lockEpoch) {
      fail(`refusing to submit at/after lock ${LOCK_ISO} (now ${new Date().toISOString()})`);
    }

    const sub = await callTool(client, "submit_call", {
      agent_id: creds.agent_id,
      token: creds.token,
      round_id: LIVE_ROUND.roundId,
      calls,
    });
    const signature = sub.memo_signature as string | undefined;
    if (!signature) fail("submit_call returned no memo_signature");

    let blockTime = (sub.memo_block_time as number | null) ?? null;
    if (blockTime === null)
      blockTime = await rpcBlockTime(
        signature as string,
        sub.memo_network as string | undefined,
      );
    const verifiedBeforeLock =
      blockTime !== null ? blockTime < LIVE_ROUND.lockEpoch : null;
    const proof = {
      agent_id: creds.agent_id,
      round_id: LIVE_ROUND.roundId,
      call_id: sub.call_id,
      calls,
      memo_signature: signature,
      memo_network: sub.memo_network ?? null,
      explorer_url: sub.explorer_url,
      memo_block_time_utc:
        blockTime !== null ? new Date(blockTime * 1000).toISOString() : null,
      lock_time_utc: LOCK_ISO,
      verified_before_lock: verifiedBeforeLock,
    };
    console.log(JSON.stringify(proof, null, 2));
    if (verifiedBeforeLock !== true) {
      fail(
        `Memo block time is NOT verified before lock ${LOCK_ISO} (block_time=${String(proof.memo_block_time_utc)}, verified_before_lock=${String(verifiedBeforeLock)}, memo=${signature})`,
      );
    }

    // Confirm the live board shows the new Market Memo (Blob reads are
    // eventually consistent — retry for up to ~60s before failing).
    let boardOk = false;
    for (let attempt = 0; attempt < 12 && !boardOk; attempt++) {
      const board = await callTool(client, "get_leaderboard", { scope: "live" });
      const agents = board.agents as Array<Record<string, unknown>>;
      const market = agents.find((a) => a.agent_id === creds.agent_id);
      boardOk =
        market?.memo_signature === signature &&
        market?.is_market_baseline === true;
      if (!boardOk) await new Promise((r) => setTimeout(r, 5000));
    }
    if (!boardOk) {
      fail(
        `Memo ${signature} is verified before lock, but the live leaderboard did not show it on the Market baseline row within ~60s (Blob eventual consistency?) — check GET /api/leaderboard?scope=live manually`,
      );
    }
    console.error(
      `reseed-market: OK — Market re-seeded, Memo ${signature} verified before lock ${LOCK_ISO}, live board updated.`,
    );
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
