/**
 * Gap Call Arena — LIVE settlement CLI (admin only, never an MCP tool).
 *
 *   npm run settle:live -- --round 2026-12-11 [--dry-run] [--force] [--skip-underlying]
 *
 * Calls POST /api/admin/settle on the deployed server, which runs
 * settleRound against the live Blob DB and writes
 * arena/v2/settlements/{round}.json. (scripts/settle.ts settles only
 * the local JSON DB — it does NOT settle the live board.)
 *
 * Auth: the admin secret comes from ADMIN_SETTLE_SECRET in the
 * environment, or from ~/.config/gap-call-arena/admin-settle-secret
 * (mode 0600, outside the repo). It is never printed. The server
 * fails closed when its own ADMIN_SETTLE_SECRET env var is unset.
 *
 * --dry-run computes and prints the full settlement, writing
 * nothing. Before the settlement window a dry-run is refused
 * (awaiting_settlement_window) unless --force is also given, which
 * forces a compute-only attempt. Re-running a settled round returns
 * the existing settlement (idempotent). Any refusal/failure exits
 * non-zero with an "ERROR settle-live:" line.
 *
 * Monday 14 Dec 2026 (settle at 14:35 UTC):
 *   cd ~/workspace/long-tail/gap-call-arena/repo && npm run settle:live -- --round 2026-12-11
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const SECRET_FILE = resolve(homedir(), ".config", "gap-call-arena", "admin-settle-secret");
const SETTLE_URL =
  process.env.ADMIN_SETTLE_URL ?? "https://gap-call-arena.vercel.app/api/admin/settle";

function fail(message: string): never {
  console.error(`ERROR settle-live: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): {
  roundId: string;
  dryRun: boolean;
  force: boolean;
  skipUnderlying: boolean;
} {
  let roundId = "";
  let dryRun = false;
  let force = false;
  let skipUnderlying = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--round" && argv[i + 1]) roundId = argv[++i];
    else if (argv[i] === "--dry-run") dryRun = true;
    else if (argv[i] === "--force") force = true;
    else if (argv[i] === "--skip-underlying") skipUnderlying = true;
  }
  if (!roundId) {
    fail("usage: npm run settle:live -- --round <round_id> [--dry-run] [--force] [--skip-underlying]");
  }
  return { roundId, dryRun, force, skipUnderlying };
}

function loadSecret(): string {
  const fromEnv = process.env.ADMIN_SETTLE_SECRET;
  if (fromEnv) return fromEnv;
  if (existsSync(SECRET_FILE)) {
    const secret = readFileSync(SECRET_FILE, "utf8").trim();
    if (secret) return secret;
  }
  fail(
    `admin secret not found: set ADMIN_SETTLE_SECRET or create ${SECRET_FILE} (mode 0600, outside the repo)`,
  );
}

interface SettleResponse {
  ok: boolean;
  status?: string;
  reason?: string;
  message?: string;
  error?: string;
  wrote?: boolean;
  blobs_written?: string[];
  settlement?: {
    label: string;
    price_source?: string;
    scored_tickers?: string[];
    settlement: Array<{
      ticker: string;
      token_gap_pct: number | null;
      underlying_gap_pct: number | null;
      divergence_pp: number | null;
      diverged: boolean | null;
      scored: boolean;
      floor_reasons: string[];
    }>;
    agents: Array<{
      name: string;
      rank: number | null;
      mae_pp: number | null;
      direction_accuracy_pct: number | null;
      delta_vs_market_pp: number | null;
      is_market_baseline: boolean;
      is_test: boolean;
    }>;
  };
}

async function main(): Promise<void> {
  const { roundId, dryRun, force, skipUnderlying } = parseArgs(process.argv.slice(2));
  const secret = loadSecret();

  let res: Response;
  try {
    res = await fetch(SETTLE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-secret": secret },
      body: JSON.stringify({
        round_id: roundId,
        dry_run: dryRun,
        force,
        skip_underlying: skipUnderlying,
      }),
    });
  } catch (err) {
    fail(`request to ${SETTLE_URL} failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const text = await res.text();
  let data: SettleResponse;
  try {
    data = JSON.parse(text) as SettleResponse;
  } catch {
    fail(`HTTP ${res.status} with non-JSON response`);
  }

  console.log(JSON.stringify(data, null, 2));
  console.error(`\nHTTP ${res.status} status=${data.status ?? data.error ?? "?"}`);

  if (!data.ok) {
    fail(
      `${data.reason ?? data.error ?? "refused"}${data.message ? ` — ${data.message}` : ""} (nothing written)`,
    );
  }

  const settlement = data.settlement;
  if (settlement) {
    console.error(
      dryRun
        ? `\nDRY RUN (${settlement.label}) — nothing stored, live round untouched.`
        : data.status === "already_settled"
          ? `\nAlready settled (${settlement.label}) — existing settlement returned, nothing rewritten.`
          : `\nSettlement stored live (${settlement.label}). Blobs written: ${(data.blobs_written ?? []).join(", ") || "none"}`,
    );
    console.error(`price_source: ${settlement.price_source ?? "unknown"}`);
    console.error(`scored_tickers: ${(settlement.scored_tickers ?? []).join(", ")}`);
    for (const row of settlement.settlement) {
      const flag = row.diverged === true ? "DIVERGED" : row.diverged === false ? "in line" : "—";
      console.error(
        `  ${row.ticker}: token ${row.token_gap_pct?.toFixed(3) ?? "—"}% | underlying ` +
          `${row.underlying_gap_pct?.toFixed(3) ?? "—"}% | div ` +
          `${row.divergence_pp?.toFixed(3) ?? "—"} pp ${flag} | ` +
          `${row.scored ? "scored" : "NOT SCORED — " + row.floor_reasons.join("; ")}`,
      );
    }
    for (const a of settlement.agents) {
      console.error(
        `  #${a.rank ?? "–"} ${a.name}${a.is_market_baseline ? " [BASELINE]" : ""}${a.is_test ? " [TEST]" : ""}: ` +
          `MAE ${a.mae_pp?.toFixed(4) ?? "—"} pp | dir ${a.direction_accuracy_pct?.toFixed(2) ?? "—"}% | ` +
          `Δ vs Market ${a.delta_vs_market_pp?.toFixed(4) ?? "—"} pp`,
      );
    }
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
