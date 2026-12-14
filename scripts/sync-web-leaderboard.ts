/**
 * Sync the static web leaderboard's live round from the deployed API.
 *   npm run sync-web   (ARENA_URL overrides the default origin)
 * Fetches GET /api/leaderboard?scope=live and merges its agents into
 * web/data/leaderboard.json. Backtest rounds are left untouched.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const origin = process.env.ARENA_URL ?? "https://gap-call-arena.vercel.app";
const path = resolve(dirname(fileURLToPath(import.meta.url)), "..", "web", "data", "leaderboard.json");

async function main(): Promise<void> {
  const res = await fetch(`${origin}/api/leaderboard?scope=live`);
  if (!res.ok) throw new Error(`GET /api/leaderboard?scope=live -> HTTP ${res.status}`);
  const live = (await res.json()) as {
    round_id: string;
    status: string;
    agents: unknown[];
    scored_tickers?: string[] | null;
    common_called_tickers?: string[] | null;
    baseline_agent_id?: string | null;
    lock_time_utc?: string;
    calls_hidden_until_lock?: string | null;
    data_by: string;
  };
  const board = JSON.parse(readFileSync(path, "utf8")) as {
    generated_at: string;
    rounds: Array<Record<string, unknown>>;
  };
  const round = board.rounds.find((r) => r.scope === "live");
  if (!round) throw new Error("no live round in web/data/leaderboard.json");
  round.round_id = live.round_id;
  const lockMs = live.lock_time_utc ? Date.parse(live.lock_time_utc) : NaN;
  round.status =
    live.status === "settled"
      ? "settled"
      : Number.isFinite(lockMs) && Date.now() >= lockMs
        ? "locked"
        : "open";
  // Public-snapshot hygiene: strategy text is agent-supplied and can
  // reference private working files (e.g. "Reasoning in X.md").
  // Strip such file references from the published snapshot only;
  // the live API payload is untouched.
  round.agents = (live.agents as Array<Record<string, unknown>>).map((a) =>
    typeof a.strategy === "string"
      ? { ...a, strategy: a.strategy.replace(/\s*Reasoning in \S+\.md\.?/g, "").trim() }
      : a,
  );
  round.scored_tickers = live.scored_tickers ?? null;
  round.common_called_tickers = live.common_called_tickers ?? null;
  round.baseline_agent_id = live.baseline_agent_id ?? null;
  round.lock_time_utc = live.lock_time_utc ?? round.lock_time_utc;
  round.calls_hidden_until_lock = live.calls_hidden_until_lock ?? null;
  board.generated_at = new Date().toISOString();
  writeFileSync(path, JSON.stringify(board, null, 2) + "\n", "utf8");
  console.log(`synced live round ${live.round_id}: ${live.agents.length} agents -> ${path}`);
}
main().catch((err) => { console.error(err); process.exit(1); });
