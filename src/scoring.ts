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
