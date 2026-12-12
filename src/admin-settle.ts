/**
 * Gap Call Arena — LIVE settlement path (admin only, NEVER an MCP tool).
 *
 * Why this exists: scripts/settle.ts settles the LOCAL JSON DB
 * (loadDb/saveDb) and republishes the static leaderboard file. The
 * deployed server keeps its DB in per-entity Vercel Blobs, so the
 * local CLI never writes arena/v2/settlements/{round}.json and the
 * live board would sit at "awaiting-settlement" forever. This module
 * is the missing live path: POST /api/admin/settle runs settleRound
 * against the Blob-backed DB and persists the settlement blob.
 *
 * Security:
 * - Requires the server-side ADMIN_SETTLE_SECRET env var, compared in
 *   constant time (sha256 + timingSafeEqual). Fails closed: unset,
 *   too-short, missing or wrong secret = no settlement, no write.
 * - Settlement stays admin-only. It is not, and must never become, an
 *   MCP tool — agents cannot settle themselves.
 *
 * Semantics:
 * - Idempotent: re-running an already-settled round returns the
 *   EXISTING settlement and writes nothing (settled_at never drifts).
 * - Dry-run always recomputes on a throwaway copy and writes nothing,
 *   even for an already-settled round (that is how a backtest re-check
 *   compares against the stored numbers).
 * - Refuses before the settlement window (round.settleEpoch). The
 *   only bypass is --force WITH --dry-run (compute-only, for tests);
 *   a forced non-dry-run before the window still refuses.
 * - Refuses a round with no locked calls (no non-TEST latest
 *   submissions), and refuses to persist an incomplete settlement
 *   (a core ticker with no computable gap, or an empty scored set).
 * - Settlement rules are settleRound's, unchanged: 5-minute VWAPs,
 *   volume floor, common scored set, TEST excluded, token price
 *   governs, Yahoo underlying is a check only.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { TICKERS } from "./config.js";
import {
  findAgent,
  findSettlement,
  isTestAgent,
  latestSubmissionsForRound,
  upsertSettlement,
  type Db,
  type Settlement,
} from "./db.js";
import { findRoundDef, settleRound, type SettleOptions } from "./settle.js";

export const ADMIN_SECRET_ENV = "ADMIN_SETTLE_SECRET";
/** A configured secret shorter than this is treated as misconfigured. */
export const MIN_ADMIN_SECRET_LENGTH = 32;

export type AdminAuthResult =
  | { ok: true }
  | { ok: false; httpStatus: 401 | 503; reason: "unauthorized" | "admin_settle_not_configured" };

/**
 * Constant-time admin secret check. Fails closed when the env var is
 * unset/empty/too short (503, settlement disabled) or when the
 * provided secret is missing/wrong (401).
 */
export function checkAdminSecret(
  provided: string | null | undefined,
  expected: string | undefined = process.env[ADMIN_SECRET_ENV],
): AdminAuthResult {
  if (!expected || expected.length < MIN_ADMIN_SECRET_LENGTH) {
    return { ok: false, httpStatus: 503, reason: "admin_settle_not_configured" };
  }
  if (!provided) {
    return { ok: false, httpStatus: 401, reason: "unauthorized" };
  }
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(a, b)) {
    return { ok: false, httpStatus: 401, reason: "unauthorized" };
  }
  return { ok: true };
}

export interface AdminSettleRequest {
  roundId: string;
  dryRun?: boolean;
  /** Bypass the pre-window refusal for a dry-run compute only. */
  force?: boolean;
  skipUnderlying?: boolean;
  /** Epoch seconds; injectable for tests. Defaults to now. */
  nowEpoch?: number;
  /** Forwarded to settleRound (injectable fetchers for tests). */
  settleOptions?: SettleOptions;
}

export interface AdminSettleResult {
  ok: boolean;
  httpStatus: number;
  status: "settled" | "already_settled" | "dry_run" | "refused";
  round_id: string;
  dry_run: boolean;
  /** True only when the caller must persist the mutated DB. */
  wrote: boolean;
  reason?: string;
  message?: string;
  settle_time_utc?: string;
  lock_time_utc?: string;
  missing_tickers?: string[];
  settlement?: Settlement;
}

function cloneDb(db: Db): Db {
  return JSON.parse(JSON.stringify(db)) as Db;
}

function refused(
  roundId: string,
  dryRun: boolean,
  httpStatus: number,
  reason: string,
  message: string,
  extra: Partial<AdminSettleResult> = {},
): AdminSettleResult {
  return {
    ok: false,
    httpStatus,
    status: "refused",
    round_id: roundId,
    dry_run: dryRun,
    wrote: false,
    reason,
    message,
    ...extra,
  };
}

/**
 * Run (or dry-run) settlement for a round against the given DB.
 * On a real settlement the DB is mutated in place (settlement
 * upserted) and `wrote` is true — the caller persists it (the API
 * handler writes back changed Blob entities). Dry-runs and refusals
 * never mutate the DB.
 */
export async function runAdminSettle(
  db: Db,
  req: AdminSettleRequest,
): Promise<AdminSettleResult> {
  const dryRun = req.dryRun === true;
  const force = req.force === true;
  const nowEpoch = req.nowEpoch ?? Math.floor(Date.now() / 1000);

  const round = findRoundDef(req.roundId);
  if (!round) {
    return refused(req.roundId, dryRun, 400, "unknown_round", `unknown round_id ${req.roundId}`);
  }
  const settleIso = new Date(round.settleEpoch * 1000).toISOString();
  const lockIso = new Date(round.lockEpoch * 1000).toISOString();

  // Idempotent: a settled round returns its existing settlement.
  const existing = findSettlement(db, round.roundId);
  if (existing && !dryRun) {
    return {
      ok: true,
      httpStatus: 200,
      status: "already_settled",
      round_id: round.roundId,
      dry_run: false,
      wrote: false,
      settle_time_utc: settleIso,
      lock_time_utc: lockIso,
      settlement: existing,
    };
  }

  // No locked calls = nothing to settle.
  const scoredSubs = latestSubmissionsForRound(db, round.roundId).filter((sub) => {
    const agent = findAgent(db, sub.agent_id);
    return agent !== undefined && !isTestAgent(agent);
  });
  if (scoredSubs.length === 0) {
    return refused(
      round.roundId,
      dryRun,
      409,
      "no_locked_calls",
      `round ${round.roundId} has no locked (non-TEST) submissions to settle`,
      { settle_time_utc: settleIso, lock_time_utc: lockIso },
    );
  }

  // Window gates. --force bypasses them for a dry-run compute only;
  // a real settlement before the window is always refused.
  const forceCompute = dryRun && force;
  if (nowEpoch < round.lockEpoch && !forceCompute) {
    return refused(
      round.roundId,
      dryRun,
      409,
      "round_not_locked",
      `round ${round.roundId} locks at ${lockIso}; calls are not final yet`,
      { settle_time_utc: settleIso, lock_time_utc: lockIso },
    );
  }
  if (nowEpoch < round.settleEpoch && !forceCompute) {
    return refused(
      round.roundId,
      dryRun,
      409,
      "awaiting_settlement_window",
      `round ${round.roundId} settles at ${settleIso} (settle at 14:35 UTC); refusing before the settlement window`,
      { settle_time_utc: settleIso, lock_time_utc: lockIso },
    );
  }

  // Compute on a throwaway copy; only a real, complete settlement is
  // applied to the caller's DB.
  const working = cloneDb(db);
  const settlement = await settleRound(working, round, {
    ...req.settleOptions,
    skipUnderlying: req.skipUnderlying ?? req.settleOptions?.skipUnderlying,
  });

  // Never persist (or present as final) an incomplete settlement: a
  // core ticker without a computable gap, or an empty scored set,
  // means the settlement-window data is not there yet.
  const missingCore = settlement.settlement
    .filter((row) => TICKERS.find((t) => t.ticker === row.ticker)?.core && row.token_gap_pct === null)
    .map((row) => row.ticker);
  if (missingCore.length > 0 || (settlement.scored_tickers ?? []).length === 0) {
    return refused(
      round.roundId,
      dryRun,
      409,
      "incomplete_settlement_data",
      `settlement data incomplete for ${round.roundId}: ` +
        (missingCore.length > 0
          ? `no computable gap for core ticker(s) ${missingCore.join(", ")}`
          : "scored ticker set is empty"),
      {
        settle_time_utc: settleIso,
        lock_time_utc: lockIso,
        missing_tickers: missingCore,
        settlement,
      },
    );
  }

  if (dryRun) {
    return {
      ok: true,
      httpStatus: 200,
      status: "dry_run",
      round_id: round.roundId,
      dry_run: true,
      wrote: false,
      settle_time_utc: settleIso,
      lock_time_utc: lockIso,
      settlement,
    };
  }

  upsertSettlement(db, settlement);
  return {
    ok: true,
    httpStatus: 200,
    status: "settled",
    round_id: round.roundId,
    dry_run: false,
    wrote: true,
    settle_time_utc: settleIso,
    lock_time_utc: lockIso,
    settlement,
  };
}
