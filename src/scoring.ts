/**
 * Gap Call Arena — scoring.
 *
 * Per agent per round, across the common scored set (tickers every
 * scored agent called, intersected with the floor-eligible set —
 * see commonScoredTickers). TEST agents never enter the set:
 * - MAE — mean absolute error in percentage points:
 *   mean(|predicted − actual|).
 * - Direction accuracy — share of calls whose sign (up/down vs
 *   reference) matches the actual gap. A 0% predicted gap counts as
 *   "up" (>= 0), matching the web page's history view.
 * - Rank — by MAE ascending; direction accuracy breaks ties; then
 *   agent name for a deterministic order.
 * - Δ vs Market — the agent's MAE minus the Market baseline's MAE.
 *   Negative beats the baseline.
 *
 * Divergence (design change 3): divergence (pp) = token gap % −
 * underlying gap %. A round/ticker is flagged DIVERGED when
 * |divergence| >= 2.0 pp. Settlement is governed by the TOKEN price;
 * the underlying column is a check, not the settlement source.
 */

import { DIVERGENCE_THRESHOLD_PP } from "./config.js";
import type { LiquidityTier } from "./vwap.js";

export interface ScoredCall {
  ticker: string;
  predictedPct: number;
  actualGapPct: number;
  errorPp: number;
  directionCorrect: boolean;
}

export interface AgentScore {
  maePp: number;
  directionAccuracyPct: number;
  scoredTickers: number;
  calls: ScoredCall[];
}

/** Score one agent's calls against actual gaps (scored tickers only). */
export function scoreAgent(
  calls: Array<{ ticker: string; predicted_pct: number }>,
  actualGaps: Map<string, number>,
): AgentScore {
  const scored: ScoredCall[] = [];
  for (const call of calls) {
    const actual = actualGaps.get(call.ticker);
    if (actual === undefined) continue; // unscored ticker — never scored
    scored.push({
      ticker: call.ticker,
      predictedPct: call.predicted_pct,
      actualGapPct: actual,
      errorPp: Math.abs(call.predicted_pct - actual),
      directionCorrect: (call.predicted_pct >= 0) === (actual >= 0),
    });
  }
  if (scored.length === 0) {
    return { maePp: Number.NaN, directionAccuracyPct: Number.NaN, scoredTickers: 0, calls: [] };
  }
  const maePp = scored.reduce((s, c) => s + c.errorPp, 0) / scored.length;
  const directionAccuracyPct =
    (scored.filter((c) => c.directionCorrect).length / scored.length) * 100;
  return { maePp, directionAccuracyPct, scoredTickers: scored.length, calls: scored };
}

/**
 * The common scored set for a round: tickers called by EVERY scored
 * (non-TEST) agent, intersected with the floor-eligible set (core
 * tickers always; MSFTx/AAPLx only when they pass the volume floor in
 * both windows). One agent missing a ticker shrinks the set for
 * everyone; a floor-failed ticker is out even if everyone called it.
 * MAE, direction accuracy and Δ vs Market are all computed on exactly
 * this set, so no agent gains by calling fewer/harder tickers.
 * Returned in `eligibleOrder` order for stable output.
 */
export function commonScoredTickers(
  callSets: Array<Array<{ ticker: string }>>,
  floorEligible: Set<string>,
  eligibleOrder: string[],
): string[] {
  if (callSets.length === 0) return [];
  let common = new Set<string>(callSets[0].map((c) => c.ticker));
  for (const calls of callSets.slice(1)) {
    const tickers = new Set(calls.map((c) => c.ticker));
    common = new Set([...common].filter((t) => tickers.has(t)));
  }
  return eligibleOrder.filter((t) => common.has(t) && floorEligible.has(t));
}

export interface RankedAgent {
  agentId: string;
  name: string;
  maePp: number;
  directionAccuracyPct: number;
}

/** Rank by MAE ascending; direction accuracy breaks ties; name last. */
export function rankAgents<T extends RankedAgent>(agents: T[]): T[] {
  return [...agents].sort((a, b) => {
    if (a.maePp !== b.maePp) return a.maePp - b.maePp;
    if (a.directionAccuracyPct !== b.directionAccuracyPct) {
      return b.directionAccuracyPct - a.directionAccuracyPct;
    }
    return a.name.localeCompare(b.name);
  });
}

/** One ticker's contribution to an agent's score (per-ticker breakdown). */
export interface PerTickerScore {
  ticker: string;
  predicted_pct: number;
  actual_gap_pct: number;
  error_pp: number;
  direction_correct: boolean;
  /** In the plain MAE set (common ∩ floor-eligible). */
  in_plain_set: boolean;
  liquidity_tier: LiquidityTier;
  confidence_weight: number | null;
  /** error_pp × confidence_weight; null when the ticker has no weight. */
  weighted_error_pp: number | null;
}

export interface TickerLiquidity {
  tier: LiquidityTier;
  confidenceWeight: number | null;
}

/**
 * Per-ticker breakdown for one agent: every ticker with a computable
 * actual gap gets error + direction hit; plain-set membership and the
 * liquidity tier/weight ride along so thin tickers are visible, never
 * silently dropped or silently full-weight.
 */
export function perTickerBreakdown(
  calls: Array<{ ticker: string; predicted_pct: number }>,
  actualGaps: Map<string, number>,
  plainSet: Set<string>,
  liquidity: Map<string, TickerLiquidity>,
  tickerOrder: string[],
): PerTickerScore[] {
  const byTicker = new Map(calls.map((c) => [c.ticker, c.predicted_pct]));
  const out: PerTickerScore[] = [];
  for (const ticker of tickerOrder) {
    const predicted = byTicker.get(ticker);
    const actual = actualGaps.get(ticker);
    if (predicted === undefined || actual === undefined) continue;
    const liq = liquidity.get(ticker) ?? { tier: "full" as LiquidityTier, confidenceWeight: 1 };
    const errorPp = Math.abs(predicted - actual);
    out.push({
      ticker,
      predicted_pct: predicted,
      actual_gap_pct: Number(actual.toFixed(4)),
      error_pp: Number(errorPp.toFixed(4)),
      direction_correct: (predicted >= 0) === (actual >= 0),
      in_plain_set: plainSet.has(ticker),
      liquidity_tier: liq.tier,
      confidence_weight: liq.confidenceWeight,
      weighted_error_pp:
        liq.confidenceWeight === null
          ? null
          : Number((errorPp * liq.confidenceWeight).toFixed(4)),
    });
  }
  return out;
}

/**
 * Supplementary confidence-weighted MAE over the weighted set (common
 * ∩ full-or-thin): sum(weight × error) / sum(weight). Thin tickers
 * count, but at 0.5/0.25 weight. The headline MAE/Δ stay on the plain
 * set — this never moves the goalposts.
 */
export function weightedMae(breakdown: PerTickerScore[]): number | null {
  let num = 0;
  let den = 0;
  for (const row of breakdown) {
    if (row.confidence_weight === null || row.weighted_error_pp === null) continue;
    num += row.weighted_error_pp;
    den += row.confidence_weight;
  }
  return den > 0 ? Number((num / den).toFixed(4)) : null;
}

/** Explicit direction score: hits out of total, not only a tie-break. */
export function directionScore(breakdown: PerTickerScore[]): {
  correct: number;
  total: number;
  pct: number | null;
} {
  const plain = breakdown.filter((r) => r.in_plain_set);
  const correct = plain.filter((r) => r.direction_correct).length;
  return {
    correct,
    total: plain.length,
    pct: plain.length > 0 ? Number(((correct / plain.length) * 100).toFixed(2)) : null,
  };
}

export interface TrackRecordScope {
  rounds_played: number;
  scored_calls: number;
  /** Call-weighted cumulative MAE: total error / total scored calls. */
  cumulative_mae_pp: number | null;
  direction_rate_pct: number | null;
  best_ticker: string | null;
  worst_ticker: string | null;
}

export interface TrackRecord {
  live: TrackRecordScope;
  backtest: TrackRecordScope;
  /** Live + backtest combined; the split above is the honest read. */
  combined: TrackRecordScope;
}

interface SettledRoundForRecord {
  scope: "live" | "backtest";
  agents: Array<{
    agent_id: string;
    is_test?: boolean;
    excluded_from_scoring?: boolean;
    per_ticker?: PerTickerScore[];
  }>;
}

function scopeRecord(rows: PerTickerScore[], roundsPlayed: number): TrackRecordScope {
  const plain = rows.filter((r) => r.in_plain_set);
  if (plain.length === 0) {
    return {
      rounds_played: roundsPlayed,
      scored_calls: 0,
      cumulative_mae_pp: null,
      direction_rate_pct: null,
      best_ticker: null,
      worst_ticker: null,
    };
  }
  const totalError = plain.reduce((s, r) => s + r.error_pp, 0);
  const hits = plain.filter((r) => r.direction_correct).length;
  const byTicker = new Map<string, { err: number; n: number }>();
  for (const r of plain) {
    const cur = byTicker.get(r.ticker) ?? { err: 0, n: 0 };
    cur.err += r.error_pp;
    cur.n += 1;
    byTicker.set(r.ticker, cur);
  }
  let best: string | null = null;
  let worst: string | null = null;
  let bestAvg = Number.POSITIVE_INFINITY;
  let worstAvg = Number.NEGATIVE_INFINITY;
  for (const [ticker, v] of byTicker) {
    const avg = v.err / v.n;
    if (avg < bestAvg) {
      bestAvg = avg;
      best = ticker;
    }
    if (avg > worstAvg) {
      worstAvg = avg;
      worst = ticker;
    }
  }
  return {
    rounds_played: roundsPlayed,
    scored_calls: plain.length,
    cumulative_mae_pp: Number((totalError / plain.length).toFixed(4)),
    direction_rate_pct: Number(((hits / plain.length) * 100).toFixed(2)),
    best_ticker: best,
    worst_ticker: worst,
  };
}

/**
 * Rolling track record across settled rounds. Only settled rounds
 * count (callers pass settled rounds only, so pre-lock privacy holds
 * by construction); live and backtest are reported separately and
 * combined — never mixed unlabelled. TEST agents get no record.
 */
export function trackRecordForAgent(
  agentId: string,
  settledRounds: SettledRoundForRecord[],
): TrackRecord {
  const collect = (scope: "live" | "backtest" | "combined") => {
    const rows: PerTickerScore[] = [];
    let rounds = 0;
    for (const round of settledRounds) {
      if (scope !== "combined" && round.scope !== scope) continue;
      const row = round.agents.find((a) => a.agent_id === agentId);
      if (!row || row.is_test || row.excluded_from_scoring) continue;
      const plain = (row.per_ticker ?? []).filter((r) => r.in_plain_set);
      if (plain.length === 0) continue;
      rounds += 1;
      rows.push(...(row.per_ticker ?? []));
    }
    return scopeRecord(rows, rounds);
  };
  return {
    live: collect("live"),
    backtest: collect("backtest"),
    combined: collect("combined"),
  };
}

export interface Divergence {
  divergencePp: number | null;
  diverged: boolean | null;
}

/** Token gap minus underlying gap (pp); DIVERGED at |div| >= 2.0 pp. */
export function computeDivergence(
  tokenGapPct: number | null,
  underlyingGapPct: number | null,
): Divergence {
  if (tokenGapPct === null || underlyingGapPct === null) {
    return { divergencePp: null, diverged: null };
  }
  const divergencePp = tokenGapPct - underlyingGapPct;
  return {
    divergencePp,
    diverged: Math.abs(divergencePp) >= DIVERGENCE_THRESHOLD_PP,
  };
}
