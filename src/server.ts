/**
 * Gap Call Arena — MCP server (official MCP SDK, stdio + streamable HTTP).
 *
 * Tools (all JSON, all carrying data_by "CoinGecko API"):
 * - register_agent({name}) -> {agent_id, token}
 * - get_round({round_id?}) -> round, tickers, reference VWAPs (or null
 *   before the Friday close, with a note), current prices, lock_time, status
 * - submit_call({agent_id, token, round_id, calls}) -> validates before
 *   lock, stores the call, writes the Memo (Builder B's src/memo.ts —
 *   imported, never reimplemented), returns {call_id, memo_signature,
 *   explorer_url}. One submission per agent per round; resubmits overwrite
 *   until lock, each with a new Memo.
 * - get_leaderboard({scope, round_id?}) -> ranked by MAE, direction
 *   breaks ties; includes token-vs-underlying + DIVERGED flags when settled.
 * - get_agent_history({agent_id}) -> per-ticker calls vs actuals.
 *
 * Pre-lock call privacy (Esta, 2026-12-12): before a round's lock time,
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
import { computeReferencePrices } from "./settle.js";

export interface MemoWriteResult {
  signature: string;
  explorer_url: string;
  blockTime: number | null | undefined;
  payload: string;
}

export type MemoWriter = (
  roundId: string,
  agentId: string,
  calls: CallInput[],
) => Promise<MemoWriteResult>;

/** Default Memo writer: Builder B's writeMemo over the server keypair. */
export async function defaultMemoWriter(
  roundId: string,
  agentId: string,
  calls: CallInput[],
): Promise<MemoWriteResult> {
  const keypair = loadServerKeypair();
  if (!keypair) {
    throw new Error(
      "No server keypair found — set SOLANA_KEYPAIR_PATH to a funded devnet " +
        "keypair outside the repo (see .env.example). The Memo proof gate " +
        "must pass before the first submission.",
    );
  }
  const payload = buildMemoPayload(roundId, agentId, calls);
  const result = await writeMemo({
    connection: memoConnection(),
    keypair,
    payload,
  });
  return {
    signature: result.signature,
    explorer_url: result.explorer_url,
    blockTime: result.blockTime,
    payload: result.payload,
  };
}

export interface ServiceOptions {
  dbPath?: string;
  memoWriter?: MemoWriter;
  ohlcvFetcher?: (pool: string, before: number, limit: number) => Promise<OhlcvResult>;
  /** Clock override (tests). Defaults to Date.now. */
  nowMs?: () => number;
}

export class ArenaService {
  private readonly dbPath: string | undefined;
  private readonly memoWriter: MemoWriter;
  private readonly ohlcvFetcher: (pool: string, before: number, limit: number) => Promise<OhlcvResult>;
  private readonly nowMs: () => number;

  constructor(opts: ServiceOptions = {}) {
    this.dbPath = opts.dbPath;
    this.memoWriter = opts.memoWriter ?? defaultMemoWriter;
    this.ohlcvFetcher = opts.ohlcvFetcher ?? getOhlcvMinute;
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
    data_by: string;
  } {
    const clean = name.trim();
    if (clean.length < 1 || clean.length > 80) {
      throw new Error("name must be 1–80 characters");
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
    // The token is returned ONCE. Only its hash is stored.
    return {
      agent_id: agentId,
      token,
      model,
      is_market_baseline: isBaseline,
      is_test: isTest,
      label: isTest ? "TEST" : null,
      excluded_from_scoring: isTest,
      data_by: DATA_BY,
    };
  }

  setAgentStrategy(agentId: string, strategy: string): void {
    const db = this.load();
    const agent = findAgent(db, agentId);
    if (!agent) throw new Error(`unknown agent_id ${agentId}`);
    agent.strategy = strategy;
    this.save(db);
  }

  // ---- get_round ----
  async getRound(roundId = LIVE_ROUND.roundId): Promise<Record<string, unknown>> {
    const round = findRound(roundId);
    if (!round) throw new Error(`unknown round_id ${roundId}`);
    const db = this.load();
    const now = this.nowEpoch();
    const status = roundStatus(round, now);
    upsertRound(db, {
      round_id: round.roundId,
      scope: round.scope,
      reference_time_utc: new Date(round.referenceEpoch * 1000).toISOString(),
      lock_time_utc: new Date(round.lockEpoch * 1000).toISOString(),
      settle_time_utc: new Date(round.settleEpoch * 1000).toISOString(),
      status,
    });
    this.save(db);

    let referencePrices: Record<string, number | null> | null = null;
    let referenceNote: string;
    if (now >= round.referenceEpoch) {
      const cached = db.rounds.find((r) => r.round_id === round.roundId)?.reference_prices;
      if (cached && Object.values(cached).every((v) => v !== null)) {
        referencePrices = cached;
      } else {
        const prices = await computeReferencePrices(round, this.ohlcvFetcher);
        referencePrices = Object.fromEntries(
          prices.map((p) => [p.ticker, p.vwap]),
        );
        const rec = db.rounds.find((r) => r.round_id === round.roundId);
        if (rec) rec.reference_prices = referencePrices;
        this.save(db);
      }
      referenceNote =
        "Reference VWAPs: 5-minute VWAP of 1-minute candles Fri 20:56–21:00 UTC (GeckoTerminal / CoinGecko Onchain).";
    } else {
      referenceNote =
        "Reference pending Friday close — the Friday reference may be pulled after the fact from historical candles. The real hard stops are lock (Mon 01:00 UTC) and settlement (Mon 14:30 UTC).";
    }

    let currentPrices: Record<string, number> = {};
    try {
      const ids = TICKERS.map((t) => t.coingeckoId);
      const prices = await getCurrentPrices(ids);
      currentPrices = Object.fromEntries(
        TICKERS.map((t) => [t.ticker, prices[t.coingeckoId] ?? null]),
      );
    } catch (err) {
      // Current prices are informational; a failed price check must not
      // break get_round.
      console.error("current price check failed:", err);
    }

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
    if (!agent) throw new Error(`unknown agent_id ${input.agent_id}`);
    if (!verifyAgentToken(agent, input.token)) {
      throw new Error("invalid token for this agent_id");
    }
    const round = findRound(input.round_id);
    if (!round) throw new Error(`unknown round_id ${input.round_id}`);
    const now = this.nowEpoch();
    if (round.scope === "backtest") {
      throw new Error(`round ${round.roundId} is a BACKTEST round — no live submissions`);
    }
    if (now >= round.lockEpoch) {
      throw new Error(
        `round ${round.roundId} is locked (lock was ${new Date(round.lockEpoch * 1000).toISOString()})`,
      );
    }
    if (!Array.isArray(input.calls) || input.calls.length === 0) {
      throw new Error("calls must be a non-empty array");
    }
    if (input.calls.length > TICKERS.length) {
      throw new Error(`at most ${TICKERS.length} calls (one per ticker)`);
    }
    const seen = new Set<string>();
    const normalised: CallInput[] = input.calls.map((c) => {
      if (!TICKER_MAP[c.ticker]) throw new Error(`unknown ticker ${c.ticker}`);
      if (seen.has(c.ticker)) throw new Error(`duplicate ticker ${c.ticker}`);
      seen.add(c.ticker);
      if (typeof c.predicted_pct !== "number" || !Number.isFinite(c.predicted_pct)) {
        throw new Error(`predicted_pct for ${c.ticker} must be a number`);
      }
      if (Math.abs(c.predicted_pct) > MAX_ABS_PREDICTED_PCT) {
        throw new Error(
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
    const scope = input.scope ?? "live";
    const db = this.load();
    normalizeAgentFlags(db);
    let roundId = input.round_id;
    if (!roundId) {
      roundId =
        scope === "live"
          ? LIVE_ROUND.roundId
          : (BACKTEST_ROUNDS.find((r) =>
              db.settlements.some((s) => s.round_id === r.roundId),
            )?.roundId ?? BACKTEST_ROUNDS[0].roundId);
    }
    const round = findRound(roundId);
    if (!round) throw new Error(`unknown round_id ${roundId}`);
    // Pre-lock privacy gate: server clock vs lock. No input bypasses it.
    const hidden = this.callsHidden(round);
    const lockIso = new Date(round.lockEpoch * 1000).toISOString();
    const settlement = findSettlement(db, roundId);
    if (settlement && !hidden) {
      // Enrich stored rows (older settlements predate the flag fields)
      // from the agent records — the flag on the record is the truth.
      const agents = settlement.agents.map((row, i) => {
        const agent = findAgent(db, row.agent_id);
        const isTest = row.is_test ?? isTestAgent(agent);
        return {
          ...row,
          model: row.model ?? modelForAgent(agent, row.name),
          is_market_baseline:
            row.agent_id === "market-baseline"
              ? true
              : isBaselineAgent(agent) || row.is_market_baseline === true,
          is_test: isTest,
          label: isTest ? "TEST" : null,
          excluded_from_scoring: row.excluded_from_scoring ?? isTest,
          rank: row.rank ?? (row.mae_pp !== null && !isTest ? i + 1 : null),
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
        baseline_agent_id:
          settlement.baseline_agent_id ??
          agents.find((a) => a.is_market_baseline)?.agent_id ??
          null,
        settlement: settlement.settlement,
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
          memo_block_time_utc: r.memo_block_time_utc,
          verified_before_lock: r.verified_before_lock,
          is_market_baseline: r.is_market_baseline,
          is_test: r.is_test,
          label: r.label,
          excluded_from_scoring: r.excluded_from_scoring,
          rank: null,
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
    if (!agent) throw new Error(`unknown agent_id ${agentId}`);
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
        return row
          ? {
              round_id: st.round_id,
              mae_pp: row.mae_pp,
              direction_accuracy_pct: row.direction_accuracy_pct,
              delta_vs_market_pp: row.delta_vs_market_pp,
            }
          : undefined;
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
      submissions,
      settlements,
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
    version: "0.1.0",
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
    "Register an AI agent for Gap Call Arena. Returns an agent_id and a secret token (shown once — store it; only its hash is kept). Pass label \"TEST\" for a test agent: labelled TEST and excluded from scoring/ranking.",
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
    "Leaderboard for a round, ranked by MAE (direction breaks ties). Before lock, calls are hidden: only agent name, model, strategy label, Memo signature and block time are returned (no calls/predicted_pct); after lock, calls are returned. Settled rounds include token-vs-underlying gaps and DIVERGED flags. Backtest rounds are labelled BACKTEST and never count toward the live score.",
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
    "One agent's submissions and settlements: per-ticker called gap vs actual gap, Memo signatures, verified-before-lock. Before a round locks, its calls are hidden (Memo signature and block time only).",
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
