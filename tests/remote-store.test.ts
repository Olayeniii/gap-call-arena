/**
 * Remote storage backend tests.
 * A real node:http mock implements the storage contract; tests prove
 * get/put/list/batch, the bearer auth header, retry behaviour,
 * env-switch selection, the loadDb batch path, and read-cache
 * invalidation semantics.
 */
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PerEntityBlobStore,
  dbToEntities,
  invalidateReadCache,
  readCacheMs,
  selectBackend,
  storageBackendName,
  vercelBlobBackend,
} from "../src/blob-store.js";
import { emptyDb, hashToken } from "../src/db.js";
import { RemoteStorageBackend } from "../src/remote-store.js";

const TOKEN = "test-token-not-a-secret";

interface MockState {
  store: Map<string, string>;
  authHeaders: Array<string | undefined>;
  batchCalls: number;
  getCalls: number;
  failNextGets: number;
}

let server: Server;
let baseUrl: string;
let state: MockState;

beforeAll(async () => {
  state = {
    store: new Map(),
    authHeaders: [],
    batchCalls: 0,
    getCalls: 0,
    failNextGets: 0,
  };
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    state.authHeaders.push(req.headers.authorization);
    const send = (code: number, body: string, type = "text/plain") => {
      res.writeHead(code, { "content-type": type });
      res.end(body);
    };
    if (url.pathname === "/healthz") return send(200, "ok");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return send(401, "unauthorized");
    }
    if (url.pathname === "/v1/list") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const paths = [...state.store.keys()].filter((p) => p.startsWith(prefix));
      return send(200, JSON.stringify({ paths }), "application/json");
    }
    if (url.pathname === "/v1/get") {
      state.getCalls++;
      if (state.failNextGets > 0) {
        state.failNextGets--;
        return send(503, "temporarily unavailable");
      }
      const path = url.searchParams.get("path") ?? "";
      const text = state.store.get(path);
      return text === undefined ? send(404, "not found") : send(200, text);
    }
    if (url.pathname === "/v1/batch-get" && req.method === "POST") {
      state.batchCalls++;
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { paths } = JSON.parse(body) as { paths: string[] };
        const entities: Record<string, string | null> = {};
        for (const p of paths) entities[p] = state.store.get(p) ?? null;
        send(200, JSON.stringify({ entities }), "application/json");
      });
      return;
    }
    if (url.pathname === "/v1/put" && req.method === "PUT") {
      const path = url.searchParams.get("path") ?? "";
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        state.store.set(path, body);
        send(200, JSON.stringify({ ok: true }), "application/json");
      });
      return;
    }
    return send(404, "unknown route");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no mock port");
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

function backend(): RemoteStorageBackend {
  return new RemoteStorageBackend({ baseUrl, token: TOKEN, backoffMs: 1 });
}

describe("Remote storage backend contract", () => {
  it("put/get/list round-trip with bearer auth on every request", async () => {
    const b = backend();
    await b.putText("arena/v2/agents/agent_x.json", '{"agent_id":"agent_x"}');
    await b.putText("arena/v2/meta.json", '{"version":2}');
    expect(await b.getText("arena/v2/agents/agent_x.json")).toBe(
      '{"agent_id":"agent_x"}',
    );
    expect(await b.getText("arena/v2/agents/missing.json")).toBeNull();
    const paths = await b.listPaths("arena/v2/");
    expect(paths.sort()).toEqual([
      "arena/v2/agents/agent_x.json",
      "arena/v2/meta.json",
    ]);
    expect(state.authHeaders.length).toBeGreaterThan(0);
    expect(state.authHeaders.every((h) => h === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("batchGet returns text for present paths and null for missing", async () => {
    const b = backend();
    const batch = await b.batchGet([
      "arena/v2/agents/agent_x.json",
      "arena/v2/agents/nope.json",
    ]);
    expect(batch.get("arena/v2/agents/agent_x.json")).toBe(
      '{"agent_id":"agent_x"}',
    );
    expect(batch.get("arena/v2/agents/nope.json")).toBeNull();
  });

  it("retries 5xx then succeeds; 401 fails fast without retry", async () => {
    const b = backend();
    state.failNextGets = 2;
    const before = state.getCalls;
    expect(await b.getText("arena/v2/meta.json")).toBe('{"version":2}');
    expect(state.getCalls - before).toBe(3); // 2 failures + 1 success

    const bad = new RemoteStorageBackend({ baseUrl, token: "wrong", backoffMs: 1 });
    const beforeBad = state.getCalls;
    await expect(bad.getText("arena/v2/meta.json")).rejects.toThrow(/401/);
    expect(state.getCalls - beforeBad).toBe(0); // rejected before get handler
  });

  it("constructor fails loudly without URL or token", () => {
    expect(() => new RemoteStorageBackend({ baseUrl: "", token: TOKEN })).toThrow(
      /GAP_STORAGE_URL/,
    );
    expect(() => new RemoteStorageBackend({ baseUrl, token: "" })).toThrow(
      /GAP_STORAGE_TOKEN/,
    );
  });
});

describe("env-switch backend selection", () => {
  it("defaults to blob; remote only when STORAGE_BACKEND=remote", async () => {
    expect(storageBackendName({})).toBe("blob");
    expect(storageBackendName({ STORAGE_BACKEND: "blob" })).toBe("blob");
    expect(storageBackendName({ STORAGE_BACKEND: "remote" })).toBe("remote");
    expect(await selectBackend({})).toBe(vercelBlobBackend);
    const remote = await selectBackend({
      STORAGE_BACKEND: "remote",
      GAP_STORAGE_URL: baseUrl,
      GAP_STORAGE_TOKEN: TOKEN,
    });
    expect(remote).toBeInstanceOf(RemoteStorageBackend);
  });

  it("remote selected but env pair missing -> loud failure", async () => {
    await expect(selectBackend({ STORAGE_BACKEND: "remote" })).rejects.toThrow(
      /GAP_STORAGE_URL/,
    );
    await expect(
      selectBackend({ STORAGE_BACKEND: "remote", GAP_STORAGE_URL: baseUrl }),
    ).rejects.toThrow(/GAP_STORAGE_TOKEN/);
  });
});

describe("PerEntityBlobStore over remote backend", () => {
  it("loadDb uses ONE batch-get for all entities (no per-blob gets)", async () => {
    const db = emptyDb();
    db.agents.push({
      agent_id: "agent_r1",
      name: "Remote Agent",
      model: "rules-based",
      strategy: "test",
      token_hash: hashToken("tok"),
      created_at: "2026-12-12T00:00:00Z",
      is_market_baseline: false,
      is_test: false,
      label: null,
    });
    db.submissions.push({
      call_id: "call_r1",
      agent_id: "agent_r1",
      round_id: "2026-12-11",
      scope: "live",
      calls: [{ ticker: "NVDAx", predicted_pct: 1.5 }],
      calls_hash: "h",
      memo_signature: "sig",
      memo_payload: null,
      memo_block_time: 1,
      explorer_url: null,
      verified_before_lock: true,
      submitted_at: "2026-12-12T00:00:00Z",
      superseded_by: null,
    });
    const store = new PerEntityBlobStore(backend());
    const written = await store.writeAll(db);
    expect(written).toContain("arena/v2/meta.json");

    const batchBefore = state.batchCalls;
    const getsBefore = state.getCalls;
    const { db: loaded, initialized } = await store.loadDb();
    expect(initialized).toBe(false);
    expect(loaded.agents.map((a) => a.agent_id)).toContain("agent_r1");
    expect(loaded.submissions).toHaveLength(1);
    expect(state.batchCalls - batchBefore).toBe(1);
    expect(state.getCalls - getsBefore).toBe(0);
    expect(dbToEntities(loaded).size).toBeGreaterThan(0);
  });

  it("saveDiff writes only changed entities", async () => {
    const store = new PerEntityBlobStore(backend());
    const { db } = await store.loadDb();
    const after = JSON.parse(JSON.stringify(db)) as typeof db;
    after.agents.push({
      agent_id: "agent_r2",
      name: "Second",
      model: "rules-based",
      strategy: "test",
      token_hash: hashToken("tok2"),
      created_at: "2026-12-12T00:00:00Z",
      is_market_baseline: false,
      is_test: false,
      label: null,
    });
    const written = await store.saveDiff(db, after);
    expect(written).toEqual(["arena/v2/agents/agent_r2.json"]);
  });
});

describe("read cache configuration", () => {
  it("defaults to 3000ms, honours override, 0/invalid disables", () => {
    expect(readCacheMs({})).toBe(3000);
    expect(readCacheMs({ STORAGE_READ_CACHE_MS: "5000" })).toBe(5000);
    expect(readCacheMs({ STORAGE_READ_CACHE_MS: "0" })).toBe(0);
    expect(readCacheMs({ STORAGE_READ_CACHE_MS: "junk" })).toBe(0);
    invalidateReadCache(); // must not throw
  });
});

describe("syncDbDown read cache (warm instance)", () => {
  it("second load within TTL skips the network; invalidation refetches", async () => {
    const { syncDbDown, syncDbUp } = await import("../src/blob-store.js");
    process.env.STORAGE_BACKEND = "remote";
    process.env.GAP_STORAGE_URL = baseUrl;
    process.env.GAP_STORAGE_TOKEN = TOKEN;
    process.env.STORAGE_READ_CACHE_MS = "60000";
    invalidateReadCache();

    const batchBefore = state.batchCalls;
    const first = await syncDbDown();
    await syncDbUp(first);
    expect(state.batchCalls - batchBefore).toBe(1);

    // Within TTL: served from the in-memory cache, no new batch-get.
    const second = await syncDbDown();
    await syncDbUp(second);
    expect(state.batchCalls - batchBefore).toBe(1);

    // A write (or explicit invalidation) forces a refetch.
    invalidateReadCache();
    const third = await syncDbDown();
    await syncDbUp(third);
    expect(state.batchCalls - batchBefore).toBe(2);

    delete process.env.STORAGE_BACKEND;
    delete process.env.GAP_STORAGE_URL;
    delete process.env.GAP_STORAGE_TOKEN;
    delete process.env.STORAGE_READ_CACHE_MS;
    invalidateReadCache();
  });
});
