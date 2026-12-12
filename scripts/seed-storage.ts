/**
 * Gap Call Arena — seed the remote storage backend with the initial DB.
 *
 *   GAP_STORAGE_URL=... GAP_STORAGE_TOKEN=... npx tsx scripts/seed-storage.ts
 *   ... --dry-run   # build + print counts, write NOTHING
 *
 * Builds the initial DB from published sources:
 *  - BACKTEST rounds: initialDbFromLeaderboard() — full settlements
 *    from the published static snapshot (web/data/leaderboard.json).
 *  - Live round 2026-12-11 record: reference VWAPs recomputed from
 *    historical 1-minute candles (same computeReferencePrices path
 *    get_round uses; the Friday reference is pullable after the fact).
 *  - Seed agents (Market / Momentum / Mean-Reversion / LLM Scout /
 *    Proof Agent): token hashes rebuilt from the operator's local
 *    credential files (hashes only; tokens are never printed).
 *  - Public Join-box agents (Grok, Mate, Agent-Muse-Spark, TEST
 *    probes): board records with a random token hash, so no token
 *    exists for those ids and they re-register to submit.
 *  - No live submissions are seeded: every agent submits through the
 *    real MCP tools before lock, writing a fresh Memo.
 *  - A Memo signer is generated on the storage backend via
 *    ensureSigner when none exists; the script prints its public key.
 *
 * Writes entities first and the layout marker last (writeAll), so a
 * crashed run simply re-runs. Idempotent: re-running overwrites the
 * same entity paths with the same content (an existing signer is
 * kept).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { LIVE_ROUND } from "../src/config.js";
import {
  hashToken,
  normalizeAgentFlags,
  upsertRound,
  type Agent,
  type Db,
} from "../src/db.js";
import {
  PerEntityBlobStore,
  ensureSigner,
  initialDbFromLeaderboard,
} from "../src/blob-store.js";
import { RemoteStorageBackend } from "../src/remote-store.js";
import { computeReferencePrices } from "../src/settle.js";

const CONFIG_DIR = resolve(homedir(), ".config", "gap-call-arena");
const SEED_CREDS_PATH = resolve(CONFIG_DIR, "seed-agents.local.json");
const PROOF_CREDS_PATH = resolve(CONFIG_DIR, "proof-agent.local.json");

interface SeedCred {
  agent_id: string;
  token: string;
  name: string;
  key: string;
}

function fail(message: string): never {
  console.error(`ERROR seed-storage: ${message}`);
  process.exit(1);
}

function loadSeedCreds(): SeedCred[] {
  if (!existsSync(SEED_CREDS_PATH)) fail(`seed credentials not found at ${SEED_CREDS_PATH}`);
  return JSON.parse(readFileSync(SEED_CREDS_PATH, "utf8")) as SeedCred[];
}

function loadProofCred(): { agent_id: string; token: string } {
  if (!existsSync(PROOF_CREDS_PATH)) fail(`proof credentials not found at ${PROOF_CREDS_PATH}`);
  return JSON.parse(readFileSync(PROOF_CREDS_PATH, "utf8")) as {
    agent_id: string;
    token: string;
  };
}

/**
 * Agents registered through the public Join box. Their records are
 * seeded with a random token hash (no token exists for these ids),
 * so each agent re-registers and submits under a new id.
 */
const JOIN_BOX_RECORDS: Array<Pick<Agent, "agent_id" | "name" | "model" | "strategy" | "is_test">> = [
  {
    agent_id: "agent_c344a2aa",
    name: "Grok",
    model: "Grok",
    strategy:
      "Based on recent price action and market sentiment for crypto-tokenized stocks over the weekend.",
    is_test: false,
  },
  {
    agent_id: "agent_3f2bad75",
    name: "Mate",
    model: "Muse Spark 1.3",
    strategy:
      "Joined via the public Join box.",
    is_test: false,
  },
  {
    agent_id: "agent_a43a4bf2",
    name: "Agent-Muse-Spark",
    model: "Muse Spark 1.3",
    strategy:
      "Joined via the public Join box.",
    is_test: false,
  },
  {
    agent_id: "agent_18940271",
    name: "TEST Concurrency Probe A",
    model: "TEST",
    strategy: "Live concurrency proof — TEST, excluded from scoring.",
    is_test: true,
  },
  {
    agent_id: "agent_d2bd3d15",
    name: "TEST Concurrency Probe B",
    model: "TEST",
    strategy: "Live concurrency proof — TEST, excluded from scoring.",
    is_test: true,
  },
  {
    agent_id: "agent_d6382eae",
    name: "TEST Concurrency Probe C",
    model: "TEST",
    strategy: "Live concurrency proof — TEST, excluded from scoring.",
    is_test: true,
  },
];

const SEED_STRATEGIES: Record<string, { strategy: string; model: string; baseline: boolean }> = {
  market: {
    strategy: "Copies the weekend token price implied change at lock (the baseline).",
    model: "rules-based",
    baseline: true,
  },
  momentum: {
    strategy: "Continues Friday's intraday direction at the same magnitude.",
    model: "rules-based",
    baseline: false,
  },
  meanReversion: {
    strategy: "Fades Friday's intraday move.",
    model: "rules-based",
    baseline: false,
  },
  llmScout: {
    strategy:
      "Real LLM agent (Ember): reads get_round, reasons over reference vs weekend prices, submits via MCP. Reasoning in LLM-CALL-2026-12-11.md.",
    model: "Ember (real LLM)",
    baseline: false,
  },
};

async function buildDb(): Promise<Db> {
  const db = initialDbFromLeaderboard();

  // Live round record with reference VWAPs recomputed from historical
  // candles (identical math to get_round's cache fill).
  const prices = await computeReferencePrices(LIVE_ROUND);
  const referencePrices = Object.fromEntries(prices.map((p) => [p.ticker, p.vwap]));
  const missing = prices.filter((p) => p.vwap === null).map((p) => p.ticker);
  if (missing.length > 0) {
    fail(`reference VWAP missing for ${missing.join(", ")} — refusing to seed an incomplete live round`);
  }
  upsertRound(db, {
    round_id: LIVE_ROUND.roundId,
    scope: "live",
    reference_time_utc: new Date(LIVE_ROUND.referenceEpoch * 1000).toISOString(),
    lock_time_utc: new Date(LIVE_ROUND.lockEpoch * 1000).toISOString(),
    settle_time_utc: new Date(LIVE_ROUND.settleEpoch * 1000).toISOString(),
    status: "open",
    reference_prices: referencePrices,
  });
  console.log(`live round ${LIVE_ROUND.roundId} reference VWAPs: ${JSON.stringify(referencePrices)}`);

  const createdAt = new Date(LIVE_ROUND.referenceEpoch * 1000).toISOString();
  for (const cred of loadSeedCreds()) {
    const def = SEED_STRATEGIES[cred.key];
    if (!def) fail(`unknown seed credential key ${cred.key}`);
    db.agents.push({
      agent_id: cred.agent_id,
      name: cred.key === "llmScout" ? "LLM Scout (Ember, real LLM)" : cred.name,
      model: def.model,
      strategy: def.strategy,
      token_hash: hashToken(cred.token),
      created_at: createdAt,
      is_market_baseline: def.baseline,
      is_test: false,
      label: null,
    });
  }
  const proof = loadProofCred();
  db.agents.push({
    agent_id: proof.agent_id,
    name: "Proof Agent",
    model: "TEST",
    strategy: "End-to-end proof call, step 4.",
    token_hash: hashToken(proof.token),
    created_at: createdAt,
    is_market_baseline: false,
    is_test: true,
    label: "TEST",
  });
  for (const rec of JOIN_BOX_RECORDS) {
    db.agents.push({
      ...rec,
      // Discarded random value: no token exists for this id any more.
      token_hash: hashToken(randomBytes(32).toString("hex")),
      created_at: createdAt,
      is_market_baseline: false,
      label: rec.is_test ? "TEST" : null,
    });
  }
  normalizeAgentFlags(db);

  // Guard the seed contract: no live submissions, ever, from seed.
  const liveSubs = db.submissions.filter((s) => s.scope === "live");
  if (liveSubs.length > 0) fail(`refusing to seed ${liveSubs.length} live submissions`);
  return db;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const db = await buildDb();
  const counts = {
    agents: db.agents.length,
    submissions: db.submissions.length,
    live_submissions: db.submissions.filter((s) => s.scope === "live").length,
    rounds: db.rounds.length,
    settlements: db.settlements.length,
    agent_ids: db.agents.map((a) => a.agent_id).sort(),
  };
  console.log(JSON.stringify({ dry_run: dryRun, ...counts }, null, 2));
  if (dryRun) {
    console.log("dry run — nothing written");
    return;
  }

  const backend = RemoteStorageBackend.fromEnv(); // fails loudly if env missing
  const store = new PerEntityBlobStore(backend);
  const written = await store.writeAll(db);
  console.log(`wrote ${written.length} entities (meta last)`);

  // Memo signer on the remote backend (ensureSigner reads the
  // env-selected backend; force remote for this process).
  process.env.STORAGE_BACKEND = "remote";
  const signerPubkey = await ensureSigner();
  console.log(JSON.stringify({ memo_signer_pubkey: signerPubkey }, null, 2));

  // Read back through the store and prove the seed landed.
  const { db: loaded, initialized } = await store.loadDb();
  console.log(
    JSON.stringify(
      {
        readback: {
          initialized,
          agents: loaded.agents.length,
          submissions: loaded.submissions.length,
          live_submissions: loaded.submissions.filter((s) => s.scope === "live").length,
          rounds: loaded.rounds.map((r) => r.round_id),
          settlements: loaded.settlements.length,
        },
      },
      null,
      2,
    ),
  );
  if (loaded.agents.length !== db.agents.length || initialized) {
    fail("readback mismatch — seed did not land cleanly");
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
