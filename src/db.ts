/**
 * Gap Call Arena — storage.
 *
 * JSON file DB under data/ (data/db.json). SQLite was considered; the
 * spec allows JSON when SQLite does not build cleanly, and a JSON file
 * keeps this deadline build free of native dependencies entirely — the
 * whole dataset is a handful of agents and submissions, and the file is
 * written atomically (temp file + rename). If the arena outgrows it,
 * swap this module for SQLite behind the same function signatures.
 *
 * Security: agent tokens are NEVER stored in plaintext. register_agent
 * returns the token once; only its sha256 hash is stored. The committed
 * seed (data/seed.json) holds agent names/strategies only — no tokens,
 * no hashes. data/db.json is gitignored.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Agent {
  agent_id: string;
  name: string;
  /** Honest model label shown pre-lock (e.g. "Grok", "rules-based"). */
  model?: string;
  strategy: string;
  /** sha256 hex of the agent's token. The token itself is never stored. */
  token_hash: string;
  created_at: string;
  /**
   * Durable role flags, set at registration/seed time (or backfilled once
   * for pre-flag records by normalizeAgentFlags) and then read from the
   * record everywhere — leaderboard, publish, settlement. Never inferred
   * from the name at read time once present.
   */
  is_market_baseline?: boolean;
  /** TEST agents (e.g. Proof Agent) are labelled and excluded from scoring/ranking. */
  is_test?: boolean;
  label?: "TEST" | null;
}

export interface CallInput {
  ticker: string;
  predicted_pct: number;
}

export interface Submission {
  call_id: string;
  agent_id: string;
  round_id: string;
  scope: "live" | "backtest";
  calls: CallInput[];
  /** sha256 of the canonical JSON of the calls (the `h` in the Memo). */
  calls_hash: string;
  memo_signature: string | null;
  memo_payload: string | null;
  memo_block_time: number | null;
  explorer_url: string | null;
  /** Network the Memo landed on. Absent on legacy records (devnet). */
  memo_network?: "mainnet" | "devnet";
  verified_before_lock: boolean | null;
  submitted_at: string;
  /** Set when a later resubmission supersedes this one. */
  superseded_by: string | null;
}

export interface SettlementTicker {
  ticker: string;
  ref_vwap: number | null;
  settle_vwap: number | null;
  ref_volume_usd: number;
  settle_volume_usd: number;
  ref_candles: number;
  settle_candles: number;
  floor_pass: boolean;
  floor_reasons: string[];
  /** Counted in every scored agent's MAE (the common scored set). */
  scored: boolean;
  /** Core, or floor-passing — eligible before the common-set intersection. */
  floor_eligible?: boolean;
  token_gap_pct: number | null;
  /** Source(s) that actually served this ticker's two VWAP windows. */
  price_source?: string;
  ref_price_source?: string;
  settle_price_source?: string;
  underlying_gap_pct: number | null;
  underlying_source: string | null;
  divergence_pp: number | null;
  diverged: boolean | null;
  /** Adaptive liquidity tier: full (floor pass), thin, or insufficient. */
  liquidity_tier?: "full" | "thin" | "insufficient";
  /** Confidence weight for weighted scoring (1 / 0.5 / 0.25 / null). */
  confidence_weight?: number | null;
  /** Visible thin flag: scored in the weighted set at reduced weight. */
  thin?: boolean;
  liquidity_reasons?: string[];
}

export interface SettlementAgent {
  agent_id: string;
  name: string;
  model?: string;
  strategy: string;
  calls: CallInput[];
  mae_pp: number | null;
  direction_accuracy_pct: number | null;
  delta_vs_market_pp: number | null;
  memo_signature: string | null;
  memo_explorer_url: string | null;
  /** Network the Memo landed on. Absent on legacy rows (devnet). */
  memo_network?: "mainnet" | "devnet";
  memo_block_time_utc: string | null;
  verified_before_lock: boolean | null;
  is_market_baseline: boolean;
  is_test: boolean;
  label: "TEST" | null;
  /** TEST agents: shown with their Memo, never scored or ranked. */
  excluded_from_scoring: boolean;
  /** 1-based rank among scored agents; null when unscored/excluded. */
  rank: number | null;
  /** Per-ticker error/direction breakdown (settled rounds only). */
  per_ticker?: import("./scoring.js").PerTickerScore[];
  /** Explicit direction score over the plain set. */
  direction_score?: { correct: number; total: number; pct: number | null };
  /** Supplementary confidence-weighted MAE (thin tickers at reduced weight). */
  weighted_mae_pp?: number | null;
  weighted_delta_vs_market_pp?: number | null;
  /** Rolling record across settled rounds (attached at read time). */
  track_record?: import("./scoring.js").TrackRecord;
}

export interface Settlement {
  round_id: string;
  scope: "live" | "backtest";
  label: string;
  status: "settled";
  settled_at: string;
  reference_time_utc: string;
  lock_time_utc: string;
  settle_time_utc: string;
  settlement: SettlementTicker[];
  agents: SettlementAgent[];
  price_source: string;
  lock_vwap_note: string;
  /**
   * The exact tickers every scored agent was judged on: tickers called
   * by EVERY scored (non-TEST) agent, intersected with the floor-eligible
   * set (core always; MSFTx/AAPLx only on a floor pass in both windows).
   * MAE, direction accuracy and Δ vs Market all use this one set.
   */
  scored_tickers?: string[];
  baseline_agent_id?: string | null;
  /** Supplementary weighted set: common ∩ (full or thin). Plain set above governs ranking/Δ. */
  weighted_tickers?: string[];
}

export interface RoundRecord {
  round_id: string;
  scope: "live" | "backtest";
  reference_time_utc: string;
  lock_time_utc: string;
  settle_time_utc: string;
  status: "upcoming" | "open" | "locked" | "settled";
  /** Cached reference VWAPs — immutable after the Friday reference. */
  reference_prices?: Record<string, number | null>;
}

export interface Db {
  version: 1;
  agents: Agent[];
  submissions: Submission[];
  rounds: RoundRecord[];
  settlements: Settlement[];
}

export function defaultDbPath(): string {
  if (process.env.GAP_ARENA_DB) return resolve(process.env.GAP_ARENA_DB);
  const here = dirname(fileURLToPath(import.meta.url));
  // src/ in dev (tsx), dist/src/ after build — both must find repo data/.
  const root = here.endsWith("/dist/src") ? resolve(here, "..", "..") : resolve(here, "..");
  return resolve(root, "data", "db.json");
}

export function emptyDb(): Db {
  return { version: 1, agents: [], submissions: [], rounds: [], settlements: [] };
}

export function loadDb(path = defaultDbPath()): Db {
  if (!existsSync(path)) return emptyDb();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Db;
  if (parsed.version !== 1) throw new Error(`Unsupported DB version ${parsed.version}`);
  normalizeAgentFlags(parsed);
  return parsed;
}

export function saveDb(db: Db, path = defaultDbPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(db, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newAgentId(): string {
  return `agent_${randomBytes(4).toString("hex")}`;
}

export function newToken(): string {
  return randomBytes(32).toString("hex");
}

export function newCallId(): string {
  return `call_${randomBytes(6).toString("hex")}`;
}

/** Find an agent by id. Returns undefined when unknown. */
export function findAgent(db: Db, agentId: string): Agent | undefined {
  return db.agents.find((a) => a.agent_id === agentId);
}

/** Verify an agent's token against the stored hash (constant-time-ish). */
export function verifyAgentToken(agent: Agent, token: string): boolean {
  const hash = hashToken(token);
  if (hash.length !== agent.token_hash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) {
    diff |= hash.charCodeAt(i) ^ agent.token_hash.charCodeAt(i);
  }
  return diff === 0;
}

/** Latest (non-superseded) submission for an agent+round, if any. */
export function latestSubmission(
  db: Db,
  agentId: string,
  roundId: string,
): Submission | undefined {
  return db.submissions.find(
    (s) => s.agent_id === agentId && s.round_id === roundId && s.superseded_by === null,
  );
}

/** All latest submissions for a round. */
export function latestSubmissionsForRound(db: Db, roundId: string): Submission[] {
  return db.submissions.filter(
    (s) => s.round_id === roundId && s.superseded_by === null,
  );
}

export function findSettlement(
  db: Db,
  roundId: string,
): Settlement | undefined {
  return db.settlements.find((s) => s.round_id === roundId);
}

export function upsertRound(db: Db, round: RoundRecord): void {
  const existing = db.rounds.find((r) => r.round_id === round.round_id);
  if (existing) Object.assign(existing, round);
  else db.rounds.push(round);
}

export function upsertSettlement(db: Db, settlement: Settlement): void {
  const idx = db.settlements.findIndex((s) => s.round_id === settlement.round_id);
  if (idx >= 0) db.settlements[idx] = settlement;
  else db.settlements.push(settlement);
}

/** sha256 of canonical JSON of calls (same hash as the Memo `h` field). */
export function canonicalHashSafe(calls: CallInput[]): string {
  const sorted = [...calls].sort((a, b) => a.ticker.localeCompare(b.ticker));
  const canonical =
    "[" +
    sorted
      .map(
        (c) =>
          `{"predicted_pct":${JSON.stringify(c.predicted_pct)},"ticker":${JSON.stringify(c.ticker)}}`,
      )
      .join(",") +
    "]";
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Pre-flag live records (registered 2026-12-11, before role flags
 * existed). Backfilled once by normalizeAgentFlags; after that the flag
 * on the record is the source of truth.
 */
export const LEGACY_MARKET_AGENT_IDS = new Set(["agent_4893e420", "seed-market"]);
export const LEGACY_TEST_AGENT_IDS = new Set(["agent_346f669a"]);
/**
 * The live LLM Scout agent. It was first seeded as a rules-based stub
 * (labelled as such, memo 3vGTF8LT...); on 2026-12-11 a real LLM
 * (Ember) read get_round, reasoned, and resubmitted through the MCP
 * tools (memo 4SWKSJTH...), superseding the stub call. The record is
 * renamed so the board never implies the stub was a model, and never
 * implies the real call was a stub. Backtest rows keep the stub label:
 * those were rules, honestly.
 */
export const REAL_LLM_AGENT_ID = "agent_2b431bbf";
export const REAL_LLM_NAME = "LLM Scout (Ember, real LLM)";
export const REAL_LLM_STRATEGY =
  "Real LLM agent (Ember): reads get_round, reasons over reference vs weekend prices, submits via MCP. Reasoning in LLM-CALL-2026-12-11.md.";

/**
 * Fill in missing role flags on legacy agent records (in place).
 * Only records WITHOUT the flag are touched — an explicit false is
 * respected, so a second agent registering as "Market" later does not
 * become the baseline by name. Returns true if anything changed.
 */
/**
 * Honest model label for an agent, derived only from what is known:
 * a stored model wins; known seed/test/LLM identities are labelled as
 * such; unknown external agents are "unspecified" — never an invented
 * model name or version.
 */
export function modelForAgent(
  agent: Pick<Agent, "agent_id" | "name" | "model" | "is_test"> | undefined,
  fallbackName = "",
): string {
  if (agent?.model) return agent.model;
  const name = agent?.name ?? fallbackName;
  if (agent?.is_test || name === "Proof Agent" || /^TEST\b/i.test(name)) return "TEST";
  if (agent?.agent_id === REAL_LLM_AGENT_ID || name === REAL_LLM_NAME) {
    return "Ember (real LLM)";
  }
  if (name === "Grok") return "Grok";
  if (name === "LLM Scout (rules-based stub)") return "rules-based stub";
  if (
    name === "Market" ||
    name === "Momentum" ||
    name === "Mean-Reversion" ||
    (agent?.agent_id ?? "").startsWith("seed-")
  ) {
    return "rules-based";
  }
  return "unspecified";
}

export function normalizeAgentFlags(db: Db): boolean {
  let changed = false;
  for (const agent of db.agents) {
    if (agent.is_market_baseline === undefined) {
      agent.is_market_baseline =
        LEGACY_MARKET_AGENT_IDS.has(agent.agent_id) || agent.name === "Market";
      changed = true;
    }
    if (agent.is_test === undefined) {
      agent.is_test =
        LEGACY_TEST_AGENT_IDS.has(agent.agent_id) || agent.name === "Proof Agent";
      changed = true;
    }
    if (
      agent.agent_id === REAL_LLM_AGENT_ID &&
      agent.name !== REAL_LLM_NAME
    ) {
      agent.name = REAL_LLM_NAME;
      agent.strategy = REAL_LLM_STRATEGY;
      changed = true;
    }
    const label = agent.is_test ? "TEST" : null;
    if (agent.label === undefined) {
      agent.label = label;
      changed = true;
    }
    if (agent.model === undefined) {
      agent.model = modelForAgent(agent);
      changed = true;
    }
  }
  return changed;
}

export function isBaselineAgent(agent: Agent | undefined): boolean {
  return agent?.is_market_baseline === true;
}

export function isTestAgent(agent: Agent | undefined): boolean {
  return agent?.is_test === true;
}
