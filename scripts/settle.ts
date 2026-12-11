/**
 * Gap Call Arena — admin settlement CLI.
 *
 *   npm run settle -- --round 2026-12-11 [--skip-underlying] [--dry-run]
 *
 * --dry-run settles against a throwaway copy: prints the settlement,
 * stores nothing, publishes nothing, never touches live round state.
 *
 * Settlement is ADMIN ONLY and is NEVER an MCP tool — agents cannot
 * settle themselves. Settles the named round (live or backtest),
 * prints the settlement JSON, saves it to the DB, and republishes
 * web/data/leaderboard.json.
 *
 * For the live round, run after the settlement minute (Mon 14:30 UTC;
 * the spec says settle at 14:35 UTC).
 */

import { loadDb, saveDb } from "../src/db.js";
import { publishLeaderboard } from "../src/publish.js";
import { findRoundDef, settleRound } from "../src/settle.js";

function parseArgs(argv: string[]): { roundId: string; skipUnderlying: boolean; dryRun: boolean } {
  let roundId = "";
  let skipUnderlying = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--round" && argv[i + 1]) roundId = argv[++i];
    else if (argv[i] === "--skip-underlying") skipUnderlying = true;
    else if (argv[i] === "--dry-run") dryRun = true;
  }
  if (!roundId) {
    throw new Error("usage: npm run settle -- --round <round_id> [--skip-underlying] [--dry-run]");
  }
  return { roundId, skipUnderlying, dryRun };
}

async function main(): Promise<void> {
  const { roundId, skipUnderlying, dryRun } = parseArgs(process.argv.slice(2));
  const round = findRoundDef(roundId);
  if (!round) throw new Error(`unknown round_id ${roundId}`);
  if (round.scope === "live" && Date.now() / 1000 < round.settleEpoch) {
    throw new Error(
      `live round ${roundId} cannot settle before the settlement minute ` +
        `${new Date(round.settleEpoch * 1000).toISOString()} (settle at 14:35 UTC)`,
    );
  }
  // Dry-run works on a deep copy so live state cannot be touched.
  const db = dryRun ? (JSON.parse(JSON.stringify(loadDb())) as ReturnType<typeof loadDb>) : loadDb();
  const settlement = await settleRound(db, round, { skipUnderlying });
  console.log(JSON.stringify(settlement, null, 2));
  if (dryRun) {
    console.error(`\nDRY RUN (${settlement.label}) — nothing stored, nothing published, live round untouched.`);
  } else {
    saveDb(db);
    const published = publishLeaderboard(db);
    console.error(`\nSettlement stored. Leaderboard republished: ${published}`);
  }
  for (const row of settlement.settlement) {
    const flag = row.diverged === true ? "DIVERGED" : row.diverged === false ? "in line" : "—";
    console.error(
      `  ${row.ticker}: token ${row.token_gap_pct?.toFixed(3) ?? "—"}% | underlying ` +
        `${row.underlying_gap_pct?.toFixed(3) ?? "—"}% | div ` +
        `${row.divergence_pp?.toFixed(3) ?? "—"} pp ${flag} | ` +
        `${row.scored ? "scored" : "NOT SCORED — " + row.floor_reasons.join("; ")}`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
