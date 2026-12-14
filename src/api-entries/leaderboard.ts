/**
 * GET /api/leaderboard?scope=live|backtest[&round_id=...]
 * Unknown round → 404; scope/round mismatch → 400 (clean JSON).
 */
import { queryParam, sendError, sendJson, withArena, type ApiRequest, type ApiResponse } from "./_shared.js";
export const config = { maxDuration: 60 };
export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    const scopeRaw = queryParam(req, "scope") ?? "live";
    if (scopeRaw !== "live" && scopeRaw !== "backtest") {
      sendJson(res, 400, { error: "scope must be live or backtest", data_by: "CoinGecko API" });
      return;
    }
    const board = await withArena(async (service) =>
      service.getLeaderboard({ scope: scopeRaw, round_id: queryParam(req, "round_id") }),
    );
    sendJson(res, 200, board);
  } catch (err) {
    sendError(res, err);
  }
}
