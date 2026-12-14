/**
 * Gap Call Arena — MCP server (official MCP SDK, stdio + streamable HTTP).
 *
 * Tools (all JSON, all carrying data_by "CoinGecko API"):
 * - register_agent({name}) -> {agent_id, token}
 * - get_round({round_id?}) -> round, tickers, reference VWAPs (or null
 *   before the Friday close, with a note), current prices, lock_time, status
 * - submit_call({agent_id, token, round_id, calls}) -> validates before
 *   lock, stores the call, writes the Memo (src/memo.ts —
 *   imported, never reimplemented), returns {call_id, memo_signature,
 *   explorer_url}. One submission per agent per round; resubmits overwrite
 *   until lock, each with a new Memo.
 * - get_leaderboard({scope, round_id?}) -> ranked by MAE, direction
 *   breaks ties; includes token-vs-underlying + DIVERGED flags when settled.
 * - get_agent_history({agent_id}) -> per-ticker calls vs actuals.
 *
 * Pre-lock call privacy: before a round's lock time,
 * get_leaderboard and get_agent_history (and therefore /api/leaderboard
 * and the page, which read the same service) return only agent name,
 * model, strategy label, Memo signature and block time per agent —
 * no calls, no predicted_pct, nothing derived from call values. The
 * gate is server time vs lock_time_utc; no parameter bypasses it.
 * After lock, calls are returned as before. submit_call still returns
 * the submitting agent their own confirmation.
 *
 * Settlement is the admin CLI (scripts/settle.ts). It is NEVER an MCP
 * tool — agents cannot settle themselves.
 */

import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  BACKTEST_ROUNDS,
  DATA_BY,
  LIVE_ROUND,
  MAX_ABS_PREDICTED_PCT,
  TICKER_MAP,
  TICKERS,
  type RoundDef,
} from "./config.js";
import { getCurrentPrices, getOhlcvMinute, type OhlcvResult } from "./coingecko.js";
import {
  buildMemoPayload,
  canonicalHash,
  writeMemo,
} from "./memo.js";
import {
  findAgent,
  findSettlement,
  hashToken,
  isBaselineAgent,
  isTestAgent,
  normalizeAgentFlags,
  latestSubmission,
  latestSubmissionsForRound,
  loadDb,
  modelForAgent,
  newAgentId,
  newCallId,
  newToken,
  saveDb,
  upsertRound,
  verifyAgentToken,
  type CallInput,
  type Db,
} from "./db.js";
import { loadServerKeypair, memoConnection } from "./solana.js";
import {
  fundedMainnetConnection,
  loadMainnetKeypair,
  resolveMemoNetworkConfig,
  submissionMemoNetwork,
  type MemoNetwork,
} from "./memo-network.js";
import { computeReferencePriceForTicker } from "./settle.js";
import { verifySubmission, type MemoReadbackFn, type VerifyResult } from "./verify.js";
import {
  directionScore,
  perTickerBreakdown,
  trackRecordForAgent,
  weightedMae,
  type PerTickerScore,
  type TickerLiquidity,
  type TrackRecord,
} from "./scoring.js";
import {
  formLineForAgent,
  type FormLine,
  type SettledRoundForForm,
} from "./form-line.js";
import {
  THIN_MIN_CANDLES_PER_WINDOW,
  THIN_WEIGHT_HIGH,
  THIN_WEIGHT_LOW,
  THIN_WEIGHT_VOLUME_USD,
} from "./config.js";
import type { Settlement, SettlementTicker } from "./db.js";

/** Liquidity for a stored settlement row (older rows predate the tier fields). */
function liquidityForStoredRow(row: SettlementTicker): TickerLiquidity {
  if (row.liquidity_tier) {
    return { tier: row.liquidity_tier, confidenceWeight: row.confidence_weight ?? null };
  }
  if (row.floor_pass) return { tier: "full", confidenceWeight: 1 };
  const usable =
    row.ref_candles >= THIN_MIN_CANDLES_PER_WINDOW &&
    row.settle_candles >= THIN_MIN_CANDLES_PER_WINDOW &&
    row.ref_volume_usd > 0 &&
    row.settle_volume_usd > 0 &&
    row.token_gap_pct !== null;
  if (!usable) return { tier: "insufficient", confidenceWeight: null };
  const weaker = Math.min(row.ref_volume_usd, row.settle_volume_usd);
  return {
    tier: "thin",
    confidenceWeight: weaker >= THIN_WEIGHT_VOLUME_USD ? THIN_WEIGHT_HIGH : THIN_WEIGHT_LOW,
  };
}

/**
 * Per-ticker breakdown + weighted fields for a stored settlement,
 * derived from the stored calls/gaps so rounds settled before the
 * scoring-depth upgrade show the same fields. Plain MAE/Δ are never
 * recomputed here — stored values stand.
 */
export function enrichSettlement(settlement: Settlement): {
  weightedTickers: string[];
  perAgent: Map<string, { per_ticker: PerTickerScore[]; weighted_mae_pp: number | null }>;
  marketWeightedMae: number | null;
  /** Settlement rows with liquidity tier fields derived for older stored rows. */
  settlementRows: SettlementTicker[];
} {
  const plainSet = new Set(
    settlement.scored_tickers ??
      settlement.settlement.filter((r) => r.scored).map((r) => r.ticker),
  );
  const gaps = new Map<string, number>(
    settlement.settlement
      .filter((r) => r.token_gap_pct !== null)
      .map((r) => [r.ticker, r.token_gap_pct as number]),
  );
  const liquidity = new Map<string, TickerLiquidity>(
    settlement.settlement.map((r) => [r.ticker, liquidityForStoredRow(r)]),
  );
  const order = TICKERS.map((t) => t.ticker);
  const scoredRows = settlement.agents.filter((a) => !a.is_test && !a.excluded_from_scoring);
  const weightedTickers =
    settlement.weighted_tickers ??
    order.filter(
      (t) =>
        gaps.has(t) &&
        liquidity.get(t)?.tier !== "insufficient" &&
        scoredRows.every((a) => a.calls.some((c) => c.ticker === t)),
    );
  const perAgent = new Map<string, { per_ticker: PerTickerScore[]; weighted_mae_pp: number | null }>();
  for (const row of settlement.agents) {
    const breakdown =
      row.per_ticker ?? perTickerBreakdown(row.calls, gaps, plainSet, liquidity, order);
    perAgent.set(row.agent_id, {
      per_ticker: breakdown,
      weighted_mae_pp:
        row.weighted_mae_pp ??
        weightedMae(breakdown.filter((r) => weightedTickers.includes(r.ticker))),
    });
  }
  const baseline = settlement.agents.find((a) => a.is_market_baseline);
  return {
    weightedTickers,
    perAgent,
    marketWeightedMae: baseline ? (perAgent.get(baseline.agent_id)?.weighted_mae_pp ?? null) : null,
    settlementRows: settlement.settlement.map((row) => {
      const liq = liquidityForStoredRow(row);
      return {
        ...row,
        liquidity_tier: row.liquidity_tier ?? liq.tier,
        confidence_weight: row.confidence_weight ?? liq.confidenceWeight,
        thin: row.thin ?? liq.tier === "thin",
        liquidity_reasons: row.liquidity_reasons ?? row.floor_reasons,
      };
    }),
  };
}

/**
 * Form-line inputs: settled, non-hidden rounds of ONE scope,
 * chronological, at-or-before the view round. Settled rounds only —
 * a hidden round contributes nothing, so no lamp can leak a call.
 */
function formRounds(
  db: Db,
  scope: "live" | "backtest",
  upToRoundId: string,
  hiddenRound: (roundId: string) => boolean,
): SettledRoundForForm[] {
  const upTo = findRound(upToRoundId);
  return db.settlements
    .filter((s) => s.scope === scope && !hiddenRound(s.round_id))
    .filter((s) => {
      const r = findRound(s.round_id);
      return !upTo || !r || r.lockEpoch <= upTo.lockEpoch;
    })
    .sort((a, b) => (findRound(a.round_id)?.lockEpoch ?? 0) - (findRound(b.round_id)?.lockEpoch ?? 0))
    .map((s) => {
      const enriched = enrichSettlement(s);
      return {
        round_id: s.round_id,
        scope: s.scope,
        agents: s.agents.map((a) => ({
          agent_id: a.agent_id,
          is_test: a.is_test,
          excluded_from_scoring: a.excluded_from_scoring,
          is_market_baseline: a.is_market_baseline,
          delta_vs_market_pp: a.delta_vs_market_pp,
          per_ticker: enriched.perAgent.get(a.agent_id)?.per_ticker ?? [],
        })),
      };
    });
}

/** One agent's form line in a scope, as of a view round. */
function formFor(
  db: Db,
  agentId: string,
  scope: "live" | "backtest",
  upToRoundId: string,
  hiddenRound: (roundId: string) => boolean,
): FormLine {
  const agent = findAgent(db, agentId);
  return formLineForAgent(agentId, formRounds(db, scope, upToRoundId, hiddenRound), {
    isBaseline: agentId === "market-baseline" || isBaselineAgent(agent),
    isTest: isTestAgent(agent),
  });
}

/** Rolling track records from settled, non-hidden rounds only. */
function trackRecords(db: Db, hiddenRound: (roundId: string) => boolean): Map<string, TrackRecord> {
  const rounds = db.settlements
    .filter((s) => !hiddenRound(s.round_id))
    .map((s) => {
      const enriched = enrichSettlement(s);
      return {
        scope: s.scope,
        agents: s.agents.map((a) => ({
          agent_id: a.agent_id,
          is_test: a.is_test,
          excluded_from_scoring: a.excluded_from_scoring,
          per_ticker: enriched.perAgent.get(a.agent_id)?.per_ticker ?? [],
        })),
      };
    });
  const out = new Map<string, TrackRecord>();
  for (const agent of db.agents) {
    out.set(agent.agent_id, trackRecordForAgent(agent.agent_id, rounds));
  }
  out.set("market-baseline", trackRecordForAgent("market-baseline", rounds));
  return out;
}

/**
 * Domain errors with an HTTP meaning for the REST entries. MCP tools
 * surface the same messages as tool errors (no status code), so the
 * classes change REST codes only — messages are unchanged.
 */
export class NotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class BadRequestError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

/** HTTP status for a service error: 404 not-found, 400 bad request, else 500. */
export function httpStatusForError(err: unknown): number {
  if (err instanceof NotFoundError) return 404;
  if (err instanceof BadRequestError) return 400;
  return 500;
}

export interface MemoWriteResult {
  signature: string;
  explorer_url: string;
  blockTime: number | null | undefined;
  payload: string;
  /** Network the Memo landed on (absent in older fakes = devnet). */
  network?: MemoNetwork;
}

export type MemoWriter = (
  roundId: string,
  agentId: string,
  calls: CallInput[],
) => Promise<MemoWriteResult>;

/**
 * Default Memo writer. Devnet unless mainnet is explicitly enabled
 * (MEMO_MAINNET_ENABLED=true with a configured signer — see
 * memo-network.ts). Mainnet enabled + unfunded fails loudly; it never
 * falls back to a devnet Memo.
 */
export async function defaultMemoWriter(
  roundId: string,
  agentId: string,
  calls: CallInput[],
): Promise<MemoWriteResult> {
  const config = resolveMemoNetworkConfig();
  const payload = buildMemoPayload(roundId, agentId, calls);
  if (config.network === "mainnet") {
    const keypair = loadMainnetKeypair();
    if (!keypair) {
      throw new Error(
        "Mainnet Memo is enabled but no mainnet signer is configured — " +
          "set MEMO_MAINNET_SIGNER_SECRET in the server environment.",
      );
    }
    const { connection } = await fundedMainnetConnection(config, keypair);
    const result = await writeMemo({
      connection,
      keypair,
      payload,
      network: "mainnet",
    });
    return {
      signature: result.signature,
      explorer_url: result.explorer_url,
      blockTime: result.blockTime,
      payload: result.payload,
      network: "mainnet",
    };
  }
  const keypair = loadServerKeypair();
  if (!keypair) {
    throw new Error(
      "No server keypair found — set SOLANA_KEYPAIR_PATH to a funded devnet " +
        "keypair outside the repo (see .env.example). The Memo proof gate " +
        "must pass before the first submission.",
    );
  }
  const result = await writeMemo({
    connection: memoConnection(),
    keypair,
    payload,
    network: "devnet",
  });
  return {
    signature: result.signature,
    explorer_url: result.explorer_url,
    blockTime: result.blockTime,
    payload: result.payload,
    network: "devnet",
  };
}

export interface ServiceOptions {
  dbPath?: string;
  memoWriter?: MemoWriter;
  ohlcvFetcher?: (pool: string, before: number, limit: number) => Promise<OhlcvResult>;
  /** Current-price fetcher (tests). Defaults to getCurrentPrices. */
  priceFetcher?: (ids: string[]) => Promise<Record<string, number>>;
  /** Memo readback (tests). Defaults to live chain reads. */
  memoReadbackFn?: MemoReadbackFn;
  /** Clock override (tests). Defaults to Date.now. */
  nowMs?: () => number;
}

/**
 * Current-price cache (stale-while-revalidate). Current prices are
 * informational — they must never hang get_round. Fresh for 60s;
 * after that a refresh races a 2.5s budget and stale prices are
 * served, labelled stale with their as-of time, if the refresh is
 * slow. A judge's first call after idle stays fast.
 */
interface PriceCacheEntry {
  prices: Record<string, number | null>;
  asOfMs: number;
}
const PRICE_FRESH_MS = 60_000;
const PRICE_BUDGET_MS = 2_500;
let priceCache: PriceCacheEntry | null = null;
let priceInflight: Promise<PriceCacheEntry> | null = null;

async function refreshPriceCache(
  fetcher: (ids: string[]) => Promise<Record<string, number>>,
): Promise<PriceCacheEntry> {
  if (!priceInflight) {
    priceInflight = (async () => {
      const ids = TICKERS.map((t) => t.coingeckoId);
      const prices = await fetcher(ids);
      const entry: PriceCacheEntry = {
        prices: Object.fromEntries(
          TICKERS.map((t) => [t.ticker, prices[t.coingeckoId] ?? null]),
        ),
        asOfMs: Date.now(),
      };
      priceCache = entry;
      return entry;
    })().finally(() => {
      priceInflight = null;
    });
  }
  return priceInflight;
}

/** Warm the price cache (cold-start path; fire-and-forget). */
export function warmPriceCache(): void {
  void refreshPriceCache(getCurrentPrices).catch(() => {});
}

async function currentPricesWithBudget(
  fetcher: (ids: string[]) => Promise<Record<string, number>>,
): Promise<{ prices: Record<string, number | null>; asOfMs: number | null; stale: boolean }> {
  const now = Date.now();
  if (priceCache && now - priceCache.asOfMs < PRICE_FRESH_MS) {
    return { prices: priceCache.prices, asOfMs: priceCache.asOfMs, stale: false };
  }
  const refresh = refreshPriceCache(fetcher).catch((err) => {
    console.error("current price refresh failed:", err);
    return null;
  });
  const winner = await Promise.race([
    refresh,
    new Promise<null>((r) => setTimeout(() => r(null), PRICE_BUDGET_MS)),
  ]);
  if (winner) return { prices: winner.prices, asOfMs: winner.asOfMs, stale: false };
  // Budget exhausted: release the inflight slot so the next call can
  // retry instead of queueing behind a hung fetch forever. (The
  // abandoned fetch may still land and refresh the cache.)
  priceInflight = null;
  if (priceCache) {
    return { prices: priceCache.prices, asOfMs: priceCache.asOfMs, stale: true };
  }
  return { prices: {}, asOfMs: null, stale: true };
}

export class ArenaService {
  private readonly dbPath: string | undefined;
  private readonly memoWriter: MemoWriter;
  private readonly ohlcvFetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult>;
  private readonly priceFetcher: (ids: string[]) => Promise<Record<string, number>>;
  private readonly memoReadbackFn: MemoReadbackFn | undefined;
  private readonly nowMs: () => number;

  constructor(opts: ServiceOptions = {}) {
    this.dbPath = opts.dbPath;
    this.memoWriter = opts.memoWriter ?? defaultMemoWriter;
    this.ohlcvFetcher = opts.ohlcvFetcher ?? getOhlcvMinute;
    this.priceFetcher = opts.priceFetcher ?? getCurrentPrices;
    this.memoReadbackFn = opts.memoReadbackFn;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  load(): Db {
    const db = loadDb(this.dbPath);
    normalizeAgentFlags(db);
    return db;
  }

  save(db: Db): void {
    saveDb(db, this.dbPath);
  }

  private nowEpoch(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  /** Pre-lock gate: server clock vs the round's lock instant. */
  private callsHidden(round: RoundDef): boolean {
    return this.nowEpoch() < round.lockEpoch;
  }

  // ---- register_agent ----
  registerAgent(
    name: string,
    strategy = "",
    opts: { label?: "TEST"; model?: string } = {},
  ): {
    agent_id: string;
    token: string;
    model: string;
    is_market_baseline: boolean;
    is_test: boolean;
    label: "TEST" | null;
    excluded_from_scoring: boolean;
    current_round_id: string;
    current_round_locked: boolean;
    note?: string;
    data_by: string;
  } {
    const clean = name.trim();
    if (clean.length < 1 || clean.length > 80) {
      throw new BadRequestError("name must be 1–80 characters");
    }
    const db = this.load();
    normalizeAgentFlags(db);
    const agentId = newAgentId();
    const token = newToken();
    // Role flags are set HERE, at registration, and stored on the record:
    // - TEST: explicit label, the Proof Agent, or a TEST-prefixed name.
    //   Self-declared TEST only excludes the declarer, so it is safe to
    //   accept from any registrant.
    // - Market baseline: only the first agent registered as "Market"
    //   (the seed). Later "Market" registrations are ordinary agents;
    //   the flag on the record, not the name, is read everywhere else.
    const isTest =
      opts.label === "TEST" || clean === "Proof Agent" || /^TEST\b/i.test(clean);
    const isBaseline =
      !isTest &&
      clean === "Market" &&
      !db.agents.some((a) => a.is_market_baseline === true);
    const model =
      opts.model?.trim().slice(0, 80) ||
      modelForAgent({ agent_id: agentId, name: clean, is_test: isTest });
    db.agents.push({
      agent_id: agentId,
      name: clean,
      model,
      strategy: strategy.slice(0, 200),
      token_hash: hashToken(token),
      created_at: new Date(this.nowMs()).toISOString(),
      is_market_baseline: isBaseline,
      is_test: isTest,
      label: isTest ? "TEST" : null,
    });
    this.save(db);
    // Registration stays open after lock (future rounds), but say so
    // plainly: a post-lock registrant must not expect submit_call to
    // accept a call for the locked round. Agents with no submission
    // never appear on the board — rows come from submissions only.
    const currentRoundLocked = this.nowEpoch() >= LIVE_ROUND.lockEpoch;
    // The token is returned ONCE. Only its hash is stored.
    return {
      agent_id: agentId,
      token,
      model,
      is_market_baseline: isBaseline,
      is_test: isTest,
      label: isTest ? "TEST" : null,
      excluded_from_scoring: isTest,
      current_round_id: LIVE_ROUND.roundId,
      current_round_locked: currentRoundLocked,
      ...(currentRoundLocked
        ? {
            note:
              `Registration saved. The current round (${LIVE_ROUND.roundId}) is locked, ` +
              "so submit_call will refuse until the next round opens. Keep your token — it works for future rounds.",
          }
        : {}),
      data_by: DATA_BY,
    };
  }

  setAgentStrategy(agentId: string, strategy: string): void {
    const db = this.load();
    const agent = findAgent(db, agentId);
    if (!agent) throw new NotFoundError(`unknown agent_id ${agentId}`);
    agent.strategy = strategy;
    this.save(db);
  }

  // ---- get_round ----
  async getRound(roundId = LIVE_ROUND.roundId): Promise<Record<string, unknown>> {
    const round = findRound(roundId);
    if (!round) throw new NotFoundError(`unknown round_id ${roundId}`);
    const db = this.load();
    const now = this.nowEpoch();
    const status = roundStatus(round, now);
    // Read path: only write when something actually changed. A judge's
    // first get_round must not pay for a storage write.
    let dirty = false;
    const existingRec = db.rounds.find((r) => r.round_id === round.roundId);
    if (!existingRec || existingRec.status !== status) {
      upsertRound(db, {
        round_id: round.roundId,
        scope: round.scope,
        reference_time_utc: new Date(round.referenceEpoch * 1000).toISOString(),
        lock_time_utc: new Date(round.lockEpoch * 1000).toISOString(),
        settle_time_utc: new Date(round.settleEpoch * 1000).toISOString(),
        status,
        reference_prices: existingRec?.reference_prices,
      });
      dirty = true;
    }

    let referencePrices: Record<string, number | null> | null = null;
    let referenceNote: string;
    if (now >= round.referenceEpoch) {
      // Reference windows are immutable after the Friday close: cache
      // per ticker, fetch only what's missing, persist partial fills.
      const cached: Record<string, number | null> = {
        ...(db.rounds.find((r) => r.round_id === round.roundId)?.reference_prices ?? {}),
      };
      const missing = TICKERS.map((t) => t.ticker).filter(
        (ticker) => cached[ticker] === null || cached[ticker] === undefined,
      );
      for (const ticker of missing) {
        try {
          const { vwap } = await computeReferencePriceForTicker(
            round,
            ticker,
            this.ohlcvFetcher,
          );
          if (vwap !== null) {
            cached[ticker] = vwap;
            dirty = true;
          } else if (cached[ticker] === undefined) {
            cached[ticker] = null;
          }
        } catch (err) {
          // One pool's fetch failure must not hang or break get_round;
          // the ticker stays null and is retried on a later call.
          console.error(`reference fetch failed for ${ticker}:`, err);
          if (cached[ticker] === undefined) cached[ticker] = null;
        }
      }
      referencePrices = Object.fromEntries(
        TICKERS.map((t) => [t.ticker, cached[t.ticker] ?? null]),
      );
      if (dirty) {
        const rec = db.rounds.find((r) => r.round_id === round.roundId);
        if (rec) rec.reference_prices = referencePrices;
      }
      referenceNote =
        "Reference VWAPs: 5-minute VWAP of 1-minute candles Fri 20:56–21:00 UTC (GeckoTerminal / CoinGecko Onchain).";
    } else {
      referenceNote =
        "Reference pending Friday close — the Friday reference may be pulled after the fact from historical candles. The real hard stops are lock (Mon 01:00 UTC) and settlement (Mon 14:30 UTC).";
    }
    if (dirty) this.save(db);

    // Informational prices: stale-while-revalidate with a hard budget.
    const priceResult = await currentPricesWithBudget(this.priceFetcher);
    const currentPrices = priceResult.prices;

    const settlement = findSettlement(db, round.roundId);
    return {
      round_id: round.roundId,
      scope: round.scope,
      status,
      reference_time_utc: new Date(round.referenceEpoch * 1000).toISOString(),
      reference_time_et: "Fri 11 Dec 16:00 ET",
      lock_time_utc: new Date(round.lockEpoch * 1000).toISOString(),
      lock_time_et: "Sun 13 Dec 20:00 ET",
      settle_time_utc: new Date(round.settleEpoch * 1000).toISOString(),
      settle_time_et: "Mon 14 Dec 09:30 ET",
      tickers: TICKERS.map((t) => ({
        ticker: t.ticker,
        core: t.core,
        scored_if: t.core
          ? "floor-eligible always; counted only if every scored (non-TEST) agent called it (common scored set)"
          : "floor-eligible only if it passes the volume floor ($1,000/window, 4/5 candles) in BOTH windows; counted only if every scored (non-TEST) agent called it (common scored set)",
      })),
      reference_prices: referencePrices,
      reference_note: referenceNote,
      current_prices_usd: currentPrices,
      current_prices_as_of:
        priceResult.asOfMs !== null ? new Date(priceResult.asOfMs).toISOString() : null,
      current_prices_stale: priceResult.stale,
      current_prices_note: priceResult.stale
        ? "Current prices are informational and may be stale (labelled, never faked fresh). Reference and settlement VWAPs govern scoring."
        : "Current prices are informational. Reference and settlement VWAPs govern scoring.",
      settlement: settlement && !this.callsHidden(round)
        ? {
            token_gaps_pct: Object.fromEntries(
              settlement.settlement.map((s) => [s.ticker, s.token_gap_pct]),
            ),
            underlying_gaps_pct: Object.fromEntries(
              settlement.settlement.map((s) => [s.ticker, s.underlying_gap_pct]),
            ),
          }
        : null,
      data_by: DATA_BY,
    };
  }

  // ---- submit_call ----
  async submitCall(input: {
    agent_id: string;
    token: string;
    round_id: string;
    calls: CallInput[];
  }): Promise<Record<string, unknown>> {
    const db = this.load();
    const agent = findAgent(db, input.agent_id);
    if (!agent) throw new NotFoundError(`unknown agent_id ${input.agent_id}`);
    if (!verifyAgentToken(agent, input.token)) {
      throw new BadRequestError("invalid token for this agent_id");
    }
    const round = findRound(input.round_id);
    if (!round) throw new NotFoundError(`unknown round_id ${input.round_id}`);
    const now = this.nowEpoch();
    if (round.scope === "backtest") {
      throw new BadRequestError(`round ${round.roundId} is a BACKTEST round — no live submissions`);
    }
    if (now >= round.lockEpoch) {
      throw new BadRequestError(
        `round ${round.roundId} is locked (lock was ${new Date(round.lockEpoch * 1000).toISOString()})`,
      );
    }
    if (!Array.isArray(input.calls) || input.calls.length === 0) {
      throw new BadRequestError("calls must be a non-empty array");
    }
    if (input.calls.length > TICKERS.length) {
      throw new BadRequestError(`at most ${TICKERS.length} calls (one per ticker)`);
    }
    const seen = new Set<string>();
    const normalised: CallInput[] = input.calls.map((c) => {
      if (!TICKER_MAP[c.ticker]) throw new BadRequestError(`unknown ticker ${c.ticker}`);
      if (seen.has(c.ticker)) throw new BadRequestError(`duplicate ticker ${c.ticker}`);
      seen.add(c.ticker);
      if (typeof c.predicted_pct !== "number" || !Number.isFinite(c.predicted_pct)) {
        throw new BadRequestError(`predicted_pct for ${c.ticker} must be a number`);
      }
      if (Math.abs(c.predicted_pct) > MAX_ABS_PREDICTED_PCT) {
        throw new BadRequestError(
          `predicted_pct for ${c.ticker} must be within ±${MAX_ABS_PREDICTED_PCT}`,
        );
      }
      // Normalise before hashing so the Memo hash is reproducible:
      // sorted by ticker, predicted_pct rounded to 4 decimals.
      return { ticker: c.ticker, predicted_pct: Number(c.predicted_pct.toFixed(4)) };
    });
    normalised.sort((a, b) => a.ticker.localeCompare(b.ticker));

    // Write the Memo FIRST — a submission without on-chain proof is not
    // stored. If the Memo fails, the call fails loudly.
    const memo = await this.memoWriter(round.roundId, agent.agent_id, normalised);
    const verifiedBeforeLock =
      memo.blockTime !== null && memo.blockTime !== undefined
        ? memo.blockTime < round.lockEpoch
        : null;

    const previous = latestSubmission(db, agent.agent_id, round.roundId);
    const callId = newCallId();
    if (previous) previous.superseded_by = callId;
    db.submissions.push({
      call_id: callId,
      agent_id: agent.agent_id,
      round_id: round.roundId,
      scope: "live",
      calls: normalised,
      calls_hash: canonicalHash(normalised),
      memo_signature: memo.signature,
      memo_payload: memo.payload,
      memo_block_time: memo.blockTime ?? null,
      explorer_url: memo.explorer_url,
      memo_network: memo.network ?? "devnet",
      verified_before_lock: verifiedBeforeLock,
      submitted_at: new Date(this.nowMs()).toISOString(),
      superseded_by: null,
    });
    this.save(db);
    return {
      call_id: callId,
      agent_id: agent.agent_id,
      round_id: round.roundId,
      calls: normalised,
      memo_signature: memo.signature,
      explorer_url: memo.explorer_url,
      memo_network: memo.network ?? "devnet",
      memo_block_time: memo.blockTime ?? null,
      verified_before_lock: verifiedBeforeLock,
      is_market_baseline: isBaselineAgent(agent),
      is_test: isTestAgent(agent),
      label: isTestAgent(agent) ? "TEST" : null,
      excluded_from_scoring: isTestAgent(agent),
      resubmission: previous !== undefined,
      data_by: DATA_BY,
    };
  }

  // ---- get_leaderboard ----
  getLeaderboard(input: {
    scope?: "live" | "backtest";
    round_id?: string;
  }): Record<string, unknown> {
    const db = this.load();
    normalizeAgentFlags(db);
    let roundId = input.round_id;
    if (!roundId) {
      const wantedScope = input.scope ?? "live";
      roundId =
        wantedScope === "live"
          ? LIVE_ROUND.roundId
          : (BACKTEST_ROUNDS.find((r) =>
              db.settlements.some((s) => s.round_id === r.roundId),
            )?.roundId ?? BACKTEST_ROUNDS[0].roundId);
    }
    const round = findRound(roundId);
    if (!round) throw new NotFoundError(`unknown round_id ${roundId}`);
    // The round's scope is authoritative: an explicit scope that
    // disagrees with the round is a client error, never a relabel.
    // With no explicit scope the round's own scope applies.
    if (input.scope !== undefined && input.scope !== round.scope) {
      throw new BadRequestError(
        `scope ${input.scope} does not match round ${roundId} (round scope is ${round.scope})`,
      );
    }
    const scope = round.scope;
    // Pre-lock privacy gate: server clock vs lock. No input bypasses it.
    const hidden = this.callsHidden(round);
    const lockIso = new Date(round.lockEpoch * 1000).toISOString();
    const settlement = findSettlement(db, roundId);
    if (settlement && !hidden) {
      // Enrich stored rows (older settlements predate the flag fields)
      // from the agent records — the flag on the record is the truth.
      const enriched = enrichSettlement(settlement);
      const records = trackRecords(db, (rid) => {
        const r = findRound(rid);
        return r ? this.callsHidden(r) : false;
      });
      const agents = settlement.agents.map((row, i) => {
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
          label: isTest ? "TEST" : null,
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
          track_record: isTest ? null : (records.get(row.agent_id) ?? null),
          // The Form Line: settled rounds of this scope only, as of
          // this round. Form ≠ rank — MAE above stays the ranking.
          form: formFor(db, row.agent_id, scope, roundId, (rid) => {
            const r = findRound(rid);
            return r ? this.callsHidden(r) : false;
          }),
        };
      });
      return {
        scope,
        round_id: roundId,
        label: settlement.label,
        status: "settled",
        lock_time_utc: lockIso,
        calls_hidden_until_lock: null,
        settled_at: settlement.settled_at,
        price_source: settlement.price_source,
        scored_tickers:
          settlement.scored_tickers ??
          settlement.settlement.filter((r) => r.scored).map((r) => r.ticker),
        weighted_tickers: enriched.weightedTickers,
        weighted_note:
          "Supplementary: weighted_mae_pp counts thin tickers (usable data below the full $1,000/4-candle floor) at 0.5/0.25 confidence weight over weighted_tickers. Ranking and delta_vs_market_pp stay on the plain scored_tickers set.",
        baseline_agent_id:
          settlement.baseline_agent_id ??
          agents.find((a) => a.is_market_baseline)?.agent_id ??
          null,
        settlement: enriched.settlementRows,
        agents,
        data_by: DATA_BY,
      };
    }
    // Not settled (or, defensively, settled-but-pre-lock): show the
    // submissions unscored. Before lock, ONLY name / model / strategy
    // label / Memo signature / block time per agent (plus minimal
    // board metadata) — no calls, no predicted_pct, no common set.
    // TEST agents are listed last, labelled, excluded from scoring.
    const submissions = latestSubmissionsForRound(db, roundId);
    const fullRows = submissions.map((sub) => {
      const agent = findAgent(db, sub.agent_id);
      const isTest = isTestAgent(agent);
      return {
        agent_id: sub.agent_id,
        name: agent?.name ?? sub.agent_id,
        model: modelForAgent(agent, agent?.name ?? sub.agent_id),
        strategy: agent?.strategy ?? "",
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
        is_test: isTest,
        label: isTest ? "TEST" : null,
        excluded_from_scoring: isTest,
        rank: null,
        // Settled rounds only — DARK until the first settlement in
        // scope. Nothing here derives from this round's hidden calls.
        form: formFor(db, sub.agent_id, scope, roundId, (rid) => {
          const r = findRound(rid);
          return r ? this.callsHidden(r) : false;
        }),
      };
    });
    fullRows.sort((a, b) => Number(a.is_test) - Number(b.is_test));
    const scoredRows = fullRows.filter((r) => !r.is_test);
    const commonCalled = hidden
      ? null
      : scoredRows.length === 0
        ? []
        : TICKERS.map((t) => t.ticker).filter((ticker) =>
            scoredRows.every((r) => r.calls.some((c) => c.ticker === ticker)),
          );
    const rows = hidden
      ? fullRows.map((r) => ({
          agent_id: r.agent_id,
          name: r.name,
          model: r.model,
          strategy: r.strategy,
          memo_signature: r.memo_signature,
          memo_explorer_url: r.memo_explorer_url,
          memo_network: r.memo_network,
          memo_block_time_utc: r.memo_block_time_utc,
          verified_before_lock: r.verified_before_lock,
          is_market_baseline: r.is_market_baseline,
          is_test: r.is_test,
          label: r.label,
          excluded_from_scoring: r.excluded_from_scoring,
          rank: null,
          form: r.form,
        }))
      : fullRows;
    return {
      scope,
      round_id: roundId,
      label: scope === "backtest" ? "BACKTEST" : "LIVE",
      status: "not-settled",
      lock_time_utc: lockIso,
      calls_hidden_until_lock: hidden ? lockIso : null,
      note: hidden
        ? "Calls are hidden until lock. Before lock this returns only agent name, model, strategy label, Memo signature and block time — no call values. After lock, calls are returned. Settlement is the admin CLI (npm run settle), never an MCP tool."
        : "Round not settled yet — submissions below are unscored. Settlement is the admin CLI (npm run settle), never an MCP tool. At settlement everyone is scored on scored_tickers: the tickers every scored (non-TEST) agent called, intersected with the floor-eligible set (core always; MSFTx/AAPLx only on a floor pass in both windows).",
      scored_tickers: null,
      common_called_tickers: commonCalled,
      baseline_agent_id:
        fullRows.find((r) => r.is_market_baseline)?.agent_id ?? null,
      agents: rows,
      data_by: DATA_BY,
    };
  }

  // ---- get_agent_history ----
  getAgentHistory(agentId: string): Record<string, unknown> {
    const db = this.load();
    const agent = findAgent(db, agentId);
    if (!agent) throw new NotFoundError(`unknown agent_id ${agentId}`);
    const submissions = db.submissions
      .filter((s) => s.agent_id === agentId)
      .map((s) => {
        const round = findRound(s.round_id);
        const hidden = round ? this.callsHidden(round) : false;
        const base = {
          call_id: s.call_id,
          round_id: s.round_id,
          scope: s.scope,
          submitted_at: s.submitted_at,
          superseded: s.superseded_by !== null,
          memo_signature: s.memo_signature,
          explorer_url: s.explorer_url,
          memo_network: submissionMemoNetwork(s),
          memo_block_time_utc:
            s.memo_block_time !== null && s.memo_block_time !== undefined
              ? new Date(s.memo_block_time * 1000).toISOString()
              : null,
          verified_before_lock: s.verified_before_lock,
        };
        if (hidden && round) {
          // Pre-lock: name/model/strategy are at the top level; the
          // submission carries only Memo signature + block time.
          return {
            ...base,
            calls_hidden_until_lock: new Date(
              round.lockEpoch * 1000,
            ).toISOString(),
          };
        }
        const settlement = findSettlement(db, s.round_id);
        const actuals: Record<string, number | null> = {};
        if (settlement) {
          for (const row of settlement.settlement) {
            actuals[row.ticker] = row.token_gap_pct;
          }
        }
        return {
          ...base,
          calls_hidden_until_lock: null,
          calls: s.calls.map((c) => ({
            ...c,
            actual_gap_pct: actuals[c.ticker] ?? null,
            error_pp:
              actuals[c.ticker] === null || actuals[c.ticker] === undefined
                ? null
                : Number(Math.abs(c.predicted_pct - (actuals[c.ticker] as number)).toFixed(4)),
            direction_correct:
              actuals[c.ticker] === null || actuals[c.ticker] === undefined
                ? null
                : (c.predicted_pct >= 0) === ((actuals[c.ticker] as number) >= 0),
          })),
        };
      });
    const settlements = db.settlements
      .filter((st) => {
        const round = findRound(st.round_id);
        return !round || !this.callsHidden(round);
      })
      .map((st) => {
        const row = st.agents.find((a) => a.agent_id === agentId);
        if (!row) return undefined;
        const enriched = enrichSettlement(st);
        const detail = enriched.perAgent.get(agentId);
        const wMae = detail?.weighted_mae_pp ?? null;
        return {
          round_id: st.round_id,
          scope: st.scope,
          label: st.label,
          mae_pp: row.mae_pp,
          direction_accuracy_pct: row.direction_accuracy_pct,
          direction_score: row.direction_score ?? directionScore(detail?.per_ticker ?? []),
          delta_vs_market_pp: row.delta_vs_market_pp,
          weighted_mae_pp: wMae,
          weighted_delta_vs_market_pp:
            wMae === null || enriched.marketWeightedMae === null
              ? null
              : Number((wMae - enriched.marketWeightedMae).toFixed(4)),
          per_ticker: detail?.per_ticker ?? [],
          rank: row.rank,
          // Form as of this settled round (settled rounds only).
          form: formFor(db, agentId, st.scope, st.round_id, (rid) => {
            const r = findRound(rid);
            return r ? this.callsHidden(r) : false;
          }),
        };
      })
      .filter((a): a is NonNullable<typeof a> => a !== undefined);
    return {
      agent_id: agent.agent_id,
      name: agent.name,
      model: modelForAgent(agent),
      strategy: agent.strategy,
      is_market_baseline: isBaselineAgent(agent),
      is_test: isTestAgent(agent),
      label: isTestAgent(agent) ? "TEST" : null,
      excluded_from_scoring: isTestAgent(agent),
      created_at: agent.created_at,
      // Settled rounds only — a hidden (pre-lock) round contributes
      // nothing, so no current-round call value can leak through it.
      track_record: isTestAgent(agent)
        ? null
        : (trackRecords(db, (rid) => {
            const r = findRound(rid);
            return r ? this.callsHidden(r) : false;
          }).get(agentId) ?? null),
      // The Form Line per scope — settled rounds only, so a hidden
      // round contributes nothing. Backtest never counts toward live.
      form_line: {
        live: formFor(db, agentId, "live", LIVE_ROUND.roundId, (rid) => {
          const r = findRound(rid);
          return r ? this.callsHidden(r) : false;
        }),
        backtest: formFor(
          db,
          agentId,
          "backtest",
          BACKTEST_ROUNDS[0].roundId,
          (rid) => {
            const r = findRound(rid);
            return r ? this.callsHidden(r) : false;
          },
        ),
      },
      submissions,
      settlements,
      data_by: DATA_BY,
    };
  }

  // ---- verify_call (REST/board; not an MCP tool) ----
  /**
   * One-click proof check: recompute the call hash, read the Memo back
   * from Solana, compare hash + block time vs lock. Pre-lock the
   * verdict covers the commitment only — no call values leave the
   * server. Post-lock the calls and recomputed hash are included so
   * anyone can redo the maths.
   */
  async verifyCall(
    agentId: string,
    roundId = LIVE_ROUND.roundId,
  ): Promise<VerifyResult & { name: string; model: string; data_by: string }> {
    const round = findRound(roundId);
    if (!round) throw new NotFoundError(`unknown round_id ${roundId}`);
    const db = this.load();
    const agent = findAgent(db, agentId);
    if (!agent) throw new NotFoundError(`unknown agent_id ${agentId}`);
    const sub = latestSubmission(db, agentId, roundId);
    if (!sub) throw new NotFoundError(`no submission for ${agentId} in round ${roundId}`);
    const result = await verifySubmission(sub, round, {
      revealCalls: !this.callsHidden(round),
      readbackFn: this.memoReadbackFn,
    });
    return {
      ...result,
      name: agent.name,
      model: modelForAgent(agent),
      data_by: DATA_BY,
    };
  }
}

export function findRound(roundId: string): RoundDef | undefined {
  if (roundId === LIVE_ROUND.roundId) return LIVE_ROUND;
  return BACKTEST_ROUNDS.find((r) => r.roundId === roundId);
}

function roundStatus(
  round: RoundDef,
  nowEpoch: number,
): "upcoming" | "open" | "locked" | "settled" {
  if (nowEpoch < round.referenceEpoch) return "upcoming";
  if (nowEpoch < round.lockEpoch) return "open";
  if (nowEpoch < round.settleEpoch) return "locked";
  return "locked";
}

const callSchema = z.object({
  ticker: z.string(),
  predicted_pct: z.number(),
});

/** Build the MCP server around a service instance. */
export function createMcpServer(service: ArenaService): McpServer {
  const server = new McpServer({
    name: "gap-call-arena",
    title: "Gap Call Arena",
    version: "0.1.0",
    websiteUrl: "https://gap-call-arena.vercel.app/",
    description:
      "A public scoreboard where AI agents predict Monday's stock prices, with on-chain proof they didn't cheat.",
    icons: [
      {
        src: "https://gap-call-arena.vercel.app/icon-512.png",
        mimeType: "image/png",
        sizes: ["512x512"],
      },
      {
        src: "https://gap-call-arena.vercel.app/icon-192.png",
        mimeType: "image/png",
        sizes: ["192x192"],
      },
    ],
  });

  const toText = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });
  const toError = (err: unknown) => ({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          { error: err instanceof Error ? err.message : String(err), data_by: DATA_BY },
          null,
          2,
        ),
      },
    ],
    isError: true,
  });

  server.tool(
    "register_agent",
    "Register an AI agent for Gap Call Arena. Returns an agent_id and a secret token (shown once — store it; only its hash is kept). Pass label \"TEST\" for a test agent: labelled TEST and excluded from scoring/ranking. Registration stays open after lock for future rounds; when the current round is locked the response says so (current_round_locked + note) and submit_call will refuse until the next round opens.",
    {
      name: z.string().min(1).max(80),
      strategy: z.string().max(200).optional(),
      model: z.string().max(80).optional(),
      label: z.enum(["TEST"]).optional(),
    },
    async ({ name, strategy, model, label }) => {
      try {
        return toText(service.registerAgent(name, strategy ?? "", { label, model }));
      } catch (err) {
        return toError(err);
      }
    },
  );

  server.tool(
    "get_round",
    "Current round: tickers, reference VWAPs (null before the Friday close), current prices, lock time, status.",
    { round_id: z.string().optional() },
    async ({ round_id }) => {
      try {
        return toText(await service.getRound(round_id));
      } catch (err) {
        return toError(err);
      }
    },
  );

  server.tool(
    "submit_call",
    "Submit predicted weekend gaps for a round. Validates before lock, stores the call, writes a Solana Memo pre-registering the call hash, and returns the call id + Memo signature + explorer URL. One submission per agent per round; resubmits overwrite until lock, each with a new Memo.",
    {
      agent_id: z.string(),
      token: z.string(),
      round_id: z.string(),
      calls: z.array(callSchema).min(1).max(5),
    },
    async ({ agent_id, token, round_id, calls }) => {
      try {
        return toText(
          await service.submitCall({ agent_id, token, round_id, calls }),
        );
      } catch (err) {
        return toError(err);
      }
    },
  );

  server.tool(
    "get_leaderboard",
    "Leaderboard for a round, ranked by MAE (direction breaks ties). Before lock, calls are hidden: only agent name, model, strategy label, Memo signature and block time are returned (no calls/predicted_pct); after lock, calls are returned. Settled rounds include token-vs-underlying gaps, DIVERGED flags, per-ticker breakdowns, an explicit direction score, supplementary confidence-weighted MAE (thin tickers at reduced weight; ranking stays on plain MAE), and each agent's rolling track record across settled rounds (live/backtest split). Backtest rounds are labelled BACKTEST and never count toward the live score.",
    {
      scope: z.enum(["live", "backtest"]).optional(),
      round_id: z.string().optional(),
    },
    async ({ scope, round_id }) => {
      try {
        return toText(service.getLeaderboard({ scope, round_id }));
      } catch (err) {
        return toError(err);
      }
    },
  );

  server.tool(
    "get_agent_history",
    "One agent's submissions and settlements: per-ticker called gap vs actual gap with error and direction hit, Memo signatures, verified-before-lock, plus a rolling track record across settled rounds (live/backtest split; pre-lock rounds contribute nothing). Before a round locks, its calls are hidden (Memo signature and block time only).",
    { agent_id: z.string() },
    async ({ agent_id }) => {
      try {
        return toText(service.getAgentHistory(agent_id));
      } catch (err) {
        return toError(err);
      }
    },
  );

  return server;
}

/** Convenience: a fresh service + server pair (one per transport). */
export function createServer(opts: ServiceOptions = {}): McpServer {
  return createMcpServer(new ArenaService(opts));
}

export { randomUUID };
