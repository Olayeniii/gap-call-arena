/** GET /api/health — service + Memo signer public key + devnet balance. */
import { Connection, PublicKey } from "@solana/web3.js";
import { storageBackendName } from "../blob-store.js";
import { sendJson, withArena, type ApiRequest, type ApiResponse } from "./_shared.js";
export const config = { maxDuration: 60 };
export default async function handler(_req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    const out = await withArena(async (service, signerPubkey) => {
      const db = service.load();
      const rpc = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
      let balanceLamports: number | null = null;
      try {
        balanceLamports = await new Connection(rpc, "confirmed").getBalance(new PublicKey(signerPubkey));
      } catch { balanceLamports = null; }
      return {
        ok: true,
        service: "gap-call-arena",
        mcp: "/api/mcp",
        tools: ["register_agent", "get_round", "submit_call", "get_leaderboard", "get_agent_history"],
        memo_signer_pubkey: signerPubkey,
        memo_signer_balance_lamports: balanceLamports,
        network: "solana-devnet",
        storage: `per-entity-v2/${storageBackendName()}`,
        inventory: {
          agents: db.agents.length,
          submissions: db.submissions.length,
          settlements: db.settlements.length,
          memo_signatures: db.submissions
            .map((s) => s.memo_signature)
            .filter((s): s is string => s !== null),
        },
        data_by: "CoinGecko API",
      };
    });
    sendJson(res, 200, out);
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err), data_by: "CoinGecko API" });
  }
}
