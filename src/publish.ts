/**
 * Gap Call Arena — leaderboard publisher.
 *
 * Builds web/data/leaderboard.json from the DB, in the exact shape
 * web/app.js reads (see the sample fixture it replaces):
 *   { generated_at, data_by, sample: false, rounds: [...] }
 * Each round carries its settlement rows (token gap beside underlying
 * gap, divergence, DIVERGED flag, floor detail) and its ranked agents
 * (calls, MAE, direction, Δ vs Market, Memo link, verified-before-lock).
 *
 * Live rounds that are not settled yet are published with their
 * submissions (mae_pp null) so the page can show "no submissions yet"
 * / the submission list honestly. Backtest rounds are labelled
 * BACKTEST and never count toward the live score.
 *
 * Pre-lock privacy: before a round's lock time the published live
 * round carries only agent name, model, strategy label, Memo
 * signature and block time — no calls/predicted_pct anywhere in the
 * static file. After lock, calls are published as before.
 *
 * This writes a GENERATED data file into web/data/ — it does not edit
 * Builder C's page code.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKTEST_ROUNDS,
  DATA_BY,
  LIVE_ROUND,
  TICKERS,
  type RoundDef,
} from "./config.js";
import {
  findAgent,
  findSettlement,
  isBaselineAgent,
  isTestAgent,
  latestSubmissionsForRound,
  modelForAgent,
  normalizeAgentFlags,
  type Db,
  type SettlementAgent,
} from "./db.js";
import { enrichSettlement } from "./server.js";
import { directionScore, trackRecordForAgent } from "./scoring.js";
import { submissionMemoNetwork } from "./memo-network.js";

export function webDataPath(): string {
  if (process.env.GAP_ARENA_LEADERBOARD_PATH) {
    return resolve(process.env.GAP_ARENA_LEADERBOARD_PATH);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const root = here.endsWith("/dist/src") ? resolve(here, "..", "..") : resolve(here, "..");
  return resolve(root, "web", "data", "leaderboard.json");
}

function iso(epoch: number): string {
  return new Date(epoch * 1000).toISOString();
}

function etLabel(epoch: number): string {
  return new Date(epoch * 1000).toLocaleString("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }) + " ET";
}

interface LeaderboardRound {
  round_id: string;
  scope: "live" | "backtest";
  label?: string;
  status: string;
  reference_time_utc: string;
  reference_time_et: string;
  lock_time_utc: string;
  lock_time_et: string;
  settle_time_utc: string;
  settle_time_et: string;
  tickers: string[];
  settlement?: unknown;
  scored_tickers?: string[] | null;
  weighted_tickers?: string[] | null;
  common_called_tickers?: string[] | null;
  baseline_agent_id?: string | null;
  calls_hidden_until_lock?: string | null;
  agents: unknown[];
}

function roundToJson(db: Db, round: RoundDef, nowEpoch: number): LeaderboardRound {
  normalizeAgentFlags(db);
  const settlement = findSettlement(db, round.roundId);
  const base: LeaderboardRound = {
    round_id: round.roundId,
    scope: round.scope,
    status: settlement && nowEpoch >= round.lockEpoch ? "settled" : roundStatus(round, nowEpoch),
    reference_time_utc: iso(round.referenceEpoch),
    reference_time_et: etLabel(round.referenceEpoch),
    lock_time_utc: iso(round.lockEpoch),
    lock_time_et: etLabel(round.lockEpoch),
    settle_time_utc: iso(round.settleEpoch),
    settle_time_et: etLabel(round.settleEpoch),
    tickers: TICKERS.map((t) => t.ticker),
    calls_hidden_until_lock:
      nowEpoch < round.lockEpoch ? iso(round.lockEpoch) : null,
    agents: [],
  };
  if (round.scope === "backtest") base.label = "BACKTEST";
  if (settlement && nowEpoch >= round.lockEpoch) {
    base.settlement = settlement.settlement;
    base.scored_tickers =
      settlement.scored_tickers ??
      settlement.settlement.filter((r) => r.scored).map((r) => r.ticker);
    base.baseline_agent_id =
      settlement.baseline_agent_id ??
      settlement.agents.find((a) => a.is_market_baseline)?.agent_id ??
      null;
    // Enrich rows stored before the flag fields existed, plus the
    // scoring-depth fields (per-ticker, weighted, track record) —
    // settled rounds only, so pre-lock privacy is untouched.
    const enriched = enrichSettlement(settlement);
    base.settlement = enriched.settlementRows;
    base.weighted_tickers = enriched.weightedTickers;
    const recordRounds = db.settlements
      .filter((s) => {
        const r = [LIVE_ROUND, ...BACKTEST_ROUNDS].find((x) => x.roundId === s.round_id);
        return !r || nowEpoch >= r.lockEpoch;
      })
      .map((s) => {
        const e = enrichSettlement(s);
        return {
          scope: s.scope,
          agents: s.agents.map((a) => ({
            agent_id: a.agent_id,
            is_test: a.is_test,
            excluded_from_scoring: a.excluded_from_scoring,
            per_ticker: e.perAgent.get(a.agent_id)?.per_ticker ?? [],
          })),
        };
      });
    base.agents = settlement.agents.map((row, i) => {
      const agent = findAgent(db, row.agent_id);
      const isTest = row.is_test ?? isTestAgent(agent);
      const detail = enriched.perAgent.get(row.agent_id);
      const wMae = isTest ? null : (detail?.weighted_mae_pp ?? null);
      return {
        ...row,
        memo_network: submissionMemoNetwork(row),
        model: row.model ?? modelForAgent(agent, row.name),
        is_market_baseline:
          row.agent_id === "market-baseline"
            ? true
            : isBaselineAgent(agent) || row.is_market_baseline === true,
        is_test: isTest,
        label: isTest ? ("TEST" as const) : null,
        excluded_from_scoring: row.excluded_from_scoring ?? isTest,
        rank: row.rank ?? (row.mae_pp !== null && !isTest ? i + 1 : null),
        per_ticker: isTest ? [] : (detail?.per_ticker ?? []),
        direction_score: isTest
          ? { correct: 0, total: 0, pct: null }
          : (row.direction_score ?? directionScore(detail?.per_ticker ?? [])),
        weighted_mae_pp: wMae,
        weighted_delta_vs_market_pp:
          wMae === null || enriched.marketWeightedMae === null
            ? null
            : Number((wMae - enriched.marketWeightedMae).toFixed(4)),
        track_record: isTest ? null : trackRecordForAgent(row.agent_id, recordRounds),
      };
    });
    return base;
  }
  // Not settled yet: publish the live submissions honestly (no scores).
  const submissions = latestSubmissionsForRound(db, round.roundId);
  const pendingAgents: SettlementAgent[] = [];
  for (const sub of submissions) {
    const agent = findAgent(db, sub.agent_id);
    if (!agent) continue;
    pendingAgents.push({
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
      is_market_baseline: isBaselineAgent(agent),
      is_test: isTestAgent(agent),
      label: isTestAgent(agent) ? ("TEST" as const) : null,
      excluded_from_scoring: isTestAgent(agent),
      rank: null,
    });
  }
  pendingAgents.sort((a, b) => Number(a.is_test) - Number(b.is_test));
  const hidden = nowEpoch < round.lockEpoch;
  base.agents = hidden
    ? pendingAgents.map((a) => ({
        agent_id: a.agent_id,
        name: a.name,
        model: a.model,
        strategy: a.strategy,
        memo_signature: a.memo_signature,
        memo_explorer_url: a.memo_explorer_url,
        memo_network: a.memo_network ?? submissionMemoNetwork(a),
        memo_block_time_utc: a.memo_block_time_utc,
        verified_before_lock: a.verified_before_lock,
        is_market_baseline: a.is_market_baseline,
        is_test: a.is_test,
        label: a.label,
        excluded_from_scoring: a.excluded_from_scoring,
        rank: null,
      }))
    : pendingAgents;
  base.scored_tickers = null;
  const scoredRows = pendingAgents.filter((a) => !a.is_test);
  base.common_called_tickers = hidden
    ? null
    : scoredRows.length === 0
      ? []
      : TICKERS.map((t) => t.ticker).filter((ticker) =>
          scoredRows.every((a) => a.calls.some((c) => c.ticker === ticker)),
        );
  base.baseline_agent_id =
    pendingAgents.find((a) => a.is_market_baseline)?.agent_id ?? null;
  return base;
}

function roundStatus(round: RoundDef, now: number): string {
  if (now < round.referenceEpoch) return "upcoming";
  if (now < round.lockEpoch) return "open";
  if (now < round.settleEpoch) return "locked";
  return "awaiting-settlement";
}

export function buildLeaderboard(
  db: Db,
  nowEpoch: number = Math.floor(Date.now() / 1000),
): Record<string, unknown> {
  const rounds: LeaderboardRound[] = [
    roundToJson(db, LIVE_ROUND, nowEpoch),
    ...BACKTEST_ROUNDS.map((r) => roundToJson(db, r, nowEpoch)),
  ];
  return {
    generated_at: new Date().toISOString(),
    data_by: DATA_BY,
    sample: false,
    rounds,
  };
}

export function publishLeaderboard(db: Db, path = webDataPath()): string {
  const payload = buildLeaderboard(db);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return path;
}
