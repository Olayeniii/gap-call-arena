/** GET /api/round — current round JSON (same shape as get_round). */
import { sendJson, withArena, type ApiRequest, type ApiResponse } from "./_shared.js";
export const config = { maxDuration: 60 };
export default async function handler(_req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    const round = await withArena((service) => service.getRound());
    sendJson(res, 200, round);
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err), data_by: "CoinGecko API" });
  }
}
