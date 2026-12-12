/**
 * Tests for the 2026-12-12 backend fixes:
 *  1. Market is_market_baseline durable flag (registration + legacy upgrade).
 *  2. Common scored set (every scored agent called ∩ floor-eligible);
 *     Proof Agent labelled TEST and excluded from scoring/ranking.
 *  3. Per-entity Blob storage: legacy upgrade preserves Memos, parallel
 *     register/submit writes for different agents all survive.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_ROUND, TICKERS } from "../src/config.js";
import {
  emptyDb,
  normalizeAgentFlags,
  type Agent,
  type Db,
  type Submission,
} from "../src/db.js";
import { commonScoredTickers } from "../src/scoring.js";
import { ArenaService } from "../src/server.js";
import { settleRound } from "../src/settle.js";
import {
  DB_BLOB_PATH,
  META_BLOB_PATH,
  MemoryBlobBackend,
  PerEntityBlobStore,
} from "../src/blob-store.js";
import type { Candle } from "../src/vwap.js";

const BEFORE_LOCK = Date.UTC(2026, 11, 12, 12, 0, 0);

function agent(partial: Partial<Agent> & { agent_id: string; name: string }): Agent {
  return {
    strategy: "",
    token_hash: "x".repeat(64),
    created_at: "2026-12-11T22:00:00.000Z",
    ...partial,
  };
}

function submission(
  agentId: string,
  calls: Array<{ ticker: string; predicted_pct: number }>,
  memo: string | null,
): Submission {
  return {
    call_id: `call_${agentId}`,
    agent_id: agentId,
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    calls,
    calls_hash: "h",
    memo_signature: memo,
    memo_payload: null,
    memo_block_time: Math.floor(BEFORE_LOCK / 1000),
    explorer_url: memo ? `https://explorer.solana.com/tx/${memo}?cluster=devnet` : null,
    verified_before_lock: true,
    submitted_at: "2026-12-11T22:13:00.000Z",
    superseded_by: null,
  };
}

describe("fix 1: durable Market baseline flag", () => {
  it("legacy upgrade flags the legacy live Market + Proof Agent, respects explicit false", () => {
    const db = emptyDb();
    db.agents.push(
      agent({ agent_id: "agent_4893e420", name: "Market" }),
      agent({ agent_id: "agent_346f669a", name: "Proof Agent" }),
      agent({ agent_id: "agent_other", name: "Market", is_market_baseline: false, is_test: false, label: null }),
    );
    normalizeAgentFlags(db);
    expect(db.agents[0].is_market_baseline).toBe(true);
    expect(db.agents[1].is_test).toBe(true);
    expect(db.agents[1].label).toBe("TEST");
    // Explicit false is never flipped by name matching.
    expect(db.agents[2].is_market_baseline).toBe(false);
  });

  it("legacy upgrade renames the live LLM Scout stub record to the real LLM agent", () => {
    const db = emptyDb();
    db.agents.push(
      agent({ agent_id: "agent_2b431bbf", name: "LLM Scout (rules-based stub)" }),
      agent({ agent_id: "seed-llm", name: "LLM Scout (rules-based stub)" }),
    );
    normalizeAgentFlags(db);
    expect(db.agents[0].name).toBe("LLM Scout (Ember, real LLM)");
    expect(db.agents[0].strategy).toContain("Real LLM agent");
    // Backtest seed record keeps the honest stub label.
    expect(db.agents[1].name).toBe("LLM Scout (rules-based stub)");
  });

  it("registration sets flags: first Market is baseline, second is not; TEST label excludes", () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "gca-fix-")), "db.json");
    const service = new ArenaService({ dbPath, nowMs: () => BEFORE_LOCK });
    const market = service.registerAgent("Market", "baseline");
    const impostor = service.registerAgent("Market", "not the baseline");
    const proof = service.registerAgent("Proof Agent");
    const throwaway = service.registerAgent("Concurrency Probe", "", { label: "TEST" });
    expect(market.is_market_baseline).toBe(true);
    expect(impostor.is_market_baseline).toBe(false);
    expect(proof.is_test).toBe(true);
    expect(proof.label).toBe("TEST");
    expect(throwaway.excluded_from_scoring).toBe(true);
    const stored = service.load().agents;
    expect(stored.find((a) => a.agent_id === market.agent_id)?.is_market_baseline).toBe(true);
    expect(stored.find((a) => a.agent_id === impostor.agent_id)?.is_market_baseline).toBe(false);
  });
});

describe("fix 2: common scored set", () => {
  const order = TICKERS.map((t) => t.ticker);
  it("an agent missing a ticker shrinks the common set for everyone", () => {
    const common = commonScoredTickers(
      [
        [{ ticker: "NVDAx" }, { ticker: "TSLAx" }, { ticker: "SPYx" }, { ticker: "MSFTx" }],
        [{ ticker: "NVDAx" }, { ticker: "TSLAx" }, { ticker: "SPYx" }],
      ],
      new Set(order),
      order,
    );
    expect(common).toEqual(["NVDAx", "TSLAx", "SPYx"]);
  });

  it("a floor-failed ticker is excluded even if every agent called it", () => {
    const all = order.map((ticker) => ({ ticker }));
    const common = commonScoredTickers(
      [all, all],
      new Set(["NVDAx", "TSLAx", "SPYx", "MSFTx"]), // AAPLx floor-failed
      order,
    );
    expect(common).toEqual(["NVDAx", "TSLAx", "SPYx", "MSFTx"]);
  });
});

/** Fake OHLCV: ref 100 for all; settle gaps NVDA -10, TSLA +10, SPY 0, MSFT +5, AAPL +20 (thin). */
function fakeFetcher() {
  const settlePrice: Record<string, number> = {
    NVDAx: 90, TSLAx: 110, SPYx: 100, MSFTx: 105, AAPLx: 120,
  };
  const poolToTicker = new Map(TICKERS.map((t) => [t.pool, t.ticker]));
  return async (pool: string, before: number) => {
    const ticker = poolToTicker.get(pool) as string;
    const end = before - 60;
    const isSettle = end === LIVE_ROUND.settleEpoch;
    const price = isSettle ? settlePrice[ticker] : 100;
    const thin = ticker === "AAPLx" && isSettle;
    const candles: Candle[] = [];
    for (let i = 4; i >= 0; i--) {
      if (thin && i > 1) continue; // only 2 candles, low volume -> floor fail
      candles.push({
        timestamp: end - i * 60,
        open: price, high: price, low: price, close: price,
        volumeUsd: thin ? 100 : 1000,
      });
    }
    return { candles, source: "geckoterminal" as const };
  };
}

function settleFixtureDb(): Db {
  const db = emptyDb();
  db.agents.push(
    agent({ agent_id: "agent_4893e420", name: "Market", is_market_baseline: true, is_test: false, label: null }),
    agent({ agent_id: "agent_mom", name: "Momentum", is_market_baseline: false, is_test: false, label: null }),
    agent({ agent_id: "agent_mr", name: "Mean-Reversion", is_market_baseline: false, is_test: false, label: null }),
    agent({ agent_id: "agent_346f669a", name: "Proof Agent", is_market_baseline: false, is_test: true, label: "TEST" }),
  );
  db.submissions.push(
    submission("agent_4893e420", [
      { ticker: "NVDAx", predicted_pct: -8 },
      { ticker: "TSLAx", predicted_pct: 8 },
      { ticker: "SPYx", predicted_pct: 0 },
      { ticker: "MSFTx", predicted_pct: 5 },
      { ticker: "AAPLx", predicted_pct: 20 },
    ], "memo-market"),
    submission("agent_mom", [
      { ticker: "NVDAx", predicted_pct: 0 },
      { ticker: "TSLAx", predicted_pct: 0 },
      { ticker: "SPYx", predicted_pct: 0 },
      { ticker: "MSFTx", predicted_pct: 0 },
    ], "memo-mom"),
    // Mean-Reversion calls only the core 3 -> MSFTx leaves the common set.
    submission("agent_mr", [
      { ticker: "NVDAx", predicted_pct: -10 },
      { ticker: "TSLAx", predicted_pct: 10 },
      { ticker: "SPYx", predicted_pct: 0 },
    ], "memo-mr"),
    // Proof Agent calls only NVDAx -> must NOT shrink the set (TEST).
    submission("agent_346f669a", [{ ticker: "NVDAx", predicted_pct: -0.5 }], "memo-proof"),
  );
  return db;
}

describe("fix 2: settlement on the common set, Proof TEST-excluded", () => {
  it("MAE, direction and delta all use scored_tickers; delta non-null vs Market MAE", async () => {
    const settlement = await settleRound(settleFixtureDb(), LIVE_ROUND, {
      ohlcvFetcher: fakeFetcher(),
      skipUnderlying: true,
    });
    expect(settlement.scored_tickers).toEqual(["NVDAx", "TSLAx", "SPYx"]);
    expect(settlement.baseline_agent_id).toBe("agent_4893e420");

    const byName = new Map(settlement.agents.map((a) => [a.name, a]));
    const market = byName.get("Market") as NonNullable<ReturnType<typeof byName.get>>;
    expect(market.is_market_baseline).toBe(true);
    expect(market.mae_pp).toBeCloseTo((2 + 2 + 0) / 3, 4);
    expect(market.delta_vs_market_pp).toBe(0);

    const mom = byName.get("Momentum") as NonNullable<ReturnType<typeof byName.get>>;
    // MSFTx call ignored: not in the common set.
    expect(mom.mae_pp).toBeCloseTo((10 + 10 + 0) / 3, 4);
    expect(mom.direction_accuracy_pct).toBeCloseTo(66.67, 2);
    expect(mom.delta_vs_market_pp).toBeCloseTo(20 / 3 - 4 / 3, 4);
    expect(mom.delta_vs_market_pp).not.toBeNull();

    const mr = byName.get("Mean-Reversion") as NonNullable<ReturnType<typeof byName.get>>;
    expect(mr.mae_pp).toBe(0);
    expect(mr.rank).toBe(1);
    expect(mr.delta_vs_market_pp).toBeCloseTo(-4 / 3, 4);

    const proof = byName.get("Proof Agent") as NonNullable<ReturnType<typeof byName.get>>;
    expect(proof.is_test).toBe(true);
    expect(proof.label).toBe("TEST");
    expect(proof.excluded_from_scoring).toBe(true);
    expect(proof.mae_pp).toBeNull();
    expect(proof.delta_vs_market_pp).toBeNull();
    expect(proof.rank).toBeNull();
    expect(proof.memo_signature).toBe("memo-proof");
    // TEST row is last.
    expect(settlement.agents.at(-1)?.name).toBe("Proof Agent");

    const rows = new Map(settlement.settlement.map((r) => [r.ticker, r]));
    expect(rows.get("AAPLx")?.floor_eligible).toBe(false);
    expect(rows.get("AAPLx")?.scored).toBe(false);
    expect(rows.get("MSFTx")?.floor_eligible).toBe(true);
    expect(rows.get("MSFTx")?.scored).toBe(false); // not called by everyone
    expect(rows.get("NVDAx")?.scored).toBe(true);
  });

  it("unsettled leaderboard: Market baseline true, Proof TEST last, common set excludes TEST", () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "gca-fix-")), "db.json");
    writeFileSync(dbPath, JSON.stringify(settleFixtureDb()));
    const service = new ArenaService({ dbPath, nowMs: () => BEFORE_LOCK });
    const board = service.getLeaderboard({ scope: "live" }) as {
      agents: Array<Record<string, unknown>>;
      common_called_tickers: string[] | null;
      baseline_agent_id: string;
    };
    const market = board.agents.find((a) => a.name === "Market");
    expect(market?.is_market_baseline).toBe(true);
    expect(board.baseline_agent_id).toBe("agent_4893e420");
    expect(board.agents.at(-1)?.name).toBe("Proof Agent");
    expect(board.agents.at(-1)?.label).toBe("TEST");
    expect(board.agents.at(-1)?.excluded_from_scoring).toBe(true);
    // Pre-lock privacy: common set is hidden too (it would reveal
    // which tickers were called). Post-lock it is published; the
    // settlement test above proves the common-set computation.
    expect(board.common_called_tickers).toBeNull();
    // Proof history (Memo) remains retrievable.
    const history = service.getAgentHistory("agent_346f669a") as {
      label: string;
      submissions: Array<{ memo_signature: string }>;
    };
    expect(history.label).toBe("TEST");
    expect(history.submissions[0].memo_signature).toBe("memo-proof");
  });
});

describe("fix 3: per-entity blob storage", () => {
  it("legacy upgrade from db.json preserves every agent/call/Memo and persists flags", async () => {
    const backend = new MemoryBlobBackend();
    const legacy = settleFixtureDb();
    // Strip flags to simulate the pre-fix live DB.
    for (const a of legacy.agents) {
      delete a.is_market_baseline;
      delete a.is_test;
      delete a.label;
    }
    const legacyText = JSON.stringify(legacy);
    backend.store.set(DB_BLOB_PATH, legacyText);
    const store = new PerEntityBlobStore(backend);
    const { db, initialized } = await store.loadDb();
    expect(initialized).toBe(true);
    expect(backend.store.has(META_BLOB_PATH)).toBe(true);
    expect(backend.store.get(DB_BLOB_PATH)).toBe(legacyText); // backup untouched
    expect(db.agents).toHaveLength(4);
    expect(db.submissions.map((s) => s.memo_signature).sort()).toEqual(
      ["memo-market", "memo-mom", "memo-mr", "memo-proof"],
    );
    expect(db.agents.find((a) => a.name === "Market")?.is_market_baseline).toBe(true);
    expect(db.agents.find((a) => a.name === "Proof Agent")?.label).toBe("TEST");
    // Second load: already initialised, same inventory.
    const again = await store.loadDb();
    expect(again.initialized).toBe(false);
    expect(again.db.submissions).toHaveLength(4);
  });

  it("parallel register+submit for different agents: all writes survive, disjoint blobs", async () => {
    const backend = new MemoryBlobBackend(5); // latency so writes interleave
    const store = new PerEntityBlobStore(backend);
    const seed = settleFixtureDb();
    await store.writeAll(seed);
    backend.putLog.length = 0;

    // One simulated request cycle, exactly like the Vercel handler:
    // load union -> ArenaService on a snapshot file -> saveDiff.
    async function requestCycle(name: string): Promise<{ agentId: string; memo: string }> {
      const { db: baseline } = await store.loadDb();
      normalizeAgentFlags(baseline); // handler normalises before baseline
      const dbPath = join(mkdtempSync(join(tmpdir(), "gca-conc-")), "db.json");
      writeFileSync(dbPath, JSON.stringify(baseline));
      const service = new ArenaService({
        dbPath,
        nowMs: () => BEFORE_LOCK,
        memoWriter: async (_round, agentId) => ({
          signature: `memo-${agentId}`,
          explorer_url: `https://explorer.solana.com/tx/memo-${agentId}?cluster=devnet`,
          blockTime: Math.floor(BEFORE_LOCK / 1000),
          payload: "{}",
        }),
      });
      const reg = service.registerAgent(name, "concurrency probe", { label: "TEST" });
      const sub = await service.submitCall({
        agent_id: reg.agent_id,
        token: reg.token,
        round_id: LIVE_ROUND.roundId,
        calls: [{ ticker: "NVDAx", predicted_pct: -1 }],
      });
      const written = await store.saveDiff(baseline, service.load());
      // Only this agent's own entity blobs — never the shared legacy DB.
      expect(written).not.toContain(DB_BLOB_PATH);
      expect(written.every((p) => p.includes(reg.agent_id))).toBe(true);
      return { agentId: reg.agent_id, memo: sub.memo_signature as string };
    }

    const results = await Promise.all([
      requestCycle("TEST Probe A"),
      requestCycle("TEST Probe B"),
      requestCycle("TEST Probe C"),
      requestCycle("TEST Probe D"),
    ]);
    const { db } = await store.loadDb();
    for (const r of results) {
      expect(db.agents.find((a) => a.agent_id === r.agentId)?.is_test).toBe(true);
      expect(
        db.submissions.find((s) => s.agent_id === r.agentId)?.memo_signature,
      ).toBe(r.memo);
    }
    // Original four agents + memos still intact.
    expect(db.agents).toHaveLength(8);
    expect(db.submissions).toHaveLength(8);
    expect(db.submissions.map((s) => s.memo_signature)).toContain("memo-market");
    // No put ever touched a shared/index blob during the parallel phase.
    expect(backend.putLog).not.toContain(DB_BLOB_PATH);
    expect(backend.putLog).not.toContain(META_BLOB_PATH);
  });

  it("read-only request writes nothing (saveDiff of identical snapshots)", async () => {
    const backend = new MemoryBlobBackend();
    const store = new PerEntityBlobStore(backend);
    const db = settleFixtureDb();
    await store.writeAll(db);
    backend.putLog.length = 0;
    const written = await store.saveDiff(db, JSON.parse(JSON.stringify(db)) as Db);
    expect(written).toEqual([]);
    expect(backend.putLog).toEqual([]);
  });
});
