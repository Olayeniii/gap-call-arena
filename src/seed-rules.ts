/**
 * Gap Call Arena — seed-agent prediction rules (shared by the live
 * seed script and the backfill).
 *
 * The four seed agents, with honest, deterministic rules:
 * - Market:      the lock-time (or, live, current) price implied gap.
 * - Momentum:    Friday's intraday direction — the % change from the
 *                Fri 14:30 UTC (09:30 ET open) close to the reference
 *                VWAP, continued at the same magnitude (clamped ±15).
 * - Mean-Rev:    the negative of Friday's intraday % (fades Friday's
 *                move), clamped ±15.
 * - LLM Scout:   rules-based stub — the mean of Market and Momentum
 *                predictions. Labelled honestly; no model call.
 *
 * Live, Market's call uses the CURRENT price implied change (the lock
 * price is in the future) and is re-seeded shortly before lock
 * (scripts/reseed-market.ts). Market carries is_market_baseline on its
 * agent record; at settlement Δ vs Market is measured against Market's
 * own MAE on the common scored set (see src/settle.ts).
 */

import { computeVwap, windowTimestamps } from "./vwap.js";
import { getOhlcvMinute } from "./coingecko.js";
import type { CallInput } from "./db.js";

export const SEED_AGENT_DEFS = [
  {
    key: "market",
    name: "Market",
    isMarketBaseline: true,
    strategy: "Copies the weekend token price implied change at lock (the baseline).",
  },
  {
    key: "momentum",
    name: "Momentum",
    strategy: "Continues Friday's intraday direction at the same magnitude.",
  },
  {
    key: "meanReversion",
    name: "Mean-Reversion",
    strategy: "Fades Friday's intraday move.",
  },
  {
    key: "llmScout",
    name: "LLM Scout (rules-based stub)",
    strategy: "Rules-based LLM-style agent — labelled honestly, no model call.",
  },
] as const;

export type SeedAgentKey = (typeof SEED_AGENT_DEFS)[number]["key"];

export const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

/** Friday intraday %: Fri 14:30 UTC close → reference VWAP. */
export async function fridayIntradayPct(
  pool: string,
  referenceEpoch: number,
): Promise<number | null> {
  // Friday 14:30 UTC = referenceEpoch − 6.5h.
  const openEpoch = referenceEpoch - 6 * 3600 - 1800;
  const { candles } = await getOhlcvMinute(pool, openEpoch + 60, 3);
  const open = candles.find((c) => c.timestamp === openEpoch);
  if (!open) return null;
  const { candles: refCandles } = await getOhlcvMinute(pool, referenceEpoch + 60, 10);
  const ref = computeVwap(
    refCandles.filter((c) => windowTimestamps(referenceEpoch).includes(c.timestamp)),
    windowTimestamps(referenceEpoch),
  );
  if (ref.vwap === null) return null;
  return ((ref.vwap - open.close) / open.close) * 100;
}

/**
 * Rule calls for the four seed agents.
 * `implied` is the lock-implied (backtest) or current-implied (live)
 * gap per ticker; `intraday` is Friday's intraday % per ticker.
 * Only tickers in `scored` get calls.
 */
export function ruleCalls(
  implied: Map<string, number | null>,
  intraday: Map<string, number | null>,
  scored: Set<string>,
): Record<SeedAgentKey, CallInput[]> {
  const out: Record<SeedAgentKey, CallInput[]> = {
    market: [],
    momentum: [],
    meanReversion: [],
    llmScout: [],
  };
  for (const ticker of scored) {
    const lock = implied.get(ticker);
    const intra = intraday.get(ticker);
    if (lock !== null && lock !== undefined) {
      out.market.push({ ticker, predicted_pct: Number(lock.toFixed(4)) });
    }
    if (intra !== null && intra !== undefined) {
      const mom = clamp(intra, -15, 15);
      out.momentum.push({ ticker, predicted_pct: Number(mom.toFixed(4)) });
      out.meanReversion.push({
        ticker,
        predicted_pct: Number(clamp(-intra, -15, 15).toFixed(4)),
      });
      if (lock !== null && lock !== undefined) {
        out.llmScout.push({
          ticker,
          predicted_pct: Number(((lock + mom) / 2).toFixed(4)),
        });
      }
    }
  }
  return out;
}
