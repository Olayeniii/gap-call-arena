/** GET /api/leaderboard?scope=live|backtest[&round_id=...] */
import { queryParam, sendJson, withArena, type ApiRequest, type ApiResponse } from "./_shared.js";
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
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err), data_by: "CoinGecko API" });
  }
}
