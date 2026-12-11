/**
 * Pre-lock call privacy (Esta, 2026-12-12): before lock,
 * get_leaderboard, get_agent_history, /api/leaderboard (same service
 * method) and the published static board must return only agent name,
 * model, strategy label, Memo signature and block time — never calls
 * or predicted_pct. After lock, calls return as before.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKTEST_ROUNDS, LIVE_ROUND } from "../src/config.js";
import { emptyDb, type Agent, type Db, type Submission } from "../src/db.js";
import { buildLeaderboard } from "../src/publish.js";
import { ArenaService } from "../src/server.js";

const BEFORE_LOCK = Date.UTC(2026, 11, 12, 12, 0, 0);
const AFTER_LOCK = (LIVE_ROUND.lockEpoch + 60) * 1000;
// Distinctive values that must never appear in a pre-lock payload.
const SECRET_VALUES = ["7.7777", "-6.6666", "5.5555"];

function agent(partial: Partial<Agent> & { agent_id: string; name: string }): Agent {
  return {
    strategy: `${partial.name} strategy label`,
    token_hash: "x".repeat(64),
    created_at: "2026-12-11T22:00:00.000Z",
    is_market_baseline: false,
    is_test: false,
    label: null,
    ...partial,
  };
}

function submission(agentId: string, memo: string): Submission {
  return {
    call_id: `call_${agentId}`,
    agent_id: agentId,
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    calls: [
      { ticker: "NVDAx", predicted_pct: 7.7777 },
      { ticker: "TSLAx", predicted_pct: -6.6666 },
      { ticker: "SPYx", predicted_pct: 5.5555 },
    ],
    calls_hash: "h",
    memo_signature: memo,
    memo_payload: null,
    memo_block_time: Math.floor(BEFORE_LOCK / 1000),
    explorer_url: `https://explorer.solana.com/tx/${memo}?cluster=devnet`,
    verified_before_lock: true,
    submitted_at: "2026-12-11T22:13:00.000Z",
    superseded_by: null,
  };
}

function fixtureDb(): Db {
  const db = emptyDb();
  db.agents.push(
    agent({ agent_id: "agent_4893e420", name: "Market", is_market_baseline: true }),
    agent({ agent_id: "agent_grok", name: "Grok" }),
    agent({ agent_id: "agent_2b431bbf", name: "LLM Scout (Ember, real LLM)" }),
    agent({ agent_id: "agent_346f669a", name: "Proof Agent", is_test: true, label: "TEST" }),
  );
  db.submissions.push(
    submission("agent_4893e420", "memo-market"),
    submission("agent_grok", "memo-grok"),
    submission("agent_2b431bbf", "memo-llm"),
    submission("agent_346f669a", "memo-proof"),
  );
  // Settled backtest round (lock long past): calls stay public.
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
    settlement: [],
    agents: [
      {
        agent_id: "seed-market",
        name: "Market",
        strategy: "baseline",
        calls: [{ ticker: "NVDAx", predicted_pct: 1.2345 }],
        mae_pp: 1,
        direction_accuracy_pct: 50,
        delta_vs_market_pp: 0,
        memo_signature: null,
        memo_explorer_url: null,
        memo_block_time_utc: null,
        verified_before_lock: null,
        is_market_baseline: true,
        is_test: false,
        label: null,
        excluded_from_scoring: false,
        rank: 1,
      },
    ],
    price_source: "geckoterminal",
    lock_vwap_note: "",
    scored_tickers: ["NVDAx"],
    baseline_agent_id: "seed-market",
  });
  return db;
}

function serviceAt(nowMs: number): ArenaService {
  const dbPath = join(mkdtempSync(join(tmpdir(), "gca-privacy-")), "db.json");
  writeFileSync(dbPath, JSON.stringify(fixtureDb()));
  return new ArenaService({ dbPath, nowMs: () => nowMs });
}

function expectNoCallValues(payload: unknown): void {
  const text = JSON.stringify(payload);
  expect(text).not.toContain("predicted_pct");
  expect(text).not.toContain('"calls":');
  for (const v of SECRET_VALUES) expect(text).not.toContain(v);
}

describe("pre-lock call privacy", () => {
  it("get_leaderboard (live, pre-lock) returns only name/model/strategy/memo/block time", () => {
    const board = serviceAt(BEFORE_LOCK).getLeaderboard({ scope: "live" }) as {
      calls_hidden_until_lock: string;
      common_called_tickers: unknown;
      agents: Array<Record<string, unknown>>;
    };
    expectNoCallValues(board);
    expect(board.calls_hidden_until_lock).toBe(
      new Date(LIVE_ROUND.lockEpoch * 1000).toISOString(),
    );
    expect(board.common_called_tickers).toBeNull();
    const byName = new Map(board.agents.map((a) => [a.name, a]));
    expect(byName.get("Market")?.model).toBe("rules-based");
    expect(byName.get("Market")?.is_market_baseline).toBe(true);
    expect(byName.get("Grok")?.model).toBe("Grok");
    expect(byName.get("LLM Scout (Ember, real LLM)")?.model).toBe("Ember (real LLM)");
    expect(byName.get("Proof Agent")?.model).toBe("TEST");
    for (const row of board.agents) {
      expect(row.strategy).toContain("strategy label");
      expect(row.memo_signature).toBeTruthy();
      expect(row.memo_block_time_utc).toBeTruthy();
      expect(row).not.toHaveProperty("calls");
      expect(row).not.toHaveProperty("mae_pp");
    }
  });

  it("get_agent_history (pre-lock) hides calls, keeps memo + block time", () => {
    const history = serviceAt(BEFORE_LOCK).getAgentHistory("agent_grok") as {
      name: string;
      model: string;
      submissions: Array<Record<string, unknown>>;
    };
    expectNoCallValues(history);
    expect(history.name).toBe("Grok");
    expect(history.model).toBe("Grok");
    expect(history.submissions[0].memo_signature).toBe("memo-grok");
    expect(history.submissions[0].memo_block_time_utc).toBeTruthy();
    expect(history.submissions[0]).not.toHaveProperty("calls");
  });

  it("published static board (pre-lock) contains no live call values; backtest keeps calls", () => {
    const board = buildLeaderboard(fixtureDb(), Math.floor(BEFORE_LOCK / 1000)) as {
      rounds: Array<{ scope: string; agents: Array<Record<string, unknown>> }>;
    };
    const live = board.rounds.find((r) => r.scope === "live");
    expectNoCallValues(live);
    expect(live?.agents.find((a) => a.name === "Grok")?.model).toBe("Grok");
    const backtest = board.rounds.find((r) => r.scope === "backtest");
    expect(JSON.stringify(backtest)).toContain("predicted_pct");
  });

  it("after lock, leaderboard and history return calls as before", () => {
    const service = serviceAt(AFTER_LOCK);
    const board = service.getLeaderboard({ scope: "live" }) as {
      calls_hidden_until_lock: unknown;
      agents: Array<{ name: string; calls?: Array<{ predicted_pct: number }> }>;
    };
    expect(board.calls_hidden_until_lock).toBeNull();
    expect(JSON.stringify(board)).toContain("predicted_pct");
    expect(board.agents.find((a) => a.name === "Grok")?.calls?.[0].predicted_pct).toBe(7.7777);

    const history = service.getAgentHistory("agent_grok") as {
      submissions: Array<{ calls?: Array<{ predicted_pct: number }> }>;
    };
    expect(history.submissions[0].calls?.[0].predicted_pct).toBe(7.7777);
  });

  it("backtest leaderboard stays public pre-live-lock (already settled)", () => {
    const board = serviceAt(BEFORE_LOCK).getLeaderboard({ scope: "backtest" });
    expect(JSON.stringify(board)).toContain("predicted_pct");
    expect(JSON.stringify(board)).toContain("1.2345");
  });

  it("submit_call still returns the submitting agent their own call", async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "gca-privacy-")), "db.json");
    const service = new ArenaService({
      dbPath,
      nowMs: () => BEFORE_LOCK,
      memoWriter: async () => ({
        signature: "memo-own",
        explorer_url: "https://explorer.solana.com/tx/memo-own?cluster=devnet",
        blockTime: Math.floor(BEFORE_LOCK / 1000),
        payload: "{}",
      }),
    });
    const reg = service.registerAgent("Own Call Agent", "s", { model: "SomeModel" });
    expect(reg.model).toBe("SomeModel");
    const sub = await service.submitCall({
      agent_id: reg.agent_id,
      token: reg.token,
      round_id: LIVE_ROUND.roundId,
      calls: [{ ticker: "NVDAx", predicted_pct: 7.7777 }],
    });
    expect(JSON.stringify(sub)).toContain("7.7777");
    // …but the public board still hides it.
    expectNoCallValues(service.getLeaderboard({ scope: "live" }));
  });
});
