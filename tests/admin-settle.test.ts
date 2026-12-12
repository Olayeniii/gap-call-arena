/**
 * Tests for the LIVE settlement path (src/admin-settle.ts +
 * POST /api/admin/settle):
 *  - auth fails closed (unset/short/missing/wrong secret)
 *  - pre-window and pre-lock refusals write nothing
 *  - dry-run computes, writes nothing (incl. forced pre-window compute)
 *  - real settlement writes once; re-run is idempotent
 *  - incomplete settlement data is refused, never persisted
 *  - endpoint rejects unauthenticated calls before any Blob access
 */
import { afterEach, describe, expect, it } from "vitest";
import { LIVE_ROUND, TICKERS } from "../src/config.js";
import { emptyDb, type Agent, type Db, type Submission } from "../src/db.js";
import { checkAdminSecret, runAdminSettle } from "../src/admin-settle.js";
import handler from "../src/api-entries/admin-settle.js";
import type { Candle } from "../src/vwap.js";

const SECRET = "test-admin-secret-that-is-long-enough-0123456789";
const BEFORE_LOCK = LIVE_ROUND.lockEpoch - 3600;
const AFTER_LOCK_BEFORE_SETTLE = LIVE_ROUND.lockEpoch + 3600;
const AFTER_SETTLE = LIVE_ROUND.settleEpoch + 300;

function agent(partial: Partial<Agent> & { agent_id: string; name: string }): Agent {
  return {
    strategy: "",
    token_hash: "x".repeat(64),
    created_at: "2026-12-11T22:00:00.000Z",
    ...partial,
  };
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
    memo_block_time: BEFORE_LOCK,
    explorer_url: `https://explorer.solana.com/tx/memo-${agentId}?cluster=devnet`,
    verified_before_lock: true,
    submitted_at: "2026-12-11T22:13:00.000Z",
    superseded_by: null,
  };
}

function fixtureDb(): Db {
  const db = emptyDb();
  db.agents.push(
    agent({ agent_id: "agent_4893e420", name: "Market", is_market_baseline: true, is_test: false, label: null }),
    agent({ agent_id: "agent_mom", name: "Momentum", is_market_baseline: false, is_test: false, label: null }),
    agent({ agent_id: "agent_346f669a", name: "Proof Agent", is_market_baseline: false, is_test: true, label: "TEST" }),
  );
  db.submissions.push(
    submission("agent_4893e420", 1),
    submission("agent_mom", -2),
    submission("agent_346f669a", 0),
  );
  return db;
}

/** Fake OHLCV: ref 100 for all; settle gaps NVDA -10, TSLA +10, SPY 0, MSFT +5, AAPL +20 (thin). */
function fakeFetcher(
  opts: {
    missingSettleFor?: string;
    source?: "geckoterminal" | "coingecko-pro";
    mixedSources?: boolean;
  } = {},
) {
  const settlePrice: Record<string, number> = {
    NVDAx: 90, TSLAx: 110, SPYx: 100, MSFTx: 105, AAPLx: 120,
  };
  const poolToTicker = new Map(TICKERS.map((t) => [t.pool, t.ticker]));
  return async (pool: string, before: number) => {
    const ticker = poolToTicker.get(pool) as string;
    const end = before - 60;
    const isSettle = end === LIVE_ROUND.settleEpoch;
    const source = opts.mixedSources
      ? isSettle
        ? ("geckoterminal" as const)
        : ("coingecko-pro" as const)
      : (opts.source ?? ("geckoterminal" as const));
    if (isSettle && opts.missingSettleFor === ticker) {
      return { candles: [] as Candle[], source };
    }
    const price = isSettle ? settlePrice[ticker] : 100;
    const thin = ticker === "AAPLx" && isSettle;
    const candles: Candle[] = [];
    for (let i = 4; i >= 0; i--) {
      if (thin && i > 1) continue;
      candles.push({
        timestamp: end - i * 60,
        open: price, high: price, low: price, close: price,
        volumeUsd: thin ? 100 : 1000,
      });
    }
    return { candles, source };
  };
}

const settleOpts = { ohlcvFetcher: fakeFetcher(), skipUnderlying: true };

describe("admin auth fails closed", () => {
  it("unset env secret -> 503 not configured", () => {
    expect(checkAdminSecret(SECRET, undefined)).toEqual({
      ok: false, httpStatus: 503, reason: "admin_settle_not_configured",
    });
    expect(checkAdminSecret(SECRET, "")).toMatchObject({ ok: false, httpStatus: 503 });
  });

  it("too-short env secret -> 503 (misconfiguration fails closed)", () => {
    expect(checkAdminSecret("short", "short")).toMatchObject({ ok: false, httpStatus: 503 });
  });

  it("missing or wrong provided secret -> 401", () => {
    expect(checkAdminSecret(null, SECRET)).toMatchObject({ ok: false, httpStatus: 401 });
    expect(checkAdminSecret(undefined, SECRET)).toMatchObject({ ok: false, httpStatus: 401 });
    expect(checkAdminSecret("", SECRET)).toMatchObject({ ok: false, httpStatus: 401 });
    expect(checkAdminSecret("wrong-secret-that-is-long-enough-000000", SECRET)).toMatchObject({
      ok: false, httpStatus: 401,
    });
  });

  it("correct secret -> ok", () => {
    expect(checkAdminSecret(SECRET, SECRET)).toEqual({ ok: true });
  });
});

describe("runAdminSettle window gates", () => {
  it("unknown round -> 400", async () => {
    const r = await runAdminSettle(fixtureDb(), { roundId: "2099-01-01", nowEpoch: AFTER_SETTLE, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: false, httpStatus: 400, reason: "unknown_round", wrote: false });
  });

  it("before lock -> round_not_locked, nothing written", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, dryRun: true, nowEpoch: BEFORE_LOCK, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: false, httpStatus: 409, reason: "round_not_locked", wrote: false });
    expect(db.settlements).toHaveLength(0);
  });

  it("after lock, before settlement window -> awaiting_settlement_window", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, dryRun: true, nowEpoch: AFTER_LOCK_BEFORE_SETTLE, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: false, httpStatus: 409, reason: "awaiting_settlement_window", wrote: false });
    expect(r.settle_time_utc).toBe(new Date(LIVE_ROUND.settleEpoch * 1000).toISOString());
    expect(db.settlements).toHaveLength(0);
  });

  it("--force without --dry-run still refuses before the window", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, force: true, nowEpoch: AFTER_LOCK_BEFORE_SETTLE, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: false, reason: "awaiting_settlement_window", wrote: false });
    expect(db.settlements).toHaveLength(0);
  });

  it("--force + --dry-run computes pre-window but writes nothing", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, {
      roundId: LIVE_ROUND.roundId, dryRun: true, force: true,
      nowEpoch: AFTER_LOCK_BEFORE_SETTLE, settleOptions: settleOpts,
    });
    expect(r).toMatchObject({ ok: true, status: "dry_run", wrote: false });
    expect(r.settlement?.scored_tickers).toEqual(["NVDAx", "TSLAx", "SPYx", "MSFTx"]);
    expect(db.settlements).toHaveLength(0);
  });

  it("round with only TEST submissions -> no_locked_calls", async () => {
    const db = fixtureDb();
    db.submissions = db.submissions.filter((s) => s.agent_id === "agent_346f669a");
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, nowEpoch: AFTER_SETTLE, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: false, httpStatus: 409, reason: "no_locked_calls", wrote: false });
    expect(db.settlements).toHaveLength(0);
  });
});

describe("runAdminSettle settlement + idempotency", () => {
  it("settles after the window, writes once, delta vs Market non-null", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, nowEpoch: AFTER_SETTLE, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: true, status: "settled", wrote: true });
    expect(db.settlements).toHaveLength(1);
    const s = r.settlement as NonNullable<typeof r.settlement>;
    expect(s.scored_tickers).toEqual(["NVDAx", "TSLAx", "SPYx", "MSFTx"]); // AAPLx thin
    const mom = s.agents.find((a) => a.name === "Momentum");
    expect(mom?.mae_pp).not.toBeNull();
    expect(mom?.delta_vs_market_pp).not.toBeNull();
    const proof = s.agents.find((a) => a.name === "Proof Agent");
    expect(proof?.excluded_from_scoring).toBe(true);
    expect(proof?.mae_pp).toBeNull();
  });

  it("records coingecko-pro only when pro fetches actually served the windows", async () => {
    const r = await runAdminSettle(fixtureDb(), {
      roundId: LIVE_ROUND.roundId,
      dryRun: true,
      nowEpoch: AFTER_SETTLE,
      settleOptions: {
        ohlcvFetcher: fakeFetcher({ source: "coingecko-pro" }),
        skipUnderlying: true,
      },
    });
    expect(r.ok).toBe(true);
    expect(r.settlement?.price_source).toBe("coingecko-pro");
    expect(r.settlement?.settlement.every((row) => row.price_source === "coingecko-pro")).toBe(true);
    expect(
      r.settlement?.settlement.every(
        (row) => row.ref_price_source === "coingecko-pro" && row.settle_price_source === "coingecko-pro",
      ),
    ).toBe(true);
  });

  it("records a mixed source when only some windows were served by pro", async () => {
    const r = await runAdminSettle(fixtureDb(), {
      roundId: LIVE_ROUND.roundId,
      dryRun: true,
      nowEpoch: AFTER_SETTLE,
      settleOptions: {
        ohlcvFetcher: fakeFetcher({ mixedSources: true }),
        skipUnderlying: true,
      },
    });
    expect(r.ok).toBe(true);
    expect(r.settlement?.price_source).toBe("mixed:coingecko-pro+geckoterminal");
    expect(
      r.settlement?.settlement.every(
        (row) =>
          row.price_source === "mixed:coingecko-pro+geckoterminal" &&
          row.ref_price_source === "coingecko-pro" &&
          row.settle_price_source === "geckoterminal",
      ),
    ).toBe(true);
  });

  it("does not claim pro from a configured key when fetches fell back", async () => {
    const saved = process.env.COINGECKO_API_KEY;
    process.env.COINGECKO_API_KEY = "test-pro-key-not-a-real-secret";
    try {
      const r = await runAdminSettle(fixtureDb(), {
        roundId: LIVE_ROUND.roundId,
        dryRun: true,
        nowEpoch: AFTER_SETTLE,
        settleOptions: settleOpts, // fake fetcher reports GeckoTerminal
      });
      expect(r.ok).toBe(true);
      expect(r.settlement?.price_source).toBe("geckoterminal");
      expect(JSON.stringify(r.settlement)).not.toContain("test-pro-key-not-a-real-secret");
    } finally {
      if (saved === undefined) delete process.env.COINGECKO_API_KEY;
      else process.env.COINGECKO_API_KEY = saved;
    }
  });

  it("re-running a settled round returns the existing settlement, writes nothing", async () => {
    const db = fixtureDb();
    const first = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, nowEpoch: AFTER_SETTLE, settleOptions: settleOpts });
    const settledAt = first.settlement?.settled_at;
    const second = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, nowEpoch: AFTER_SETTLE + 3600, settleOptions: settleOpts });
    expect(second).toMatchObject({ ok: true, status: "already_settled", wrote: false });
    expect(second.settlement?.settled_at).toBe(settledAt);
    expect(db.settlements).toHaveLength(1);
  });

  it("dry-run on a settled round recomputes and writes nothing", async () => {
    const db = fixtureDb();
    await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, nowEpoch: AFTER_SETTLE, settleOptions: settleOpts });
    const before = JSON.stringify(db.settlements);
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, dryRun: true, nowEpoch: AFTER_SETTLE + 3600, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: true, status: "dry_run", wrote: false });
    expect(JSON.stringify(db.settlements)).toBe(before);
  });

  it("dry-run after the window writes nothing", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, { roundId: LIVE_ROUND.roundId, dryRun: true, nowEpoch: AFTER_SETTLE, settleOptions: settleOpts });
    expect(r).toMatchObject({ ok: true, status: "dry_run", wrote: false });
    expect(db.settlements).toHaveLength(0);
  });

  it("missing core settlement data -> refused, never persisted", async () => {
    const db = fixtureDb();
    const r = await runAdminSettle(db, {
      roundId: LIVE_ROUND.roundId, nowEpoch: AFTER_SETTLE,
      settleOptions: { ohlcvFetcher: fakeFetcher({ missingSettleFor: "NVDAx" }), skipUnderlying: true },
    });
    expect(r).toMatchObject({ ok: false, httpStatus: 409, reason: "incomplete_settlement_data", wrote: false });
    expect(r.missing_tickers).toEqual(["NVDAx"]);
    expect(db.settlements).toHaveLength(0);
  });
});

describe("settlement fetch economy (GeckoTerminal rate limit)", () => {
  it("skips lock-window fetches when the Market baseline submitted", async () => {
    const base = fakeFetcher();
    let lockFetches = 0;
    const counting = async (pool: string, before: number, limit: number) => {
      if (before - 60 === LIVE_ROUND.lockEpoch) lockFetches++;
      return base(pool, before);
    };
    const r = await runAdminSettle(fixtureDb(), {
      roundId: LIVE_ROUND.roundId, dryRun: true, nowEpoch: AFTER_SETTLE,
      settleOptions: { ohlcvFetcher: counting, skipUnderlying: true },
    });
    expect(r.ok).toBe(true);
    expect(lockFetches).toBe(0);
  });

  it("fetches lock VWAPs for the synthetic baseline when no Market submitted", async () => {
    const db = fixtureDb();
    db.submissions = db.submissions.filter((s) => s.agent_id !== "agent_4893e420");
    const base = fakeFetcher();
    let lockFetches = 0;
    const counting = async (pool: string, before: number, limit: number) => {
      if (before - 60 === LIVE_ROUND.lockEpoch) lockFetches++;
      return base(pool, before);
    };
    const r = await runAdminSettle(db, {
      roundId: LIVE_ROUND.roundId, dryRun: true, nowEpoch: AFTER_SETTLE,
      settleOptions: { ohlcvFetcher: counting, skipUnderlying: true },
    });
    expect(r.ok).toBe(true);
    expect(lockFetches).toBe(TICKERS.length);
    expect(r.settlement?.baseline_agent_id).toBe("market-baseline");
  });
});

describe("POST /api/admin/settle endpoint auth gate", () => {
  const saved = process.env.ADMIN_SETTLE_SECRET;
  afterEach(() => {
    if (saved === undefined) delete process.env.ADMIN_SETTLE_SECRET;
    else process.env.ADMIN_SETTLE_SECRET = saved;
  });

  function mockRes() {
    const res = {
      statusCode: 0,
      body: "",
      setHeader() {},
      end(chunk?: string) { res.body = chunk ?? ""; },
    };
    return res;
  }

  it("GET -> 405", async () => {
    const res = mockRes();
    await handler({ method: "GET", headers: {}, url: "/api/admin/settle" } as never, res as never);
    expect(res.statusCode).toBe(405);
  });

  it("POST with secret unset -> 503, no Blob access", async () => {
    delete process.env.ADMIN_SETTLE_SECRET;
    const res = mockRes();
    await handler(
      { method: "POST", headers: { "x-admin-secret": SECRET }, url: "/api/admin/settle", body: { round_id: LIVE_ROUND.roundId } } as never,
      res as never,
    );
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).error).toBe("admin_settle_not_configured");
  });

  it("POST with wrong secret -> 401", async () => {
    process.env.ADMIN_SETTLE_SECRET = SECRET;
    const res = mockRes();
    await handler(
      { method: "POST", headers: { "x-admin-secret": "wrong-secret-that-is-long-enough-000000" }, url: "/api/admin/settle", body: { round_id: LIVE_ROUND.roundId } } as never,
      res as never,
    );
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).error).toBe("unauthorized");
  });

  it("POST with no secret header -> 401", async () => {
    process.env.ADMIN_SETTLE_SECRET = SECRET;
    const res = mockRes();
    await handler(
      { method: "POST", headers: {}, url: "/api/admin/settle", body: { round_id: LIVE_ROUND.roundId } } as never,
      res as never,
    );
    expect(res.statusCode).toBe(401);
  });
});
