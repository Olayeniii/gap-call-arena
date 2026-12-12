/**
 * Tests: scoring depth + liquidity resilience.
 * - adaptive liquidity tiers (full / thin / insufficient)
 * - per-ticker breakdown, explicit direction score, weighted MAE
 * - rolling track record (live/backtest split, settled rounds only)
 * - settlement with a partial/thin window: plain MAE set unchanged,
 *   thin ticker enters only the weighted set
 * - pre-lock privacy covers the new fields
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKTEST_ROUNDS, LIVE_ROUND, TICKERS } from "../src/config.js";
import { emptyDb, type Agent, type Db, type Submission } from "../src/db.js";
import {
  directionScore,
  perTickerBreakdown,
  trackRecordForAgent,
  weightedMae,
} from "../src/scoring.js";
import { assessLiquidity, computeVwap, windowTimestamps, type Candle } from "../src/vwap.js";
import { settleRound } from "../src/settle.js";
import { ArenaService } from "../src/server.js";

function vwapResult(candlesPresent: number, volumeUsd: number) {
  const window = windowTimestamps(1_700_000_000);
  const candles: Candle[] = window.slice(0, candlesPresent).map((ts) => ({
    timestamp: ts,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volumeUsd: candlesPresent > 0 ? volumeUsd / candlesPresent : 0,
  }));
  return computeVwap(candles, window);
}

describe("assessLiquidity", () => {
  it("full floor pass -> full tier, weight 1", () => {
    const a = assessLiquidity(vwapResult(5, 5000), vwapResult(4, 1000));
    expect(a).toMatchObject({ tier: "full", confidenceWeight: 1, thin: false });
  });

  it("below floor but usable in both windows -> thin, weight by weaker window", () => {
    // AAPLx Dec 4–7 shape: ref 2 candles $966.75, settle liquid.
    const a = assessLiquidity(vwapResult(2, 966.75), vwapResult(5, 5000));
    expect(a.tier).toBe("thin");
    expect(a.thin).toBe(true);
    expect(a.confidenceWeight).toBe(0.5); // weaker window $966.75 >= $250
    expect(a.reasons.length).toBeGreaterThan(0);

    const low = assessLiquidity(vwapResult(3, 100), vwapResult(5, 5000));
    expect(low.tier).toBe("thin");
    expect(low.confidenceWeight).toBe(0.25); // weaker window $100 < $250
  });

  it("fewer than 2 candles or zero volume -> insufficient, no weight", () => {
    expect(assessLiquidity(vwapResult(1, 5000), vwapResult(5, 5000))).toMatchObject({
      tier: "insufficient",
      confidenceWeight: null,
      thin: false,
    });
    expect(assessLiquidity(vwapResult(5, 0), vwapResult(5, 5000)).tier).toBe("insufficient");
    expect(assessLiquidity(vwapResult(0, 0), vwapResult(5, 5000)).tier).toBe("insufficient");
  });
});

describe("per-ticker breakdown + weighted MAE", () => {
  const gaps = new Map([
    ["NVDAx", -6.365],
    ["TSLAx", -10.497],
    ["AAPLx", 1.1],
  ]);
  const liquidity = new Map([
    ["NVDAx", { tier: "full" as const, confidenceWeight: 1 }],
    ["TSLAx", { tier: "full" as const, confidenceWeight: 1 }],
    ["AAPLx", { tier: "thin" as const, confidenceWeight: 0.5 }],
  ]);
  const calls = [
    { ticker: "NVDAx", predicted_pct: -5 },
    { ticker: "TSLAx", predicted_pct: 2 },
    { ticker: "AAPLx", predicted_pct: 3 },
  ];

  it("breakdown carries error, direction hit, plain-set membership, tier", () => {
    const rows = perTickerBreakdown(calls, gaps, new Set(["NVDAx", "TSLAx"]), liquidity, [
      "NVDAx",
      "TSLAx",
      "AAPLx",
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ ticker: "NVDAx", error_pp: 1.365, direction_correct: true, in_plain_set: true });
    expect(rows[1]).toMatchObject({ ticker: "TSLAx", direction_correct: false });
    expect(rows[2]).toMatchObject({
      ticker: "AAPLx",
      in_plain_set: false,
      liquidity_tier: "thin",
      confidence_weight: 0.5,
      weighted_error_pp: 0.95, // |3 − 1.1| × 0.5
    });
  });

  it("weighted MAE = sum(w×err)/sum(w); direction score counts plain set only", () => {
    const rows = perTickerBreakdown(calls, gaps, new Set(["NVDAx", "TSLAx"]), liquidity, [
      "NVDAx",
      "TSLAx",
      "AAPLx",
    ]);
    // (1×1.365 + 1×12.497 + 0.5×1.9) / 2.5
    expect(weightedMae(rows)).toBeCloseTo((1.365 + 12.497 + 0.95) / 2.5, 3);
    expect(directionScore(rows)).toEqual({ correct: 1, total: 2, pct: 50 });
    expect(weightedMae([])).toBeNull();
  });
});

describe("trackRecordForAgent", () => {
  const row = (ticker: string, err: number, hit: boolean) => ({
    ticker,
    predicted_pct: 0,
    actual_gap_pct: 0,
    error_pp: err,
    direction_correct: hit,
    in_plain_set: true,
    liquidity_tier: "full" as const,
    confidence_weight: 1,
    weighted_error_pp: err,
  });
  const rounds = [
    {
      scope: "backtest" as const,
      agents: [
        { agent_id: "a1", per_ticker: [row("NVDAx", 2, true), row("TSLAx", 6, false)] },
        { agent_id: "a2", per_ticker: [row("NVDAx", 4, true)] },
      ],
    },
    {
      scope: "live" as const,
      agents: [{ agent_id: "a1", per_ticker: [row("NVDAx", 1, true), row("SPYx", 3, true)] }],
    },
  ];

  it("splits live/backtest, call-weighted cumulative MAE, best/worst ticker", () => {
    const rec = trackRecordForAgent("a1", rounds);
    expect(rec.backtest).toMatchObject({
      rounds_played: 1,
      scored_calls: 2,
      cumulative_mae_pp: 4,
      direction_rate_pct: 50,
      best_ticker: "NVDAx",
      worst_ticker: "TSLAx",
    });
    expect(rec.live).toMatchObject({ rounds_played: 1, cumulative_mae_pp: 2, direction_rate_pct: 100 });
    expect(rec.combined.rounds_played).toBe(2);
    expect(rec.combined.cumulative_mae_pp).toBe(3); // (2+6+1+3)/4
  });

  it("TEST agents and absent agents get an empty record", () => {
    const withTest = [
      { scope: "live" as const, agents: [{ agent_id: "t1", is_test: true, per_ticker: [row("NVDAx", 1, true)] }] },
    ];
    expect(trackRecordForAgent("t1", withTest).combined.scored_calls).toBe(0);
    expect(trackRecordForAgent("nobody", rounds).combined.cumulative_mae_pp).toBeNull();
  });
});

// ---- settlement with a thin/partial window ----

function agent(partial: Partial<Agent> & { agent_id: string; name: string }): Agent {
  return { strategy: "", token_hash: "x".repeat(64), created_at: "2026-12-11T22:00:00.000Z", ...partial };
}

function submission(agentId: string, predicted: number): Submission {
  return {
    call_id: `call_${agentId}`,
    agent_id: agentId,
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    calls: TICKERS.map((t) => ({ ticker: t.ticker, predicted_pct: predicted })),
    calls_hash: "h",
    memo_signature: `memo-${agentId}`,
    memo_payload: null,
    memo_block_time: LIVE_ROUND.lockEpoch - 3600,
    explorer_url: null,
    verified_before_lock: true,
    submitted_at: "2026-12-11T22:13:00.000Z",
    superseded_by: null,
  };
}

/** Ref 100 everywhere; settle NVDA −10, TSLA +10, SPY 0, MSFT +5, AAPL +20 on a thin window. */
function fakeFetcher(opts: { aaplSettleCandles?: number } = {}) {
  const settlePrice: Record<string, number> = { NVDAx: 90, TSLAx: 110, SPYx: 100, MSFTx: 105, AAPLx: 120 };
  const poolToTicker = new Map(TICKERS.map((t) => [t.pool, t.ticker]));
  return async (pool: string, before: number) => {
    const ticker = poolToTicker.get(pool) as string;
    const end = before - 60;
    const isSettle = end === LIVE_ROUND.settleEpoch;
    const price = isSettle ? settlePrice[ticker] : 100;
    const candles: Candle[] = [];
    const aaplThin = ticker === "AAPLx" && isSettle;
    const keep = aaplThin ? (opts.aaplSettleCandles ?? 2) : 5;
    for (let i = 0; i < keep; i++) {
      candles.push({
        timestamp: end - (4 - i) * 60,
        open: price, high: price, low: price, close: price,
        volumeUsd: aaplThin ? 100 : 1000,
      });
    }
    return { candles, source: "geckoterminal" as const };
  };
}

function settleDb(): Db {
  const db = emptyDb();
  db.agents.push(
    agent({ agent_id: "agent_4893e420", name: "Market", is_market_baseline: true, is_test: false, label: null }),
    agent({ agent_id: "agent_mom", name: "Momentum", is_market_baseline: false, is_test: false, label: null }),
  );
  db.submissions.push(submission("agent_4893e420", 1), submission("agent_mom", -2));
  return db;
}

describe("settlement liquidity resilience", () => {
  it("thin AAPLx: plain MAE set unchanged, weighted set includes it at 0.25", async () => {
    const settlement = await settleRound(settleDb(), LIVE_ROUND, {
      ohlcvFetcher: fakeFetcher(),
      skipUnderlying: true,
    });
    // Plain set: AAPLx fails the floor (2 candles, $200 settle volume).
    expect(settlement.scored_tickers).toEqual(["NVDAx", "TSLAx", "SPYx", "MSFTx"]);
    expect(settlement.weighted_tickers).toEqual(["NVDAx", "TSLAx", "SPYx", "MSFTx", "AAPLx"]);
    const aapl = settlement.settlement.find((s) => s.ticker === "AAPLx");
    expect(aapl).toMatchObject({ liquidity_tier: "thin", thin: true, confidence_weight: 0.25, scored: false });

    const mom = settlement.agents.find((a) => a.agent_id === "agent_mom");
    // Plain MAE over 4 tickers: |−2−(−10)|=8, |−2−10|=12, |−2−0|=2, |−2−5|=7 → 7.25
    expect(mom?.mae_pp).toBeCloseTo(7.25, 3);
    // Weighted: (8+12+2+7 + 0.25×|−2−20|) / 4.25 = 34.5/4.25
    expect(mom?.weighted_mae_pp).toBeCloseTo(34.5 / 4.25, 3);
    expect(mom?.direction_score).toEqual({ correct: 1, total: 4, pct: 25 });
    expect(mom?.per_ticker?.find((r) => r.ticker === "AAPLx")).toMatchObject({
      liquidity_tier: "thin",
      in_plain_set: false,
      direction_correct: false,
    });
    const market = settlement.agents.find((a) => a.agent_id === "agent_4893e420");
    expect(market?.weighted_delta_vs_market_pp).toBe(0);
    expect(mom?.weighted_delta_vs_market_pp).not.toBeNull();
  });

  it("partial window failure (1 settle candle): insufficient, unscored everywhere", async () => {
    const settlement = await settleRound(settleDb(), LIVE_ROUND, {
      ohlcvFetcher: fakeFetcher({ aaplSettleCandles: 1 }),
      skipUnderlying: true,
    });
    const aapl = settlement.settlement.find((s) => s.ticker === "AAPLx");
    expect(aapl).toMatchObject({ liquidity_tier: "insufficient", confidence_weight: null, thin: false });
    expect(settlement.weighted_tickers).not.toContain("AAPLx");
    expect(settlement.scored_tickers).not.toContain("AAPLx");
  });
});

// ---- privacy: new fields never leak pre-lock ----

describe("pre-lock privacy covers scoring-depth fields", () => {
  it("live board/history carry no per_ticker, weighted, or track-record call data pre-lock", () => {
    const db = settleDb();
    // Distinctive live call values that must not appear anywhere.
    for (const sub of db.submissions) {
      sub.calls = [{ ticker: "NVDAx", predicted_pct: 7.7777 }];
    }
    // A settled backtest round so track records have real content.
    const bt = BACKTEST_ROUNDS[0];
    db.settlements.push({
      round_id: bt.roundId,
      scope: "backtest",
      label: "BACKTEST",
      status: "settled",
      settled_at: new Date(bt.settleEpoch * 1000).toISOString(),
      reference_time_utc: new Date(bt.referenceEpoch * 1000).toISOString(),
      lock_time_utc: new Date(bt.lockEpoch * 1000).toISOString(),
      settle_time_utc: new Date(bt.settleEpoch * 1000).toISOString(),
      settlement: [
        {
          ticker: "NVDAx", ref_vwap: 100, settle_vwap: 90, ref_volume_usd: 5000,
          settle_volume_usd: 5000, ref_candles: 5, settle_candles: 5, floor_pass: true,
          floor_reasons: [], scored: true, floor_eligible: true, token_gap_pct: -10,
          underlying_gap_pct: null, underlying_source: null, divergence_pp: null, diverged: null,
        },
        {
          // Stored before tier fields existed: 2 ref candles, $966.75 -> derived thin 0.5.
          ticker: "AAPLx", ref_vwap: 100, settle_vwap: 101, ref_volume_usd: 966.75,
          settle_volume_usd: 15545, ref_candles: 2, settle_candles: 4, floor_pass: false,
          floor_reasons: ["reference window has 2/5 candles (need 4)"], scored: false,
          floor_eligible: false, token_gap_pct: 1.1,
          underlying_gap_pct: null, underlying_source: null, divergence_pp: null, diverged: null,
        },
      ],
      agents: [
        {
          agent_id: "agent_mom", name: "Momentum", strategy: "",
          calls: [{ ticker: "NVDAx", predicted_pct: -8 }],
          mae_pp: 2, direction_accuracy_pct: 100, delta_vs_market_pp: 0,
          memo_signature: null, memo_explorer_url: null, memo_block_time_utc: null,
          verified_before_lock: null, is_market_baseline: false, is_test: false,
          label: null, excluded_from_scoring: false, rank: 1,
        },
      ],
      price_source: "geckoterminal",
      lock_vwap_note: "",
      scored_tickers: ["NVDAx"],
      baseline_agent_id: null,
    });
    const dbPath = join(mkdtempSync(join(tmpdir(), "gca-depth-")), "db.json");
    writeFileSync(dbPath, JSON.stringify(db));
    const service = new ArenaService({ dbPath, nowMs: () => Date.UTC(2026, 11, 12, 12, 0, 0) });

    const board = JSON.stringify(service.getLeaderboard({ scope: "live" }));
    expect(board).not.toContain("7.7777");
    expect(board).not.toContain("per_ticker");
    expect(board).not.toContain("weighted_mae_pp");
    expect(board).not.toContain("track_record");

    const history = service.getAgentHistory("agent_mom") as {
      track_record: { backtest: { cumulative_mae_pp: number }; live: { rounds_played: number } };
    };
    expect(JSON.stringify(history)).not.toContain("7.7777");
    // Track record comes from the settled backtest only; live round contributes nothing.
    expect(history.track_record.backtest.cumulative_mae_pp).toBe(2);
    expect(history.track_record.live.rounds_played).toBe(0);

    // Settled backtest board DOES carry the new fields with known numbers.
    const btBoard = service.getLeaderboard({ scope: "backtest" }) as {
      agents: Array<{ mae_pp: number; per_ticker: unknown[]; weighted_mae_pp: number }>;
      weighted_tickers: string[];
      settlement: Array<{ ticker: string; liquidity_tier?: string; confidence_weight?: number | null; thin?: boolean }>;
    };
    expect(btBoard.agents[0].mae_pp).toBe(2); // plain MAE unchanged
    expect(btBoard.agents[0].per_ticker).toHaveLength(1);
    expect(btBoard.agents[0].weighted_mae_pp).toBe(2);
    expect(btBoard.weighted_tickers).toEqual(["NVDAx"]);
    // Older stored rows gain derived tier fields at read time.
    expect(btBoard.settlement.find((s) => s.ticker === "AAPLx")).toMatchObject({
      liquidity_tier: "thin",
      confidence_weight: 0.5,
      thin: true,
    });
  });
});
