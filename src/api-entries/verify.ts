/**
 * GET /api/verify?agent_id=…&round_id=… — one-click call proof check.
 * Recomputes the call hash and reads the Memo back from Solana.
 * Pre-lock: commitment verdict only, no call values. Post-lock: calls
 * and recomputed hash included. Not an MCP tool.
 */
import { queryParam, sendJson, withArena, type ApiRequest, type ApiResponse } from "./_shared.js";
export const config = { maxDuration: 30 };
export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    const agentId = queryParam(req, "agent_id");
    if (!agentId) {
      sendJson(res, 400, { error: "agent_id query parameter required", data_by: "CoinGecko API" });
      return;
    }
    const roundId = queryParam(req, "round_id");
    const result = await withArena((service) => service.verifyCall(agentId, roundId));
    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err), data_by: "CoinGecko API" });
  }
}
