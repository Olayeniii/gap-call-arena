/**
 * POST /api/admin/settle — LIVE settlement (admin only, never an MCP tool).
 *
 * Auth: header `x-admin-secret: <ADMIN_SETTLE_SECRET>` (or
 * `Authorization: Bearer <secret>`). The secret is a server-side env
 * var, compared in constant time, and the endpoint fails closed
 * (503) when it is unset. Auth is checked BEFORE any Blob load, so a
 * rejected call reads and writes nothing.
 *
 * Body: { round_id, dry_run?, force?, skip_underlying? }
 * (round_id/dry_run/force also accepted as query params).
 *
 * Runs settleRound against the Blob-backed DB and persists only the
 * changed entity blobs (arena/v2/settlements/{round}.json). Dry-run
 * computes and returns the full settlement writing nothing.
 * Idempotent: an already-settled round returns its existing
 * settlement. Refuses before the settlement window (409) unless
 * dry_run + force. See src/admin-settle.ts.
 */
import { checkAdminSecret, runAdminSettle } from "../admin-settle.js";
import { syncDbDown, syncDbUp } from "../blob-store.js";
import { loadDb, saveDb } from "../db.js";
import { queryParam, sendJson, type ApiRequest, type ApiResponse } from "./_shared.js";

// Settlement fetches 10 OHLCV windows + 10 Yahoo ranges through
// rate-limit throttles with 429 backoff; 60 s was not enough (live
// 504 on 2026-12-12). Fluid compute allows 300 s on Hobby.
export const config = { maxDuration: 300 };

function header(req: ApiRequest, name: string): string | undefined {
  const v = req.headers?.[name];
  return Array.isArray(v) ? v[0] : v;
}

function providedSecret(req: ApiRequest): string | null {
  const direct = header(req, "x-admin-secret");
  if (direct) return direct;
  const auth = header(req, "authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice("Bearer ".length);
  return null;
}

function bodyObject(req: ApiRequest): Record<string, unknown> {
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (req.body && typeof req.body === "object") return req.body as Record<string, unknown>;
  return {};
}

function boolField(body: Record<string, unknown>, req: ApiRequest, name: string): boolean {
  if (body[name] === true) return true;
  const q = queryParam(req, name);
  return q === "true" || q === "1";
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "POST only", data_by: "CoinGecko API" });
    return;
  }

  // Auth first: a rejected call must not load or write any Blob state.
  const auth = checkAdminSecret(providedSecret(req));
  if (!auth.ok) {
    sendJson(res, auth.httpStatus, {
      ok: false,
      error: auth.reason,
      data_by: "CoinGecko API",
    });
    return;
  }

  try {
    const body = bodyObject(req);
    const roundId =
      (typeof body.round_id === "string" && body.round_id) || queryParam(req, "round_id") || "";
    if (!roundId) {
      sendJson(res, 400, { ok: false, error: "round_id is required", data_by: "CoinGecko API" });
      return;
    }

    const dbPath = await syncDbDown();
    try {
      const db = loadDb(dbPath);
      const result = await runAdminSettle(db, {
        roundId,
        dryRun: boolField(body, req, "dry_run"),
        force: boolField(body, req, "force"),
        skipUnderlying: boolField(body, req, "skip_underlying"),
      });
      if (result.wrote) saveDb(db, dbPath);
      const written = await syncDbUp(dbPath);
      sendJson(res, result.httpStatus, {
        ok: result.ok,
        status: result.status,
        round_id: result.round_id,
        dry_run: result.dry_run,
        wrote: result.wrote,
        blobs_written: written,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.settle_time_utc ? { settle_time_utc: result.settle_time_utc } : {}),
        ...(result.lock_time_utc ? { lock_time_utc: result.lock_time_utc } : {}),
        ...(result.missing_tickers ? { missing_tickers: result.missing_tickers } : {}),
        ...(result.settlement ? { settlement: result.settlement } : {}),
        data_by: "CoinGecko API",
      });
    } catch (err) {
      await syncDbUp(dbPath).catch(() => undefined);
      throw err;
    }
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      data_by: "CoinGecko API",
    });
  }
}
