/**
 * Gap Call Arena — durable storage for the deployed HTTP server.
 *
 * The local/stdio server uses a JSON file DB (src/db.ts). On Vercel the
 * filesystem is ephemeral, so the deployed functions keep the same
 * logical DB in a PRIVATE Vercel Blob store (`gap-call-arena-db`), one
 * entity per path (v2 layout):
 *
 *   arena/v2/agents/{agent_id}.json            one Agent record
 *   arena/v2/calls/{round_id}/{agent_id}.json  that agent's submissions
 *                                              for the round (incl.
 *                                              superseded history)
 *   arena/v2/rounds/{round_id}.json            round record / ref prices
 *   arena/v2/settlements/{round_id}.json       settlement
 *   arena/v2/meta.json                         layout marker (last)
 *   arena/signer.json                          Memo signer secret (private)
 *   arena/db.json                              LEGACY single-file DB,
 *                                              kept untouched as the
 *                                              legacy backup
 *
 * Why: the old layout rewrote one shared arena/db.json after every
 * request — concurrent requests were last-write-wins and could erase
 * each other's registrations/submissions. Now a request loads the
 * union of the per-entity blobs (list by prefix + parallel get), runs
 * the exact same ArenaService against a per-request /tmp snapshot, and
 * writes back ONLY the entity blobs that changed. Two agents submitting
 * in parallel touch disjoint blobs, so both survive; there is no
 * shared index blob on the submit/register path to race on.
 *
 * Initialisation: if arena/v2/meta.json is absent, the legacy
 * arena/db.json (or, on a truly first run, the published BACKTEST
 * leaderboard) is unioned with any partial v2 entities, role flags
 * are normalised (Market baseline / Proof Agent TEST), every entity
 * is written, and meta.json is written last — so a crashed first run
 * simply reruns idempotently on the next request. No Memo signature
 * is dropped: the whole legacy DB is carried over entity by entity.
 *
 * Remaining consistency limits, stated plainly:
 * - Blob list/read is eventually consistent (~30s observed live
 *   2026-12-11): a just-written entity may not appear in another
 *   instance's list immediately. A warm instance unions its last-known
 *   snapshot, so it always sees its own writes; other instances catch
 *   up when the list does. Nothing is lost — visibility lags.
 * - Two simultaneous resubmissions by the SAME agent for the same round
 *   write the same calls blob: last-write-wins for that agent only
 *   (both Memos exist on chain; one stored call wins).
 * - No deletions exist in the app, so there are no tombstones; removing
 *   an entity blob by hand would resurrect it from a warm instance's
 *   union until that instance recycles.
 *
 * The Memo signer keypair secret lives only in the private blob
 * (`arena/signer.json`); it is written to /tmp (mode 0600) for signing
 * and never appears in the repo, env vars, or logs. Only its public
 * key is exposed (health API) so it can be funded with devnet SOL.
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { get, list, put } from "@vercel/blob";
import { Keypair } from "@solana/web3.js";
import { BACKTEST_ROUNDS } from "./config.js";
import {
  canonicalHashSafe,
  emptyDb,
  hashToken,
  modelForAgent,
  normalizeAgentFlags,
  type Agent,
  type Db,
  type RoundRecord,
  type Settlement,
  type Submission,
} from "./db.js";
import { randomBytes } from "node:crypto";

export const DB_BLOB_PATH = "arena/db.json"; // legacy, backup only
export const SIGNER_BLOB_PATH = "arena/signer.json";
export const V2_PREFIX = "arena/v2/";
export const META_BLOB_PATH = "arena/v2/meta.json";
export const TMP_SIGNER_PATH = "/tmp/gap-arena-signer.json";

export const agentBlobPath = (agentId: string) =>
  `arena/v2/agents/${agentId}.json`;
export const callsBlobPath = (roundId: string, agentId: string) =>
  `arena/v2/calls/${roundId}/${agentId}.json`;
export const roundBlobPath = (roundId: string) =>
  `arena/v2/rounds/${roundId}.json`;
export const settlementBlobPath = (roundId: string) =>
  `arena/v2/settlements/${roundId}.json`;

interface LeaderboardRoundJson {
  round_id: string;
  scope: string;
  status: string;
  reference_time_utc: string;
  lock_time_utc: string;
  settle_time_utc: string;
  label?: string;
  settlement?: Settlement["settlement"];
  agents: Settlement["agents"];
}

/** Build the initial DB from the published leaderboard (BACKTEST rounds). */
function loadPublishedLeaderboard(): { rounds: LeaderboardRoundJson[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), "web", "data", "leaderboard.json"),
    resolve(here, "..", "web", "data", "leaderboard.json"),
    resolve(here, "..", "..", "web", "data", "leaderboard.json"),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  }
  throw new Error(`published leaderboard not found (tried ${candidates.join(", ")})`);
}

export function initialDbFromLeaderboard(
  data: { rounds: LeaderboardRoundJson[] } = loadPublishedLeaderboard(),
): Db {
  const db = emptyDb();
  const seenAgents = new Set<string>();
  for (const round of data.rounds) {
    if (round.scope !== "backtest" || !round.settlement) continue;
    for (const agent of round.agents) {
      if (!seenAgents.has(agent.agent_id)) {
        seenAgents.add(agent.agent_id);
        db.agents.push({
          agent_id: agent.agent_id,
          name: agent.name,
          model: agent.model ?? modelForAgent(undefined, agent.name),
          strategy: agent.strategy,
          // Backtest seed agents cannot submit live: hash of a discarded
          // random value, so no token exists for these ids.
          token_hash: hashToken(randomBytes(32).toString("hex")),
          created_at: round.reference_time_utc,
          is_market_baseline: agent.name === "Market",
          is_test: false,
          label: null,
        });
      }
      db.submissions.push({
        call_id: `call_backtest_${round.round_id}_${agent.agent_id}`,
        agent_id: agent.agent_id,
        round_id: round.round_id,
        scope: "backtest",
        calls: agent.calls,
        calls_hash: canonicalHashSafe(agent.calls),
        memo_signature: agent.memo_signature,
        memo_payload: null,
        memo_block_time: null,
        explorer_url: agent.memo_explorer_url,
        verified_before_lock: agent.verified_before_lock,
        submitted_at: round.lock_time_utc,
        superseded_by: null,
      });
    }
    db.settlements.push({
      round_id: round.round_id,
      scope: "backtest",
      label: "BACKTEST",
      status: "settled",
      settled_at: round.settle_time_utc,
      reference_time_utc: round.reference_time_utc,
      lock_time_utc: round.lock_time_utc,
      settle_time_utc: round.settle_time_utc,
      settlement: round.settlement,
      agents: round.agents.map((a, i) => ({
        ...a,
        is_test: a.is_test ?? false,
        label: a.label ?? null,
        excluded_from_scoring: a.excluded_from_scoring ?? false,
        rank: a.rank ?? (a.mae_pp !== null ? i + 1 : null),
      })),
      scored_tickers: round.settlement
        .filter((r) => r.scored)
        .map((r) => r.ticker),
      baseline_agent_id:
        round.agents.find((a) => a.is_market_baseline)?.agent_id ?? null,
      price_source: "geckoterminal",
      lock_vwap_note:
        "Market baseline = 5-minute VWAP ending at the lock minute (Mon 01:00 UTC) implied gap per ticker.",
    });
  }
  // Sanity: every configured backtest round should be present.
  for (const r of BACKTEST_ROUNDS) {
    if (!db.settlements.some((s) => s.round_id === r.roundId)) {
      console.error(`initial DB: missing backtest settlement ${r.roundId}`);
    }
  }
  return db;
}

/**
 * Union-merge two DB snapshots. Blob reads are eventually consistent
 * (verified live 2026-12-11: a submission took ~30s to appear), so a
 * stale download must never erase submissions a warm instance already
 * has in /tmp. Agents/submissions/settlements/rounds merge by id.
 */
export function mergeDb(a: Db, b: Db): Db {
  const byId = <T,>(xs: T[], ys: T[], key: (x: T) => string): T[] => {
    const map = new Map<string, T>();
    for (const x of xs) map.set(key(x), x);
    for (const y of ys) map.set(key(y), y);
    return [...map.values()];
  };
  const submissions = byId(a.submissions, b.submissions, (s) => s.call_id).map((s) => {
    const other = [...a.submissions, ...b.submissions].find(
      (x) => x.call_id === s.call_id && x.superseded_by !== null,
    );
    return other ? { ...s, superseded_by: other.superseded_by } : s;
  });
  const agents = byId(a.agents, b.agents, (x) => x.agent_id).map((agent) => {
    const other = [...a.agents, ...b.agents].find(
      (x) => x.agent_id === agent.agent_id,
    );
    return {
      ...agent,
      model: agent.model ?? other?.model,
      is_market_baseline: agent.is_market_baseline ?? other?.is_market_baseline,
      is_test: agent.is_test ?? other?.is_test,
      label: agent.label ?? other?.label,
    };
  });
  return {
    version: 1,
    agents,
    submissions,
    rounds: byId(a.rounds, b.rounds, (x) => x.round_id),
    settlements: byId(a.settlements, b.settlements, (x) => x.round_id),
  };
}


/** Minimal blob backend so tests can run the store in memory. */
export interface BlobBackend {
  getText(path: string): Promise<string | null>;
  putText(path: string, text: string): Promise<void>;
  listPaths(prefix: string): Promise<string[]>;
  /**
   * Optional bulk read. When present, loadDb fetches every entity in
   * ONE batch request instead of list + per-blob gets. Missing paths
   * map to null.
   */
  batchGet?(paths: string[]): Promise<Map<string, string | null>>;
}

export const vercelBlobBackend: BlobBackend = {
  async getText(path) {
    const result = await get(path, { access: "private", useCache: false });
    if (!result || result.statusCode !== 200 || !result.stream) return null;
    return await new Response(result.stream).text();
  },
  async putText(path, text) {
    await put(path, text, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
      cacheControlMaxAge: 0,
    });
  },
  async listPaths(prefix) {
    const paths: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, limit: 1000, cursor });
      for (const blob of page.blobs) paths.push(blob.pathname);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return paths;
  },
};

/** In-memory backend for tests (optional artificial latency). */
export class MemoryBlobBackend implements BlobBackend {
  readonly store = new Map<string, string>();
  readonly putLog: string[] = [];
  constructor(private readonly delayMs = 0) {}
  private async delay(): Promise<void> {
    if (this.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
  }
  async getText(path: string): Promise<string | null> {
    await this.delay();
    return this.store.get(path) ?? null;
  }
  async putText(path: string, text: string): Promise<void> {
    await this.delay();
    this.putLog.push(path);
    this.store.set(path, text);
  }
  async listPaths(prefix: string): Promise<string[]> {
    await this.delay();
    return [...this.store.keys()].filter((p) => p.startsWith(prefix));
  }
}

/** Split a Db into its per-entity blob payloads (path -> JSON text). */
export function dbToEntities(db: Db): Map<string, string> {
  const out = new Map<string, string>();
  for (const agent of db.agents) {
    out.set(agentBlobPath(agent.agent_id), JSON.stringify(agent));
  }
  const callsByKey = new Map<string, Submission[]>();
  for (const sub of db.submissions) {
    const key = callsBlobPath(sub.round_id, sub.agent_id);
    const arr = callsByKey.get(key) ?? [];
    arr.push(sub);
    callsByKey.set(key, arr);
  }
  for (const [path, subs] of callsByKey) out.set(path, JSON.stringify(subs));
  for (const round of db.rounds) {
    out.set(roundBlobPath(round.round_id), JSON.stringify(round));
  }
  for (const settlement of db.settlements) {
    out.set(settlementBlobPath(settlement.round_id), JSON.stringify(settlement));
  }
  return out;
}

/** Reassemble a Db from per-entity blob payloads (union of all blobs). */
export function entitiesToDb(entities: Map<string, string>): Db {
  const db = emptyDb();
  for (const [path, text] of [...entities.entries()].sort()) {
    if (path.startsWith("arena/v2/agents/")) {
      db.agents.push(JSON.parse(text) as Agent);
    } else if (path.startsWith("arena/v2/calls/")) {
      db.submissions.push(...(JSON.parse(text) as Submission[]));
    } else if (path.startsWith("arena/v2/rounds/")) {
      db.rounds.push(JSON.parse(text) as RoundRecord);
    } else if (path.startsWith("arena/v2/settlements/")) {
      db.settlements.push(JSON.parse(text) as Settlement);
    }
    // meta.json and anything unknown: ignored, never fatal.
  }
  return db;
}

export class PerEntityBlobStore {
  constructor(private readonly backend: BlobBackend) {}

  /** Write every entity + the layout marker last. */
  async writeAll(db: Db): Promise<string[]> {
    const entities = dbToEntities(db);
    await Promise.all(
      [...entities.entries()].map(([path, text]) => this.backend.putText(path, text)),
    );
    await this.backend.putText(
      META_BLOB_PATH,
      JSON.stringify({
        version: 2,
        layout: "per-entity",
        initialized_at: new Date().toISOString(),
        counts: {
          agents: db.agents.length,
          submissions: db.submissions.length,
          rounds: db.rounds.length,
          settlements: db.settlements.length,
        },
      }),
    );
    return [...entities.keys(), META_BLOB_PATH];
  }

  /**
   * Load the union of all entities. Initialises from the legacy
   * single-file DB (or the published BACKTEST data on first run) when
   * the v2 layout marker is absent.
   */
  async loadDb(): Promise<{ db: Db; initialized: boolean; entityCount: number }> {
    const paths = await this.backend.listPaths(V2_PREFIX);
    const entities = new Map<string, string>();
    if (this.backend.batchGet) {
      // One batch request for every entity (HTTP backend) instead of
      // list + N parallel gets.
      const batch = await this.backend.batchGet(paths);
      for (const [path, text] of batch) {
        if (text !== null) entities.set(path, text);
      }
    } else {
      await Promise.all(
        paths.map(async (path) => {
          const text = await this.backend.getText(path);
          if (text !== null) entities.set(path, text);
        }),
      );
    }
    if (entities.has(META_BLOB_PATH)) {
      return { db: entitiesToDb(entities), initialized: false, entityCount: entities.size };
    }
    // No marker: first run or a crashed/partial initialisation. Union the
    // legacy DB with whatever v2 entities already landed (v2 wins per
    // entity), normalise role flags, write everything, marker last.
    const legacyText = await this.backend.getText(DB_BLOB_PATH);
    const legacy: Db = legacyText
      ? (JSON.parse(legacyText) as Db)
      : initialDbFromLeaderboard();
    const db = mergeDb(legacy, entitiesToDb(entities));
    normalizeAgentFlags(db);
    await this.writeAll(db);
    return { db, initialized: true, entityCount: dbToEntities(db).size + 1 };
  }

  /**
   * Persist only what changed between two snapshots. Concurrent
   * requests for different agents write disjoint paths — no shared
   * blob is ever rewritten on the register/submit path.
   */
  async saveDiff(before: Db, after: Db): Promise<string[]> {
    const beforeEntities = dbToEntities(before);
    const afterEntities = dbToEntities(after);
    const changed: Array<[string, string]> = [];
    for (const [path, text] of afterEntities) {
      if (beforeEntities.get(path) !== text) changed.push([path, text]);
    }
    await Promise.all(
      changed.map(([path, text]) => this.backend.putText(path, text)),
    );
    return changed.map(([path]) => path);
  }
}


/**
 * Storage backend selected via STORAGE_BACKEND env: "remote" selects the
 * HTTP storage service (GAP_STORAGE_URL + GAP_STORAGE_TOKEN required —
 * selection fails loudly when either is missing). Anything else keeps
 * Vercel Blob (default). The import is dynamic so the Blob path never
 * depends on the HTTP backend code.
 */
export type StorageBackendName = "remote" | "blob";

export function storageBackendName(
  env: NodeJS.ProcessEnv = process.env,
): StorageBackendName {
  return env.STORAGE_BACKEND?.trim().toLowerCase() === "remote" ? "remote" : "blob";
}

export async function selectBackend(
  env: NodeJS.ProcessEnv = process.env,
): Promise<BlobBackend> {
  if (storageBackendName(env) === "remote") {
    const { RemoteStorageBackend } = await import("./remote-store.js");
    return RemoteStorageBackend.fromEnv(env);
  }
  return vercelBlobBackend;
}

let storePromise: Promise<PerEntityBlobStore> | null = null;
let backendPromise: Promise<BlobBackend> | null = null;

export function getBackend(): Promise<BlobBackend> {
  backendPromise ??= selectBackend();
  return backendPromise;
}

export function getStore(): Promise<PerEntityBlobStore> {
  storePromise ??= getBackend().then((b) => new PerEntityBlobStore(b));
  return storePromise;
}

/** Warm-instance union cache: this instance always sees its own writes. */
let lastKnownDb: Db | null = null;
const baselines = new Map<string, Db>();

/**
 * Short-lived read cache for loadDb (per warm instance): back-to-back
 * requests on one instance reuse the
 * last load for STORAGE_READ_CACHE_MS (default 3000ms) instead of
 * re-fetching every entity. Consistency: a cached read can be up to
 * the TTL stale w.r.t. OTHER instances' writes — the same class of
 * lag Blob list eventual consistency already imposed (~30s observed),
 * only shorter. This instance's own writes invalidate the cache and
 * are always visible via the lastKnownDb union below, so read-your-
 * own-writes still holds. Set STORAGE_READ_CACHE_MS=0 to disable.
 */
export function readCacheMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.STORAGE_READ_CACHE_MS ?? "3000");
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

let readCache: { db: Db; at: number } | null = null;

export function invalidateReadCache(): void {
  readCache = null;
}

function cloneDb(db: Db): Db {
  return JSON.parse(JSON.stringify(db)) as Db;
}

/**
 * Load the DB union into a per-request /tmp snapshot for ArenaService.
 * Returns the snapshot path; pass it to syncDbUp afterwards.
 */
export async function syncDbDown(): Promise<string> {
  const ttl = readCacheMs();
  let db: Db;
  if (readCache && ttl > 0 && Date.now() - readCache.at < ttl) {
    db = cloneDb(readCache.db);
  } else {
    const store = await getStore();
    ({ db } = await store.loadDb());
    readCache = { db: cloneDb(db), at: Date.now() };
  }
  const merged = lastKnownDb ? mergeDb(lastKnownDb, db) : db;
  // Normalise BEFORE taking the baseline: derived fields (role flags,
  // model labels) must not make every agent blob look "changed" on
  // every request — that would rewrite shared agent blobs and break
  // the disjoint-writes property. They are re-derived on each load.
  normalizeAgentFlags(merged);
  const tmpPath = `/tmp/gap-arena-db-${randomBytes(6).toString("hex")}.json`;
  baselines.set(tmpPath, cloneDb(merged));
  const snapshot = cloneDb(merged);
  writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  lastKnownDb = cloneDb(snapshot);
  return tmpPath;
}

/** Write back only the entity blobs that changed during the request. */
export async function syncDbUp(tmpPath?: string): Promise<string[]> {
  const path = tmpPath ?? [...baselines.keys()].at(-1);
  if (!path || !existsSync(path)) return [];
  try {
    const current = JSON.parse(readFileSync(path, "utf8")) as Db;
    const baseline = baselines.get(path) ?? emptyDb();
    const store = await getStore();
    const written = await store.saveDiff(baseline, current);
    if (written.length > 0) invalidateReadCache();
    lastKnownDb = lastKnownDb ? mergeDb(lastKnownDb, current) : cloneDb(current);
    return written;
  } finally {
    baselines.delete(path);
    try { unlinkSync(path); } catch { /* already gone */ }
  }
}

/**
 * Ensure the Memo signer exists. Generates it once, stores the secret
 * only in the private blob, writes it to /tmp for signing, and returns
 * the public key (safe to expose for funding).
 */
export async function ensureSigner(): Promise<string> {
  if (existsSync(TMP_SIGNER_PATH)) {
    process.env.SOLANA_KEYPAIR_PATH = TMP_SIGNER_PATH;
    const secret = JSON.parse(readFileSync(TMP_SIGNER_PATH, "utf8")) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(secret)).publicKey.toBase58();
  }
  const backend = await getBackend();
  const existing = await backend.getText(SIGNER_BLOB_PATH);
  let secret: number[];
  if (existing) {
    secret = JSON.parse(existing) as number[];
  } else {
    const kp = Keypair.generate();
    secret = Array.from(kp.secretKey);
    await backend.putText(SIGNER_BLOB_PATH, JSON.stringify(secret));
  }
  writeFileSync(TMP_SIGNER_PATH, JSON.stringify(secret), { mode: 0o600 });
  process.env.SOLANA_KEYPAIR_PATH = TMP_SIGNER_PATH;
  return Keypair.fromSecretKey(Uint8Array.from(secret)).publicKey.toBase58();
}
