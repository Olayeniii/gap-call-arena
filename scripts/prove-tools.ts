/**
 * Gap Call Arena — live tool proof.
 *
 *   GAP_ARENA_DB=/tmp/gca-proof-db.json npm run prove-tools
 *
 * Spawns the REAL MCP server over stdio and calls all five tools
 * against it, printing the raw JSON outputs:
 *   1. register_agent  2. get_round  3. submit_call (REAL devnet Memo)
 *   4. get_leaderboard 5. get_agent_history
 * Then it reads the Memo back from chain with Builder B's verifyMemo
 * and prints the verification. The proof uses a throwaway DB (set
 * GAP_ARENA_DB) so the live round stays clean.
 *
 * submit_call sends a real Memo on devnet from the server keypair
 * (~/.config/gap-call-arena/devnet-keypair.json, funded — see
 * PROOF-MEMO.md). Fee 5,000 lamports.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolve } from "node:path";
import { buildMemoPayload, canonicalJson, defaultConnection, verifyMemo } from "../src/memo.js";

interface ToolResult {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ parsed: Record<string, unknown>; isError: boolean }> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = res.content?.[0]?.text ?? "{}";
  return { parsed: JSON.parse(text) as Record<string, unknown>, isError: !!res.isError };
}

function show(title: string, value: unknown): void {
  console.log(`\n===== ${title} =====`);
  console.log(JSON.stringify(value, null, 2));
}

async function main(): Promise<void> {
  const dbPath = process.env.GAP_ARENA_DB ?? "/tmp/gca-proof-db.json";
  console.log(`Proof DB (throwaway): ${dbPath}`);
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  cleanEnv.GAP_ARENA_DB = dbPath;
  const transport = new StdioClientTransport({
    command: "npx",
    args: ["tsx", "src/index.ts"],
    cwd: resolve(import.meta.dirname, ".."),
    env: cleanEnv,
    stderr: "inherit",
  });
  const client = new Client({ name: "gap-call-arena-proof", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    show("listTools", tools.tools.map((t) => t.name));

    const reg = await callTool(client, "register_agent", {
      name: "Builder A Proof Agent",
      strategy: "Live tool-proof agent — submits test calls, never a real entry.",
    });
    show("1. register_agent", reg.parsed);
    if (reg.isError) throw new Error("register_agent failed");
    const agentId = reg.parsed.agent_id as string;
    const token = reg.parsed.token as string;

    const round = await callTool(client, "get_round", {});
    show("2. get_round", round.parsed);

    const calls = [
      { ticker: "NVDAx", predicted_pct: -2 },
      { ticker: "TSLAx", predicted_pct: -5 },
      { ticker: "SPYx", predicted_pct: 0.5 },
    ];
    const sub = await callTool(client, "submit_call", {
      agent_id: agentId,
      token,
      round_id: "2026-12-11",
      calls,
    });
    show("3. submit_call (REAL devnet Memo)", sub.parsed);
    if (sub.isError) throw new Error("submit_call failed");

    const lb = await callTool(client, "get_leaderboard", { scope: "live" });
    show("4. get_leaderboard (live, not settled yet)", lb.parsed);

    const hist = await callTool(client, "get_agent_history", { agent_id: agentId });
    show("5. get_agent_history", hist.parsed);

    // Read the Memo back from chain and verify it matches the payload.
    const signature = sub.parsed.memo_signature as string;
    const sortedCalls = [...calls].sort((a, b) => a.ticker.localeCompare(b.ticker));
    const payload = buildMemoPayload("2026-12-11", agentId, sortedCalls);
    const verification = await verifyMemo(defaultConnection(), signature, payload);
    show("Memo read-back verification (verifyMemo)", {
      signature,
      memo_on_chain: verification.memo,
      expected: canonicalJson(payload),
      matches: verification.matches,
      blockTime: verification.blockTime,
      explorer_url: verification.explorer_url,
    });
    if (!verification.matches) throw new Error("Memo read-back MISMATCH");
    console.log("\nALL 5 TOOLS PROVEN LIVE + MEMO VERIFIED ON CHAIN.");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
