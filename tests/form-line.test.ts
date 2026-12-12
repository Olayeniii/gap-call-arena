/**
 * Tests: The Form Line (approved 2026-12-12).
 * - pure formState boundaries (75/55, 50/50, 25/45) + provisional cap
 * - length stages DARK → LONG RECORD
 * - lamp height encodes Δ, clamped ±2.5 pp
 * - the four real backtest cases (16 Nov → 7 Dec chronological Δ)
 * - form ≠ rank: FLOODLIT Scout stays #3; MAE order untouched
 * - privacy: pre-lock payloads carry DARK forms only, no call values
 * - backtest never counts toward live (and vice versa)
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_ROUND } from "../src/config.js";
import { emptyDb, type Db, type Settlement, type SettlementAgent } from "../src/db.js";
import {
  formLineForAgent,
  formStage,
  formState,
  lampHeightPp,
  type SettledRoundForForm,
} from "../src/form-line.js";
import type { PerTickerScore } from "../src/scoring.js";
import { ArenaService } from "../src/server.js";

describe("formState boundaries", () => {
  it("FLOODLIT at exactly 75/55 on a full window", () => {
    expect(formState(75, 55, 4)).toBe("FLOODLIT");
    expect(formState(100, 100, 4)).toBe("FLOODLIT");
  });
  it("just under FLOODLIT lines falls to LIT", () => {
    expect(formState(74.9, 55, 4)).toBe("LIT");
    expect(formState(75, 54.9, 4)).toBe("LIT");
  });
  it("LIT at exactly 50/50", () => {
    expect(formState(50, 50, 4)).toBe("LIT");
    expect(formState(49.9, 50, 4)).toBe("DIM");
    expect(formState(50, 49.9, 4)).toBe("DIM");
  });
  it("DIM on either 25 beat or 45 direction; FADING under both", () => {
    expect(formState(25, 0, 4)).toBe("DIM");
    expect(formState(0, 45, 4)).toBe("DIM");
    expect(formState(24.9, 44.9, 4)).toBe("FADING");
    expect(formState(0, 0, 4)).toBe("FADING");
  });
  it("provisional cap: under 4 rounds FLOODLIT→LIT and FADING→DIM", () => {
    expect(formState(100, 100, 1)).toBe("LIT");
    expect(formState(100, 100, 3)).toBe("LIT");
    expect(formState(0, 0, 1)).toBe("DIM");
    expect(formState(0, 0, 3)).toBe("DIM");
    expect(formState(50, 50, 2)).toBe("LIT");
  });
  it("empty window is DARK", () => {
    expect(formState(null, null, 0)).toBe("DARK");
    expect(formState(100, 100, 0)).toBe("DARK");
  });
});

describe("length stages + lamp height", () => {
  it("stages by settled count", () => {
    expect(formStage(0).stage).toBe("DARK");
    expect(formStage(1).stage).toBe("FIRST_MARK");
    expect(formStage(2).stage).toBe("TAKING_SHAPE");
    expect(formStage(4).stage).toBe("TAKING_SHAPE");
    expect(formStage(5).stage).toBe("ESTABLISHED");
    expect(formStage(8).stage).toBe("ESTABLISHED");
    expect(formStage(9).stage).toBe("LONG_RECORD");
  });
  it("height: beat rises, loss sinks, clamped at ±2.5pp", () => {
    expect(lampHeightPp(0)).toBe(0);
    expect(lampHeightPp(-1.25)).toBe(1.25);
    expect(lampHeightPp(1.25)).toBe(-1.25);
    expect(lampHeightPp(-4.77)).toBe(2.5);
    expect(lampHeightPp(6.82)).toBe(-2.5);
  });
});

// Real backtest record, chronological Δ vs Market (16 Nov → 7 Dec),
// verified against stored settlements 2026-12-12.
const ROUNDS = ["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"];
const DELTAS: Record<string, number[]> = {
  "mean-reversion": [0.8629, -3.2925, -0.2976, 1.1795],
  "llm-scout": [-1.1622, 4.7715, -0.3609, -0.3711],
  momentum: [-1.8761, 6.823, -0.7218, -0.3585],
  market: [0, 0, 0, 0],
};
// Direction hits per round (correct/total) aggregating to the real
// record: MR 6/13 = 46.2%, Scout 7/12 = 58.3%, Momentum 7/13 = 53.8%.
const DIRECTION: Record<string, Array<[number, number]>> = {
  "mean-reversion": [[0, 3], [3, 3], [1, 3], [2, 4]],
  "llm-scout": [[3, 3], [1, 4], [1, 2], [2, 3]],
  momentum: [[3, 3], [0, 4], [2, 2], [2, 4]],
  market: [[0, 3], [3, 3], [1, 2], [3, 4]],
};

function perTicker(correct: number, total: number): PerTickerScore[] {
  return Array.from({ length: total }, (_, i) => ({
    ticker: `T${i}`,
    predicted_pct: 0,
    actual_gap_pct: 0,
    error_pp: 0,
    direction_correct: i < correct,
    in_plain_set: true,
    liquidity_tier: "full" as const,
    confidence_weight: 1,
    weighted_error_pp: 0,
  }));
}

function formRounds(): SettledRoundForForm[] {
  return ROUNDS.map((round_id, ri) => ({
    round_id,
    scope: "backtest" as const,
    agents: Object.keys(DELTAS).map((id) => ({
      agent_id: id,
      is_market_baseline: id === "market",
      delta_vs_market_pp: DELTAS[id][ri],
      per_ticker: perTicker(DIRECTION[id][ri][0], DIRECTION[id][ri][1]),
    })),
  }));
}

describe("the four real backtest cases", () => {
  const rounds = formRounds();
  it("Mean-Reversion → DIM, beat 2/4, lamps hollow-filled-filled-hollow", () => {
    const f = formLineForAgent("mean-reversion", rounds);
    expect(f.form).toBe("DIM");
    expect(f.beat_count).toBe(2);
    expect(f.direction_pct).toBeCloseTo(46.2, 0);
    expect(f.lamps.map((l) => l.beat)).toEqual([false, true, true, false]);
    expect(f.stage).toBe("TAKING_SHAPE");
  });
  it("LLM Scout (stub) → FLOODLIT, blow-up lamp low and hollow", () => {
    const f = formLineForAgent("llm-scout", rounds);
    expect(f.form).toBe("FLOODLIT");
    expect(f.beat_count).toBe(3);
    expect(f.direction_pct).toBeCloseTo(58.3, 0);
    expect(f.lamps[1].beat).toBe(false);
    expect(f.lamps[1].height_pp).toBe(-2.5); // +4.77pp clamped
    expect(f.lamps[1].delta_pp).toBeCloseTo(4.7715, 4);
  });
  it("Momentum → LIT, beat 3/4 at 53.8% direction", () => {
    const f = formLineForAgent("momentum", rounds);
    expect(f.form).toBe("LIT");
    expect(f.beat_count).toBe(3);
    expect(f.direction_pct).toBeCloseTo(53.8, 0);
  });
  it("Market → REFERENCE, flat square-lamp line, never evolves", () => {
    const f = formLineForAgent("market", rounds, { isBaseline: true });
    expect(f.form).toBe("REFERENCE");
    expect(f.lamps.every((l) => l.height_pp === 0)).toBe(true);
  });
  it("TEST → FROZEN, no lamps", () => {
    const f = formLineForAgent("llm-scout", rounds, { isTest: true });
    expect(f.form).toBe("FROZEN");
    expect(f.lamps).toEqual([]);
  });
  it("rolling window: a 5th round drops the oldest lamp from the light", () => {
    const five: SettledRoundForForm[] = [
      ...rounds,
      {
        round_id: "2026-12-14",
        scope: "backtest",
        agents: [{ agent_id: "llm-scout", delta_vs_market_pp: 1.0, per_ticker: perTicker(0, 4) }],
      },
    ];
    const f = formLineForAgent("llm-scout", five);
    expect(f.settled_rounds).toBe(5);
    expect(f.stage).toBe("ESTABLISHED");
    expect(f.window_lamps.map((l) => l.round_id)).toEqual([
      "2026-11-23",
      "2026-11-30",
      "2026-12-07",
      "2026-12-14",
    ]);
    // Window beat 2/4 = 50%, direction 4/13 ≈ 30.8% → DIM (regression).
    expect(f.form).toBe("DIM");
  });
  it("provisional: one settled round caps at LIT with window label", () => {
    const f = formLineForAgent("llm-scout", rounds.slice(0, 1));
    expect(f.form).toBe("LIT"); // 100% beat + 100% direction, capped
    expect(f.provisional).toBe(true);
    expect(f.window_label).toBe("1 OF 4");
    expect(f.stage).toBe("FIRST_MARK");
  });
});

// ---- service-level: leaderboard + privacy ----
function agentRow(
  id: string,
  name: string,
  delta: number | null,
  mae: number | null,
  rank: number | null,
  dir: [number, number],
): SettlementAgent {
  return {
    agent_id: id,
    name,
    model: "rules-based",
    strategy: "",
    calls: [{ ticker: "NVDAx", predicted_pct: -1 }],
    mae_pp: mae,
    direction_accuracy_pct: dir[1] ? (dir[0] / dir[1]) * 100 : null,
    delta_vs_market_pp: delta,
    memo_signature: null,
    memo_explorer_url: null,
    memo_block_time_utc: null,
    verified_before_lock: null,
    is_market_baseline: id === "market",
    is_test: false,
    label: null,
    excluded_from_scoring: false,
    rank,
    per_ticker: perTicker(dir[0], dir[1]),
  };
}

function fixtureDb(): Db {
  const db = emptyDb();
  const names: Record<string, string> = {
    "mean-reversion": "Mean-Reversion",
    market: "Market",
    "llm-scout": "LLM Scout (rules-based stub)",
    momentum: "Momentum",
  };
  const maes: Record<string, number> = {
    "mean-reversion": 4.68,
    market: 5.19,
    "llm-scout": 6.41,
    momentum: 7.61,
  };
  const ranks: Record<string, number> = {
    "mean-reversion": 1,
    market: 2,
    "llm-scout": 3,
    momentum: 4,
  };
  for (const id of Object.keys(names)) {
    db.agents.push({
      agent_id: id,
      name: names[id],
      model: "rules-based",
      strategy: "",
      token_hash: "x",
      created_at: "2026-11-01T00:00:00Z",
      is_market_baseline: id === "market",
      is_test: false,
      label: null,
    });
  }
  ROUNDS.forEach((round_id, ri) => {
    const settlement: Settlement = {
      round_id,
      scope: "backtest",
      label: "BACKTEST",
      status: "settled",
      settled_at: "2026-12-08T00:00:00Z",
      reference_time_utc: "",
      lock_time_utc: "",
      settle_time_utc: "",
      settlement: [
        {
          ticker: "NVDAx",
          ref_vwap: 100,
          settle_vwap: 99,
          token_gap_pct: -1,
          underlying_gap_pct: null,
          underlying_source: "Yahoo Finance",
          divergence_pp: null,
          diverged: null,
          ref_volume_usd: 5000,
          settle_volume_usd: 5000,
          ref_candles: 5,
          settle_candles: 5,
          floor_pass: true,
          floor_reasons: [],
          scored: true,
        },
      ],
      agents: Object.keys(names)
        .sort((a, b) => ranks[a] - ranks[b])
        .map((id) =>
          agentRow(id, names[id], DELTAS[id][ri], maes[id], ranks[id], DIRECTION[id][ri]),
        ),
      price_source: "geckoterminal",
      lock_vwap_note: "",
      scored_tickers: ["NVDAx"],
      baseline_agent_id: "market",
    };
    db.settlements.push(settlement);
  });
  // A live submission with secret call values, pre-lock.
  db.submissions.push({
    call_id: "call_live_1",
    agent_id: "llm-scout",
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    calls: [{ ticker: "NVDAx", predicted_pct: -7.7777 }],
    calls_hash: "h",
    memo_signature: "sigLive123",
    memo_payload: "{}",
    memo_block_time: LIVE_ROUND.lockEpoch - 3600,
    explorer_url: "https://explorer.solana.com/tx/sigLive123",
    memo_network: "mainnet",
    verified_before_lock: true,
    submitted_at: "2026-12-12T00:00:00Z",
    superseded_by: null,
  });
  return db;
}

function serviceAt(nowMs: number): ArenaService {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gca-form-")), "db.json");
  writeFileSync(dbPath, JSON.stringify(fixtureDb()));
  return new ArenaService({ dbPath, nowMs: () => nowMs });
}

describe("leaderboard form wiring", () => {
  it("backtest board: forms match the real record; MAE rank order untouched", () => {
    const board = serviceAt(Date.UTC(2026, 11, 12)).getLeaderboard({
      scope: "backtest",
      round_id: "2026-12-07",
    }) as { agents: Array<Record<string, any>> };
    const byId = new Map(board.agents.map((a) => [a.agent_id, a]));
    expect(byId.get("mean-reversion")?.form.form).toBe("DIM");
    expect(byId.get("mean-reversion")?.rank).toBe(1);
    expect(byId.get("market")?.form.form).toBe("REFERENCE");
    // Form ≠ rank: FLOODLIT in form, still #3 on aggregate MAE.
    expect(byId.get("llm-scout")?.form.form).toBe("FLOODLIT");
    expect(byId.get("llm-scout")?.rank).toBe(3);
    expect(byId.get("momentum")?.form.form).toBe("LIT");
    expect(byId.get("llm-scout")?.form.lamps.map((l: any) => l.round_id)).toEqual(ROUNDS);
  });

  it("as-of an earlier round, the form only sees rounds up to it", () => {
    const board = serviceAt(Date.UTC(2026, 11, 12)).getLeaderboard({
      scope: "backtest",
      round_id: "2026-11-23",
    }) as { agents: Array<Record<string, any>> };
    const scout = board.agents.find((a) => a.agent_id === "llm-scout");
    expect(scout?.form.settled_rounds).toBe(2);
    expect(scout?.form.stage).toBe("TAKING_SHAPE");
    expect(scout?.form.provisional).toBe(true);
  });

  it("pre-lock live board: DARK forms only, no call values anywhere", () => {
    const beforeLock = (LIVE_ROUND.lockEpoch - 3600) * 1000;
    const board = serviceAt(beforeLock).getLeaderboard({ scope: "live" }) as {
      agents: Array<Record<string, any>>;
    };
    const text = JSON.stringify(board);
    expect(text).not.toContain("predicted_pct");
    expect(text).not.toContain("-7.7777");
    const scout = board.agents.find((a) => a.agent_id === "llm-scout");
    // Backtest record must not light the live line.
    expect(scout?.form.form).toBe("DARK");
    expect(scout?.form.lamps).toEqual([]);
    expect(scout?.form.settled_rounds).toBe(0);
  });

  it("history exposes form_line split by scope", () => {
    const hist = serviceAt(Date.UTC(2026, 11, 12)).getAgentHistory("llm-scout") as {
      form_line: { live: any; backtest: any };
      settlements: Array<Record<string, any>>;
    };
    expect(hist.form_line.backtest.form).toBe("FLOODLIT");
    expect(hist.form_line.live.form).toBe("DARK");
    expect(hist.settlements).toHaveLength(4);
    expect(hist.settlements[3].form.form).toBe("FLOODLIT");
  });
});
