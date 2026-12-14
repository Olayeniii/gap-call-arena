/**
 * GET /api/round[?round_id=...] — round JSON (same shape as get_round).
 * No round_id → current live round. Unknown round_id → 400 (clean
 * JSON); it never silently falls back to the current round.
 */
import { NotFoundError } from "../server.js";
import { queryParam, sendError, sendJson, withArena, type ApiRequest, type ApiResponse } from "./_shared.js";
export const config = { maxDuration: 60 };
export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    const roundId = queryParam(req, "round_id") || undefined;
    const round = await withArena((service) => service.getRound(roundId));
    sendJson(res, 200, round);
  } catch (err) {
    // /api/round reports an unknown round as a bad request (400).
    if (err instanceof NotFoundError) {
      sendJson(res, 400, { error: err.message, data_by: "CoinGecko API" });
      return;
    }
    sendError(res, err);
  }
}
