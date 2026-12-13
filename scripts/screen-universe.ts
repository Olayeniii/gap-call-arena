/**
 * Re-screen the xStocks universe and test the next tier against the
 * binding settlement-window floor. Run once per round:
 *
 *   npm run screen
 *
 * What it does:
 * 1. Lists every xStocks token with a Solana mint (CoinGecko
 *    /rwas/issuers/xstocks-ecosystem).
 * 2. Fetches token-level 24h volume/reserve for all of them
 *    (GeckoTerminal tokens/multi) and pool-level figures for every
 *    token with >= $1 of 24h volume (highest-liquidity pool; arena
 *    tickers keep their arena pool).
 * 3. Runs the window-floor test on the most recent completed weekend
 *    (Friday 21:00 UTC reference window, Monday 14:30 UTC settlement
 *    window) for the scored tickers and every unscored token that
 *    cleared $1,000 of token-level 24h volume — the next tier.
 * 4. Writes web/data/screened.json with the funnel counts, per-token
 *    window evidence, and the graduation candidates: unscored tickers
 *    that passed the full floor in both windows. Per the graduation
 *    rule they join the scored set from the next round; the current
 *    round's set never changes mid-round.
 *
 * The floor is the same one settlement uses (src/vwap.ts
 * passesVolumeFloor): >= $1,000 volume and >= 4 of 5 candles in each
 * 5-minute window. 24h volume is only the screening proxy that picks
 * the candidates to test.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchJson, getOhlcvMinute, getXstocksIssuer } from "../src/coingecko.js";
import { TICKERS } from "../src/config.js";
import {
  computeVwap,
  passesVolumeFloor,
  windowTimestamps,
  type VwapResult,
} from "../src/vwap.js";

const GT = "https://api.geckoterminal.com/api/v2";
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "web",
  "data",
  "screened.json",
);

interface ScreenedToken {
  ticker: string;
  symbol: string;
  name: string;
  mint: string;
  pool: string | null;
  volume_24h_usd: number;
  reserve_usd: number | null;
  scored: boolean;
  token_volume_24h_usd: number;
  token_reserve_usd: number;
  pool_fetched: boolean;
  window_floor?: {
    ref: { candles: number; volume_usd: number };
    settle: { candles: number; volume_usd: number };
    pass_both: boolean;
    reasons: string[];
  };
}

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number.parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Most recent completed weekend: Monday 14:30 UTC in the past. */
function lastWeekend(now = new Date()): { refEnd: number; settleEnd: number } {
  const settle = new Date(now);
  settle.setUTCHours(14, 30, 0, 0);
  // Step back to the most recent Monday (UTC) whose 14:30 has passed.
  while (settle.getUTCDay() !== 1 || settle.getTime() > now.getTime()) {
    settle.setUTCDate(settle.getUTCDate() - 1);
  }
  const ref = new Date(settle);
  ref.setUTCDate(ref.getUTCDate() - 3);
  ref.setUTCHours(21, 0, 0, 0);
  return {
    refEnd: Math.floor(ref.getTime() / 1000),
    settleEnd: Math.floor(settle.getTime() / 1000),
  };
}

async function windowResult(pool: string, end: number): Promise<VwapResult> {
  const { candles } = await getOhlcvMinute(pool, end + 60, 10);
  return computeVwap(candles, windowTimestamps(end));
}

async function main(): Promise<void> {
  const arenaByMint = new Map(TICKERS.map((t) => [t.mint, t]));
  const { tokens: issuer } = await getXstocksIssuer();
  const withMint = issuer
    .map((t) => ({ t, mint: t.platforms?.solana }))
    .filter((x): x is { t: (typeof issuer)[number]; mint: string } => !!x.mint);
  console.log(`issuer tokens with Solana mint: ${withMint.length}`);

  const tokens: ScreenedToken[] = withMint.map(({ t, mint }) => ({
    ticker: arenaByMint.get(mint)?.ticker ?? `${t.symbol.toUpperCase()}x`,
    symbol: t.symbol,
    name: t.name,
    mint,
    pool: arenaByMint.get(mint)?.pool ?? null,
    volume_24h_usd: 0,
    reserve_usd: null,
    scored: arenaByMint.has(mint),
    token_volume_24h_usd: 0,
    token_reserve_usd: 0,
    pool_fetched: false,
  }));
  const byMint = new Map(tokens.map((t) => [t.mint, t]));

  // Token-level 24h volume/reserve, batches of 30.
  for (let i = 0; i < tokens.length; i += 30) {
    const batch = tokens.slice(i, i + 30);
    const json = await fetchJson<{
      data: Array<{
        attributes: {
          address: string;
          volume_usd?: { h24?: string };
          total_reserve_in_usd?: string;
        };
      }>;
    }>(
      `${GT}/networks/solana/tokens/multi/${batch.map((t) => t.mint).join(",")}`,
      {},
    );
    for (const row of json.data ?? []) {
      const tok = byMint.get(row.attributes.address);
      if (!tok) continue;
      tok.token_volume_24h_usd = num(row.attributes.volume_usd?.h24);
      tok.token_reserve_usd = num(row.attributes.total_reserve_in_usd);
      tok.volume_24h_usd = tok.token_volume_24h_usd;
      tok.reserve_usd = tok.token_reserve_usd;
    }
    await sleep(2100);
  }

  // Pool-level figures for tokens with >= $1 token-level 24h volume.
  for (const tok of tokens) {
    if (tok.token_volume_24h_usd < 1) continue;
    const json = await fetchJson<{
      data: Array<{
        attributes: {
          address: string;
          volume_usd?: { h24?: string };
          reserve_in_usd?: string;
        };
      }>;
    }>(`${GT}/networks/solana/tokens/${tok.mint}/pools`, {});
    const pools = (json.data ?? []).map((p) => p.attributes);
    tok.pool_fetched = true;
    const arenaPool = tok.scored
      ? pools.find((p) => p.address === tok.pool)
      : undefined;
    const best =
      arenaPool ??
      pools.sort(
        (a, b) => num(b.reserve_in_usd) - num(a.reserve_in_usd),
      )[0];
    if (best) {
      tok.pool = best.address;
      tok.volume_24h_usd = num(best.volume_usd?.h24);
      tok.reserve_usd = num(best.reserve_in_usd);
    }
    await sleep(2100);
  }

  // Window-floor test: scored + next tier (token 24h volume >= $1,000).
  const { refEnd, settleEnd } = lastWeekend();
  const tested = tokens.filter(
    (t) => t.pool && (t.scored || t.token_volume_24h_usd >= 1000),
  );
  console.log(
    `window-floor test on ${tested.length} pools ` +
      `(ref ${new Date(refEnd * 1000).toISOString()}, ` +
      `settle ${new Date(settleEnd * 1000).toISOString()})`,
  );
  for (const tok of tested) {
    const ref = await windowResult(tok.pool!, refEnd);
    const settle = await windowResult(tok.pool!, settleEnd);
    const floor = passesVolumeFloor(ref, settle);
    tok.window_floor = {
      ref: { candles: ref.candlesPresent, volume_usd: round2(ref.volumeUsd) },
      settle: {
        candles: settle.candlesPresent,
        volume_usd: round2(settle.volumeUsd),
      },
      pass_both: floor.pass,
      reasons: floor.reasons,
    };
    console.log(
      `${tok.ticker}: ref ${ref.candlesPresent}/5 $${ref.volumeUsd.toFixed(0)} · ` +
        `settle ${settle.candlesPresent}/5 $${settle.volumeUsd.toFixed(0)} · ` +
        (floor.pass ? "PASS" : `fail (${floor.reasons.join("; ")})`),
    );
  }

  tokens.sort((a, b) => b.volume_24h_usd - a.volume_24h_usd);
  const graduation = tokens
    .filter((t) => !t.scored && t.window_floor?.pass_both)
    .map((t) => t.ticker);
  const out = {
    generated_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    source:
      "CoinGecko /rwas/issuers/xstocks-ecosystem (token list + Solana mints); " +
      "GeckoTerminal token/pool endpoints (24h volume + reserve); window-floor " +
      "test via CoinGecko pro OHLCV when COINGECKO_API_KEY is set, else " +
      "GeckoTerminal. Regenerate with: npm run screen",
    screened_count: tokens.length,
    scored_count: tokens.filter((t) => t.scored).length,
    funnel: {
      zero_volume_24h: tokens.filter((t) => !(t.token_volume_24h_usd > 0))
        .length,
      over_1000_token_volume_24h: tokens.filter(
        (t) => t.token_volume_24h_usd >= 1000,
      ).length,
    },
    window_test: {
      weekend_ref_utc: new Date(refEnd * 1000).toISOString(),
      weekend_settle_utc: new Date(settleEnd * 1000).toISOString(),
      floor: ">= $1,000 volume and >= 4 of 5 candles in each 5-minute window",
    },
    graduation_candidates: graduation,
    graduation_rule:
      "The universe is re-screened every round (npm run screen). An unscored " +
      "ticker that passes the full window floor in both windows on the most " +
      "recent completed weekend joins the scored set from the next round. " +
      "The scored set is a liquidity outcome, not a fixed list; a round's " +
      "set never changes after its Friday reference.",
    tokens,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
  console.log(
    `wrote ${OUT}: ${tokens.length} screened, funnel ` +
      `${out.funnel.zero_volume_24h} zero-volume, ` +
      `${out.funnel.over_1000_token_volume_24h} over $1k, ` +
      `graduation candidates: ${graduation.join(", ") || "none"}`,
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
