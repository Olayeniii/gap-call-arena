/**
 * Judge-proofing (2026-12-12): get_round must never hang on a slow
 * price fetch (stale-while-revalidate, hard budget, stale labelled),
 * reference VWAPs fill per ticker, and one-click verify recomputes
 * the call hash against the on-chain Memo without leaking pre-lock
 * call values.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_ROUND, TICKERS } from "../src/config.js";
import { emptyDb, type Db, type Submission } from "../src/db.js";
import { canonicalHash } from "../src/memo.js";
import { ArenaService } from "../src/server.js";
import { verifySubmission } from "../src/verify.js";

const BEFORE_LOCK = Date.UTC(2026, 11, 12, 12, 0, 0);
const AFTER_LOCK = (LIVE_ROUND.lockEpoch + 60) * 1000;

function tmpDbPath(db: Db): string {
  const dir = mkdtempSync(join(tmpdir(), "arena-rel-"));
  const path = join(dir, "db.json");
  writeFileSync(path, JSON.stringify(db), "utf8");
  return path;
}

const CALLS = [
  { ticker: "NVDAx", predicted_pct: 1.25 },
  { ticker: "TSLAx", predicted_pct: -2.5 },
  { ticker: "SPYx", predicted_pct: 0.1 },
];

function submission(): Submission {
  const hash = canonicalHash(CALLS);
  return {
    call_id: "call_test1",
    agent_id: "agent_verify1",
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    calls: CALLS,
    calls_hash: hash,
    memo_signature: "SigVerify1111111111111111111111111111111111",
    memo_payload: JSON.stringify({ v: 1, round: LIVE_ROUND.roundId, agent: "agent_verify1", h: hash }),
    memo_block_time: LIVE_ROUND.lockEpoch - 3600,
    explorer_url: "https://explorer.solana.com/tx/SigVerify1111111111111111111111111111111111?cluster=devnet",
    memo_network: "devnet",
    verified_before_lock: true,
    submitted_at: "2026-12-12T10:00:00.000Z",
    superseded_by: null,
  };
}

function fixtureDb(): Db {
  const db = emptyDb();
  db.agents.push({
    agent_id: "agent_verify1",
    name: "Verify Agent",
    model: "TestModel",
    strategy: "verifies",
    token_hash: "x".repeat(64),
    created_at: "2026-12-11T22:00:00.000Z",
    is_market_baseline: false,
    is_test: false,
    label: null,
  });
  db.submissions.push(submission());
  db.rounds.push({
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    reference_time_utc: new Date(LIVE_ROUND.referenceEpoch * 1000).toISOString(),
    lock_time_utc: new Date(LIVE_ROUND.lockEpoch * 1000).toISOString(),
    settle_time_utc: new Date(LIVE_ROUND.settleEpoch * 1000).toISOString(),
    status: "open",
    reference_prices: { NVDAx: 127.99, TSLAx: 348.72, SPYx: 710.54, MSFTx: 442.93, AAPLx: null },
  });
  return db;
}

describe("get_round reliability", () => {
  it("returns within budget with stale-labelled prices when the price fetch hangs", async () => {
    const service = new ArenaService({
      dbPath: tmpDbPath(fixtureDb()),
      nowMs: () => BEFORE_LOCK,
      priceFetcher: () => new Promise(() => {}), // hangs forever
      ohlcvFetcher: async () => ({ candles: [], source: "geckoterminal" as const }),
    });
    const started = Date.now();
    const round = await service.getRound();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5_000);
    expect(round.current_prices_stale).toBe(true);
    expect(round.reference_prices).toBeTruthy();
  });

  it("fills only the missing reference ticker", async () => {
    const fetchedPools: string[] = [];
    const service = new ArenaService({
      dbPath: tmpDbPath(fixtureDb()),
      nowMs: () => BEFORE_LOCK,
      priceFetcher: async (ids) => Object.fromEntries(ids.map((id) => [id, 100])),
      ohlcvFetcher: async (pool) => {
        fetchedPools.push(pool);
        // 5 candles in the reference window at price 340.
        const candles = [0, 1, 2, 3, 4].map((i) => ({
          timestamp: LIVE_ROUND.referenceEpoch - 240 + i * 60,
          open: 340,
          high: 340,
          low: 340,
          close: 340,
          volumeUsd: 500,
        }));
        return { candles, source: "geckoterminal" as const };
      },
    });
    const round = await service.getRound();
    const aapl = TICKERS.find((t) => t.ticker === "AAPLx");
    expect(fetchedPools).toEqual([aapl?.pool]);
    const refs = round.reference_prices as Record<string, number | null>;
    expect(refs.AAPLx).toBeCloseTo(340, 6);
    expect(refs.NVDAx).toBe(127.99);
    expect(round.current_prices_stale).toBe(false);
  });
});

describe("verify this call", () => {
  const goodReadback = async () => ({
    signature: "SigVerify1111111111111111111111111111111111",
    memo: JSON.stringify({
      v: 1,
      round: LIVE_ROUND.roundId,
      agent: "agent_verify1",
      h: canonicalHash(CALLS),
    }),
    blockTime: LIVE_ROUND.lockEpoch - 3600,
    slot: 123,
    explorer_url: "https://explorer.solana.com/tx/x?cluster=devnet",
  });

  it("pre-lock: commitment verdict, no call values anywhere", async () => {
    const service = new ArenaService({
      dbPath: tmpDbPath(fixtureDb()),
      nowMs: () => BEFORE_LOCK,
      memoReadbackFn: goodReadback,
    });
    const result = await service.verifyCall("agent_verify1");
    expect(result.status).toBe("verified");
    expect(result.hash_matches).toBe(true);
    expect(result.committed_before_lock).toBe(true);
    expect(result.minutes_before_lock).toBe(60);
    expect(result.calls).toBeNull();
    expect(result.hash_recomputed).toBeNull();
    const text = JSON.stringify(result);
    expect(text).not.toContain("predicted_pct");
    expect(text).not.toContain("1.25");
    expect(text).not.toContain("-2.5");
  });

  it("post-lock: calls + recomputed hash revealed, verdict verified", async () => {
    const service = new ArenaService({
      dbPath: tmpDbPath(fixtureDb()),
      nowMs: () => AFTER_LOCK,
      memoReadbackFn: goodReadback,
    });
    const result = await service.verifyCall("agent_verify1");
    expect(result.status).toBe("verified");
    expect(result.calls_revealed).toBe(true);
    expect(result.hash_recomputed).toBe(canonicalHash(CALLS));
    expect(result.calls).toEqual(CALLS);
  });

  it("mismatch when the on-chain hash differs", async () => {
    const result = await verifySubmission(submission(), LIVE_ROUND, {
      revealCalls: true,
      readbackFn: async () => ({
        signature: "x",
        memo: JSON.stringify({ v: 1, round: LIVE_ROUND.roundId, agent: "agent_verify1", h: "0".repeat(64) }),
        blockTime: LIVE_ROUND.lockEpoch - 3600,
        slot: 1,
        explorer_url: "https://explorer.solana.com/tx/x",
      }),
    });
    expect(result.status).toBe("mismatch");
    expect(result.hash_matches).toBe(false);
  });

  it("chain unreachable is reported honestly, not as mismatch", async () => {
    const result = await verifySubmission(submission(), LIVE_ROUND, {
      revealCalls: false,
      readbackFn: async () => {
        throw new Error("RPC down");
      },
    });
    expect(result.status).toBe("chain_unreachable");
    expect(result.hash_matches).toBeNull();
  });
});
