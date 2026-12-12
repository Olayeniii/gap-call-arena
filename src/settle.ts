/**
 * Gap Call Arena — settlement core (admin CLI only, NEVER an MCP tool).
 *
 * settleRound(round, db):
 *  1. For each ticker, fetch the reference window (Fri 20:56–21:00 UTC)
 *     and settlement window (Mon 14:26–14:30 UTC) 1-minute candles.
 *     CoinGecko pro onchain is primary when COINGECKO_API_KEY is set;
 *     a failed pro window falls back to GeckoTerminal (logged). The
 *     settlement records the actual source per ticker/window and an
 *     overall price_source summary — pro is never claimed from the
 *     mere presence of a key.
 *  2. Compute the 5-minute VWAPs, apply the volume floor, compute the
 *     token gap. Core tickers are always scored; MSFTx/AAPLx only if
 *     they pass the floor in BOTH windows.
 *  3. Fetch the underlying gap per ticker (Yahoo Finance — see
 *     src/underlying.ts for why /rwas/markets cannot supply it) and
 *     flag DIVERGED at |divergence| >= 2.0 pp.
 *  4. Score every non-TEST agent's latest submission on the COMMON
 *     scored set: tickers called by every scored agent, intersected
 *     with the floor-eligible set (core always; MSFTx/AAPLx only on a
 *     floor pass in both windows). MAE, direction accuracy and
 *     Δ vs Market all use that one set (published as scored_tickers).
 *     TEST agents (e.g. Proof Agent) are listed with their Memo but
 *     excluded from scoring, ranking and the common set. The Market
 *     baseline is the agent flagged is_market_baseline on its record;
 *     Δ vs Market is each agent's MAE minus that agent's MAE on the
 *     common set. Only when no baseline agent submitted is a synthetic
 *     baseline row built from the lock-minute VWAP implied gap.
 *  5. Store the settlement in the DB and return it.
 *
 * Backtest rounds use the same code path with scope "backtest" — the
 * rows are labelled BACKTEST and never count toward the live score.
 * Backtest submissions carry no Memo (they are historical
 * reconstructions, not live pre-registrations).
 */

import {
  BACKTEST_ROUNDS,
  DATA_BY,
  LIVE_ROUND,
  TICKERS,
  type RoundDef,
} from "./config.js";
import {
  getOhlcvMinute,
  summarizePriceSources,
  type OhlcvResult,
  type PriceSource,
} from "./coingecko.js";
import {
  getUnderlyingGap,
  UNDERLYING_SOURCE,
} from "./underlying.js";
import {
  assessLiquidity,
  computeVwap,
  gapPct,
  passesVolumeFloor,
  windowTimestamps,
  type Candle,
  type LiquidityAssessment,
} from "./vwap.js";
import {
  commonScoredTickers,
  computeDivergence,
  directionScore,
  perTickerBreakdown,
  scoreAgent,
  weightedMae,
  type TickerLiquidity,
} from "./scoring.js";
import {
  findAgent,
  isBaselineAgent,
  isTestAgent,
  latestSubmissionsForRound,
  modelForAgent,
  normalizeAgentFlags,
  upsertSettlement,
  type Db,
  type Settlement,
  type SettlementAgent,
  type SettlementTicker,
} from "./db.js";
import { submissionMemoNetwork } from "./memo-network.js";

export interface RoundPrices {
  ticker: string;
  ref: ReturnType<typeof computeVwap>;
  settle: ReturnType<typeof computeVwap>;
  floorPass: boolean;
  floorReasons: string[];
  liquidity: LiquidityAssessment;
  scored: boolean;
  tokenGapPct: number | null;
  /** Summary of the sources that actually served both windows. */
  source: string;
  refSource: PriceSource;
  settleSource: PriceSource;
  sources: PriceSource[];
}

export interface WindowFetch {
  candles: Candle[];
  source: PriceSource;
}

/** Fetch one 5-minute window, filtered to the exact window timestamps. */
export async function fetchWindow(
  pool: string,
  endEpoch: number,
  fetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult> = getOhlcvMinute,
): Promise<WindowFetch> {
  const window = windowTimestamps(endEpoch);
  // before = end+60, limit 10: the API returns the end+60 candle too, so
  // filter to the exact window — fetching limit=5 would shift the window.
  const { candles, source } = await fetcher(pool, endEpoch + 60, 10);
  const inWindow = candles.filter((c) => window.includes(c.timestamp));
  return { candles: inWindow, source };
}

/** Reference + settlement VWAPs and floor for every ticker. */
export async function computeRoundPrices(
  round: RoundDef,
  fetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult> = getOhlcvMinute,
): Promise<RoundPrices[]> {
  const out: RoundPrices[] = [];
  for (const t of TICKERS) {
    const refFetch = await fetchWindow(t.pool, round.referenceEpoch, fetcher);
    const settleFetch = await fetchWindow(t.pool, round.settleEpoch, fetcher);
    const ref = computeVwap(refFetch.candles, windowTimestamps(round.referenceEpoch));
    const settle = computeVwap(settleFetch.candles, windowTimestamps(round.settleEpoch));
    const floor = passesVolumeFloor(ref, settle);
    const tokenGapPct =
      ref.vwap !== null && settle.vwap !== null ? gapPct(ref.vwap, settle.vwap) : null;
    const sources = [refFetch.source, settleFetch.source];
    out.push({
      ticker: t.ticker,
      ref,
      settle,
      floorPass: floor.pass,
      floorReasons: floor.reasons,
      liquidity: assessLiquidity(ref, settle),
      // Core tickers (NVDAx/TSLAx/SPYx) are always scored; MSFTx/AAPLx
      // only when they pass the volume floor in BOTH windows. The floor
      // result is still reported for core tickers.
      scored: t.core || floor.pass,
      tokenGapPct,
      source: summarizePriceSources(sources),
      refSource: refFetch.source,
      settleSource: settleFetch.source,
      sources,
    });
  }
  return out;
}

/** Reference-window VWAPs only (get_round — half the fetches, no settle window). */
export async function computeReferencePrices(
  round: RoundDef,
  fetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult> = getOhlcvMinute,
): Promise<Array<{ ticker: string; vwap: number | null }>> {
  const out: Array<{ ticker: string; vwap: number | null }> = [];
  for (const t of TICKERS) {
    out.push(await computeReferencePriceForTicker(round, t.ticker, fetcher));
  }
  return out;
}

/**
 * One ticker's reference VWAP. Reference windows are immutable once the
 * Friday close has passed, so get_round caches per ticker and fetches
 * only the tickers still missing — one thin ticker can no longer force
 * a full five-pool refetch (with throttle + retries) on every call.
 */
export async function computeReferencePriceForTicker(
  round: RoundDef,
  ticker: string,
  fetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult> = getOhlcvMinute,
): Promise<{ ticker: string; vwap: number | null }> {
  const t = TICKERS.find((x) => x.ticker === ticker);
  if (!t) throw new Error(`unknown ticker ${ticker}`);
  const refFetch = await fetchWindow(t.pool, round.referenceEpoch, fetcher);
  const ref = computeVwap(refFetch.candles, windowTimestamps(round.referenceEpoch));
  return { ticker: t.ticker, vwap: ref.vwap };
}

/** 5-minute VWAP ending at the lock minute, per ticker (Market baseline). */
export async function computeLockVwaps(
  round: RoundDef,
  fetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult> = getOhlcvMinute,
): Promise<Map<string, number | null>> {
  const { vwaps } = await computeLockVwapsWithSources(round, fetcher);
  return vwaps;
}

/** Lock VWAPs plus the actual source of every lock-window fetch. */
export async function computeLockVwapsWithSources(
  round: RoundDef,
  fetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult> = getOhlcvMinute,
): Promise<{ vwaps: Map<string, number | null>; sources: PriceSource[] }> {
  const vwaps = new Map<string, number | null>();
  const sources: PriceSource[] = [];
  for (const t of TICKERS) {
    const { candles, source } = await fetchWindow(t.pool, round.lockEpoch, fetcher);
    sources.push(source);
    const v = computeVwap(candles, windowTimestamps(round.lockEpoch));
    vwaps.set(t.ticker, v.vwap);
  }
  return { vwaps, sources };
}

export interface SettleOptions {
  /** Underlying-gap fetcher (injectable for tests). */
  underlyingFetcher?: typeof getUnderlyingGap;
  /** OHLCV fetcher (injectable for tests). */
  ohlcvFetcher?: (pool: string, before: number, limit: number) => Promise<OhlcvResult>;
  /** Skip the underlying fetch (leaves the column null, honestly). */
  skipUnderlying?: boolean;
}

export function findRoundDef(roundId: string): RoundDef | undefined {
  if (roundId === LIVE_ROUND.roundId) return LIVE_ROUND;
  return BACKTEST_ROUNDS.find((r) => r.roundId === roundId);
}

function iso(epoch: number): string {
  return new Date(epoch * 1000).toISOString();
}

/** Settle a round: compute prices, score agents, store the settlement. */
export async function settleRound(
  db: Db,
  round: RoundDef,
  opts: SettleOptions = {},
): Promise<Settlement> {
  const ohlcvFetcher = opts.ohlcvFetcher ?? getOhlcvMinute;
  const underlyingFetcher = opts.underlyingFetcher ?? getUnderlyingGap;
  const prices = await computeRoundPrices(round, ohlcvFetcher);

  normalizeAgentFlags(db);

  // Floor-eligible set: core tickers always; MSFTx/AAPLx only when they
  // pass the volume floor ($1,000/window, >=4/5 candles) in BOTH
  // windows. A ticker with no computable gap cannot be scored either.
  const floorEligible = new Set<string>();
  const gapByTicker = new Map<string, number>();
  for (const price of prices) {
    if (price.scored && price.tokenGapPct !== null) {
      floorEligible.add(price.ticker);
      gapByTicker.set(price.ticker, price.tokenGapPct);
    }
  }

  // Scored agents = latest submissions from non-TEST agents. TEST
  // agents (Proof Agent) keep their Memo/history but never enter the
  // common set, scoring or ranking.
  const submissions = latestSubmissionsForRound(db, round.roundId);
  const scoredSubs = submissions.filter((sub) => {
    const agent = findAgent(db, sub.agent_id);
    return agent !== undefined && !isTestAgent(agent);
  });
  const testSubs = submissions.filter((sub) => {
    const agent = findAgent(db, sub.agent_id);
    return agent !== undefined && isTestAgent(agent);
  });

  // The one set everyone is judged on.
  const scoredTickers = commonScoredTickers(
    scoredSubs.map((sub) => sub.calls),
    floorEligible,
    TICKERS.map((t) => t.ticker),
  );
  const actualGaps = new Map<string, number>(
    scoredTickers.map((t) => [t, gapByTicker.get(t) as number]),
  );

  // Supplementary weighted set: common ∩ (full or thin). Thin tickers
  // (usable data, below the full floor) count here at reduced weight;
  // the plain set above still governs MAE, ranking and Δ vs Market.
  const liquidityByTicker = new Map<string, TickerLiquidity>(
    prices.map((p) => [
      p.ticker,
      { tier: p.liquidity.tier, confidenceWeight: p.liquidity.confidenceWeight },
    ]),
  );
  const weightedEligible = new Set<string>(
    prices
      .filter((p) => p.liquidity.tier !== "insufficient" && p.tokenGapPct !== null)
      .map((p) => p.ticker),
  );
  const weightedTickers = commonScoredTickers(
    scoredSubs.map((sub) => sub.calls),
    weightedEligible,
    TICKERS.map((t) => t.ticker),
  );
  const allGaps = new Map<string, number>(
    prices
      .filter((p) => p.tokenGapPct !== null)
      .map((p) => [p.ticker, p.tokenGapPct as number]),
  );
  const plainSet = new Set(scoredTickers);
  const tickerOrder = TICKERS.map((t) => t.ticker);

  const settlementTickers: SettlementTicker[] = [];
  for (const price of prices) {
    const t = TICKERS.find((x) => x.ticker === price.ticker) as (typeof TICKERS)[number];
    let underlyingGapPct: number | null = null;
    if (!opts.skipUnderlying) {
      try {
        const u = await underlyingFetcher(
          t.yahooSymbol,
          round.referenceEpoch,
          round.settleEpoch,
        );
        underlyingGapPct = u?.underlyingGapPct ?? null;
      } catch (err) {
        // Underlying is a check, not the settlement source — a failed
        // underlying fetch leaves the column null, never blocks scoring.
        console.error(`underlying fetch failed for ${price.ticker}:`, err);
        underlyingGapPct = null;
      }
    }
    const div = computeDivergence(price.tokenGapPct, underlyingGapPct);
    settlementTickers.push({
      ticker: price.ticker,
      ref_vwap: price.ref.vwap,
      settle_vwap: price.settle.vwap,
      ref_volume_usd: price.ref.volumeUsd,
      settle_volume_usd: price.settle.volumeUsd,
      ref_candles: price.ref.candlesPresent,
      settle_candles: price.settle.candlesPresent,
      floor_pass: price.floorPass,
      floor_reasons: price.floorReasons,
      // `scored` = counted in the common scored set (in every MAE);
      // `floor_eligible` preserves the pre-intersection eligibility.
      scored: scoredTickers.includes(price.ticker),
      floor_eligible: floorEligible.has(price.ticker),
      token_gap_pct: price.tokenGapPct,
      price_source: price.source,
      ref_price_source: price.refSource,
      settle_price_source: price.settleSource,
      underlying_gap_pct: underlyingGapPct,
      underlying_source: underlyingGapPct === null ? null : UNDERLYING_SOURCE,
      divergence_pp: div.divergencePp,
      diverged: div.diverged,
      liquidity_tier: price.liquidity.tier,
      confidence_weight: price.liquidity.confidenceWeight,
      thin: price.liquidity.thin,
      liquidity_reasons: price.liquidity.reasons,
    });
  }

  // Market baseline. The flagged baseline agent's own MAE on the common
  // set is the number to beat (its delta is 0 by construction). The
  // synthetic lock-VWAP row exists only when no baseline agent
  // submitted, so there is always exactly one Market row.
  const baselineSub = scoredSubs.find((sub) =>
    isBaselineAgent(findAgent(db, sub.agent_id)),
  );
  const baselineScore = baselineSub
    ? scoreAgent(baselineSub.calls, actualGaps)
    : null;

  // Lock-window VWAPs are fetched ONLY for the synthetic-baseline
  // fallback. When the flagged Market agent submitted (the live
  // round's case), skipping those 5 fetches cuts settlement from 15
  // OHLCV calls to 10 — GeckoTerminal's free rate limit is the
  // binding constraint on settlement day.
  const lockResult = baselineSub
    ? { vwaps: new Map<string, number | null>(), sources: [] as PriceSource[] }
    : await computeLockVwapsWithSources(round, ohlcvFetcher);
  const lockVwaps = lockResult.vwaps;

  const marketCalls: Array<{ ticker: string; predicted_pct: number }> = [];
  if (!baselineSub) {
    for (const price of prices) {
      if (!scoredTickers.includes(price.ticker) || price.ref.vwap === null) continue;
      const lockVwap = lockVwaps.get(price.ticker);
      if (lockVwap === null || lockVwap === undefined) continue;
      marketCalls.push({
        ticker: price.ticker,
        predicted_pct: Number(gapPct(price.ref.vwap, lockVwap).toFixed(4)),
      });
    }
  }
  const syntheticScore = baselineSub ? null : scoreAgent(marketCalls, actualGaps);
  const marketMae = baselineScore ? baselineScore.maePp : (syntheticScore as NonNullable<typeof syntheticScore>).maePp;

  // Weighted baseline (supplementary): Market's weighted MAE over the
  // weighted set, from the same calls that produce its plain MAE.
  const baselineCallsForWeighted = baselineSub ? baselineSub.calls : marketCalls;
  const marketWeightedMae = weightedMae(
    perTickerBreakdown(
      baselineCallsForWeighted.filter((c) => weightedTickers.includes(c.ticker)),
      allGaps,
      plainSet,
      liquidityByTicker,
      tickerOrder,
    ),
  );

  const agents: SettlementAgent[] = [];
  for (const sub of scoredSubs) {
    const agent = findAgent(db, sub.agent_id) as NonNullable<ReturnType<typeof findAgent>>;
    const score = scoreAgent(sub.calls, actualGaps);
    const breakdown = perTickerBreakdown(sub.calls, allGaps, plainSet, liquidityByTicker, tickerOrder);
    const wMae = weightedMae(
      breakdown.filter((r) => weightedTickers.includes(r.ticker)),
    );
    agents.push({
      agent_id: agent.agent_id,
      name: agent.name,
      model: modelForAgent(agent),
      strategy: agent.strategy,
      calls: sub.calls,
      mae_pp: Number.isNaN(score.maePp) ? null : Number(score.maePp.toFixed(4)),
      direction_accuracy_pct: Number.isNaN(score.directionAccuracyPct)
        ? null
        : Number(score.directionAccuracyPct.toFixed(2)),
      delta_vs_market_pp:
        Number.isNaN(score.maePp) || Number.isNaN(marketMae)
          ? null
          : Number((score.maePp - marketMae).toFixed(4)),
      memo_signature: sub.memo_signature,
      memo_explorer_url: sub.explorer_url,
      memo_network: submissionMemoNetwork(sub),
      memo_block_time_utc:
        sub.memo_block_time !== null && sub.memo_block_time !== undefined
          ? new Date(sub.memo_block_time * 1000).toISOString()
          : null,
      verified_before_lock: sub.verified_before_lock,
      is_market_baseline: isBaselineAgent(agent),
      is_test: false,
      label: null,
      excluded_from_scoring: false,
      rank: null,
      per_ticker: breakdown,
      direction_score: directionScore(breakdown),
      weighted_mae_pp: wMae,
      weighted_delta_vs_market_pp:
        wMae === null || marketWeightedMae === null
          ? null
          : Number((wMae - marketWeightedMae).toFixed(4)),
    });
  }

  if (!baselineSub) {
    const synth = syntheticScore as NonNullable<typeof syntheticScore>;
    agents.push({
      agent_id: "market-baseline",
      name: "Market",
      model: "rules-based",
      strategy: "Copies the weekend token price implied change at lock (the baseline).",
      calls: marketCalls,
      mae_pp: Number.isNaN(synth.maePp) ? null : Number(synth.maePp.toFixed(4)),
      direction_accuracy_pct: Number.isNaN(synth.directionAccuracyPct)
        ? null
        : Number(synth.directionAccuracyPct.toFixed(2)),
      delta_vs_market_pp: Number.isNaN(synth.maePp) ? null : 0,
      memo_signature: null,
      memo_explorer_url: null,
      memo_block_time_utc: null,
      verified_before_lock: null,
      is_market_baseline: true,
      is_test: false,
      label: null,
      excluded_from_scoring: false,
      rank: null,
      per_ticker: perTickerBreakdown(marketCalls, allGaps, plainSet, liquidityByTicker, tickerOrder),
      direction_score: directionScore(
        perTickerBreakdown(marketCalls, allGaps, plainSet, liquidityByTicker, tickerOrder),
      ),
      weighted_mae_pp: marketWeightedMae,
      weighted_delta_vs_market_pp: marketWeightedMae === null ? null : 0,
    });
  }

  // Rank by MAE ascending; direction accuracy breaks ties; name last.
  const ranked = agents.filter((a) => a.mae_pp !== null);
  const unscored = agents.filter((a) => a.mae_pp === null);
  ranked.sort((a, b) => {
    const maeDiff = (a.mae_pp as number) - (b.mae_pp as number);
    if (maeDiff !== 0) return maeDiff;
    const dirDiff =
      (b.direction_accuracy_pct ?? 0) - (a.direction_accuracy_pct ?? 0);
    if (dirDiff !== 0) return dirDiff;
    return a.name.localeCompare(b.name);
  });
  ranked.forEach((a, i) => {
    a.rank = i + 1;
  });

  // TEST rows last: visible with Memo, never scored or ranked.
  const testAgents: SettlementAgent[] = testSubs.map((sub) => {
    const agent = findAgent(db, sub.agent_id) as NonNullable<ReturnType<typeof findAgent>>;
    return {
      agent_id: agent.agent_id,
      name: agent.name,
      model: modelForAgent(agent),
      strategy: agent.strategy,
      calls: sub.calls,
      mae_pp: null,
      direction_accuracy_pct: null,
      delta_vs_market_pp: null,
      memo_signature: sub.memo_signature,
      memo_explorer_url: sub.explorer_url,
      memo_network: submissionMemoNetwork(sub),
      memo_block_time_utc:
        sub.memo_block_time !== null && sub.memo_block_time !== undefined
          ? new Date(sub.memo_block_time * 1000).toISOString()
          : null,
      verified_before_lock: sub.verified_before_lock,
      is_market_baseline: false,
      is_test: true,
      label: "TEST" as const,
      excluded_from_scoring: true,
      rank: null,
    };
  });

  const orderedAgents = [...ranked, ...unscored, ...testAgents];

  const settlement: Settlement = {
    round_id: round.roundId,
    scope: round.scope,
    label: round.scope === "backtest" ? "BACKTEST" : "LIVE",
    status: "settled",
    settled_at: new Date().toISOString(),
    reference_time_utc: iso(round.referenceEpoch),
    lock_time_utc: iso(round.lockEpoch),
    settle_time_utc: iso(round.settleEpoch),
    settlement: settlementTickers,
    agents: orderedAgents,
    // Actual sources only: every ref/settle window fetch, plus lock
    // fetches when the synthetic baseline needed them. A configured
    // pro key never upgrades this label by itself — a fallback window
    // makes the summary geckoterminal or mixed.
    price_source: summarizePriceSources([
      ...prices.flatMap((p) => p.sources),
      ...lockResult.sources,
    ]),
    lock_vwap_note: baselineSub
      ? "Market baseline = the flagged Market agent's submitted call (re-seeded near lock from the current-implied gap); delta_vs_market_pp is each agent's MAE minus Market's MAE on scored_tickers."
      : "Market baseline = synthetic row from the 5-minute VWAP ending at the lock minute (Mon 01:00 UTC) implied gap per ticker (no baseline agent submitted).",
    scored_tickers: scoredTickers,
    weighted_tickers: weightedTickers,
    baseline_agent_id: baselineSub ? baselineSub.agent_id : "market-baseline",
  };
  upsertSettlement(db, settlement);
  return settlement;
}

export { DATA_BY };
