/**
 * Audit fixes: REST error codes (404/400, never 500 for client
 * errors), scope/round agreement, unknown-round handling, MCP
 * malformed-JSON body, post-lock registration note, masthead clock
 * phases, and the fallback snapshot reveal invariant.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { LIVE_ROUND } from "../src/config.js";
import { emptyDb, type Db } from "../src/db.js";
import {
  ArenaService,
  BadRequestError,
  NotFoundError,
  httpStatusForError,
} from "../src/server.js";
import { sendError, type ApiResponse } from "../src/api-entries/_shared.js";
import mcpHandler from "../src/api-entries/mcp.js";

const BEFORE_LOCK = Date.UTC(2026, 11, 12, 12, 0, 0);
const AFTER_LOCK = Date.UTC(2026, 11, 14, 2, 0, 0);
const AFTER_SETTLE = Date.UTC(2026, 11, 14, 15, 0, 0);

function tmpDbPath(db: Db = emptyDb()): string {
  const path = join(mkdtempSync(join(tmpdir(), "gca-audit-")), "db.json");
  writeFileSync(path, JSON.stringify(db), "utf8");
  return path;
}

function serviceWithAgent(nowMs: () => number): ArenaService {
  const db = emptyDb();
  db.agents.push({
    agent_id: "agent_known",
    name: "Known Agent",
    model: "TestModel",
    strategy: "",
    token_hash: "x".repeat(64),
    created_at: "2026-12-11T22:00:00.000Z",
    is_market_baseline: false,
    is_test: false,
    label: null,
  });
  return new ArenaService({ dbPath: tmpDbPath(db), nowMs });
}

function mockRes(): ApiResponse & { bodyText: string } {
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    bodyText: "",
    setHeader() {},
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.bodyText = JSON.stringify(body);
      res.writableEnded = true;
    },
    end(body?: string) {
      res.bodyText = body ?? "";
      res.writableEnded = true;
    },
  };
  return res as unknown as ApiResponse & { bodyText: string };
}

describe("B1: not-found domain errors map to 404", () => {
  it("verify: unknown agent, unknown round, no submission are 404", async () => {
    const service = serviceWithAgent(() => AFTER_LOCK);
    await expect(service.verifyCall("agent_nope")).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.verifyCall("agent_known", "banana")).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.verifyCall("agent_known", LIVE_ROUND.roundId)).rejects.toThrow(
      /no submission/,
    );
    await expect(service.verifyCall("agent_known", LIVE_ROUND.roundId)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("leaderboard: unknown round is 404", () => {
    const service = serviceWithAgent(() => AFTER_LOCK);
    expect(() => service.getLeaderboard({ scope: "live", round_id: "banana" })).toThrow(
      NotFoundError,
    );
  });

  it("sendError writes 404/400 with the unchanged JSON shape, 500 otherwise", () => {
    const notFound = mockRes();
    sendError(notFound, new NotFoundError("unknown agent_id agent_nope"));
    expect(notFound.statusCode).toBe(404);
    expect(JSON.parse(notFound.bodyText)).toEqual({
      error: "unknown agent_id agent_nope",
      data_by: "CoinGecko API",
    });

    const bad = mockRes();
    sendError(bad, new BadRequestError("scope mismatch"));
    expect(bad.statusCode).toBe(400);

    const boom = mockRes();
    sendError(boom, new Error("storage down"));
    expect(boom.statusCode).toBe(500);
    expect(httpStatusForError(new NotFoundError("x"))).toBe(404);
    expect(httpStatusForError(new BadRequestError("x"))).toBe(400);
    expect(httpStatusForError(new Error("x"))).toBe(500);
  });
});

describe("B5: scope and round must agree", () => {
  it("explicit mismatch is a 400, both directions", () => {
    const service = serviceWithAgent(() => AFTER_LOCK);
    expect(() =>
      service.getLeaderboard({ scope: "backtest", round_id: LIVE_ROUND.roundId }),
    ).toThrow(BadRequestError);
    expect(() =>
      service.getLeaderboard({ scope: "live", round_id: "2026-12-07" }),
    ).toThrow(/does not match/);
  });

  it("matching scope works; omitted scope derives from the round", () => {
    const service = serviceWithAgent(() => AFTER_LOCK);
    const live = service.getLeaderboard({ scope: "live", round_id: LIVE_ROUND.roundId });
    expect(live.scope).toBe("live");
    const derived = service.getLeaderboard({ round_id: "2026-12-07" });
    expect(derived.scope).toBe("backtest");
    expect(derived.label).toBe("BACKTEST");
  });
});

describe("B6: unknown round and malformed MCP JSON", () => {
  it("getRound rejects an unknown round instead of serving the current one", async () => {
    const service = new ArenaService({
      dbPath: tmpDbPath(),
      nowMs: () => AFTER_LOCK,
      priceFetcher: async () => ({}),
      ohlcvFetcher: async () => ({ candles: [], source: "geckoterminal" as const }),
    });
    await expect(service.getRound("banana")).rejects.toBeInstanceOf(NotFoundError);
    // The REST entry maps this to 400 (see round.ts); pin the wiring.
    const roundEntry = readFileSync(
      new URL("../src/api-entries/round.ts", import.meta.url),
      "utf8",
    );
    expect(roundEntry).toContain("NotFoundError");
    expect(roundEntry).toContain("sendJson(res, 400");
    expect(roundEntry).toContain('queryParam(req, "round_id")');
  });

  it("POST /api/mcp with malformed JSON (string body) → 400 JSON body", async () => {
    const req = Readable.from([]) as Readable & Record<string, unknown>;
    req.method = "POST";
    req.headers = {};
    req.body = "{not json";
    const res = mockRes();
    await mcpHandler(req as never, res);
    expect(res.statusCode).toBe(400);
    const parsed = JSON.parse(res.bodyText) as {
      error: { code: number; message: string };
      data_by: string;
    };
    expect(parsed.error.code).toBe(-32700);
    expect(parsed.error.message).toMatch(/malformed JSON/);
    expect(parsed.data_by).toBe("CoinGecko API");
  });

  it("POST /api/mcp when the platform body getter throws → 400 JSON body", async () => {
    // Vercel behaviour for malformed application/json: the handler
    // starts, then reading req.body throws. Must still answer JSON.
    const req = Readable.from([]) as Readable & Record<string, unknown>;
    req.method = "POST";
    req.headers = {};
    Object.defineProperty(req, "body", {
      get() {
        throw new SyntaxError("Unexpected token in JSON");
      },
    });
    const res = mockRes();
    await mcpHandler(req as never, res);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.bodyText).error.code).toBe(-32700);
  });

  it("POST /api/mcp with malformed raw stream → 400 JSON body", async () => {
    const req = Readable.from(["{oops"]) as Readable & Record<string, unknown>;
    req.method = "POST";
    req.headers = {};
    req.body = undefined;
    const res = mockRes();
    await mcpHandler(req as never, res);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.bodyText).error.code).toBe(-32700);
  });
});

describe("B2: post-lock registration note", () => {
  it("before lock: no locked note; after lock: explicit note + submit refuses", async () => {
    const dbPath = tmpDbPath();
    const open = new ArenaService({ dbPath, nowMs: () => BEFORE_LOCK });
    const early = open.registerAgent("Early Agent");
    expect(early.current_round_locked).toBe(false);
    expect(early.note).toBeUndefined();

    const late = new ArenaService({ dbPath, nowMs: () => AFTER_LOCK });
    const reg = late.registerAgent("Late Agent");
    expect(reg.current_round_id).toBe(LIVE_ROUND.roundId);
    expect(reg.current_round_locked).toBe(true);
    expect(reg.note).toMatch(/Registration saved/);
    expect(reg.note).toMatch(/locked/);
    expect(reg.note).toMatch(/submit_call will refuse/);

    await expect(
      late.submitCall({
        agent_id: reg.agent_id,
        token: reg.token,
        round_id: LIVE_ROUND.roundId,
        calls: [{ ticker: "NVDAx", predicted_pct: 1 }],
      }),
    ).rejects.toThrow(/locked/);

    // No submission → never on the board, never scored.
    const board = late.getLeaderboard({ scope: "live" }) as {
      agents: Array<{ agent_id: string }>;
    };
    expect(board.agents.map((a) => a.agent_id)).not.toContain(reg.agent_id);
    expect(board.agents.map((a) => a.agent_id)).not.toContain(early.agent_id);
  });
});

describe("B3: masthead clock phases follow settlement evidence", () => {
  const js = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const REF_UTC = new Date("2026-12-11T21:00:00Z");
  const LOCK_UTC = new Date("2026-12-14T01:00:00Z");
  const SETTLE_UTC = new Date("2026-12-14T14:30:00Z");
  const phaseSlice = js.slice(js.indexOf("function clockPhase"), js.indexOf("function tickClock"));
  const clockPhase = new Function(
    "REF_UTC",
    "LOCK_UTC",
    "SETTLE_UTC",
    `${phaseSlice}; return clockPhase;`,
  )(REF_UTC, LOCK_UTC, SETTLE_UTC) as (now: Date, settled: boolean) => string;
  const settledSlice = js.slice(
    js.indexOf("function computeLiveSettled"),
    js.indexOf("function isLiveSettled"),
  );
  const computeLiveSettled = new Function(
    `${settledSlice}; return computeLiveSettled;`,
  )() as (round: unknown) => boolean;

  it("past settle time without a settlement is settling, never settled", () => {
    expect(clockPhase(new Date(BEFORE_LOCK), false)).toBe("open");
    expect(clockPhase(new Date(AFTER_LOCK), false)).toBe("locked");
    expect(clockPhase(new Date(AFTER_SETTLE), false)).toBe("settling");
    expect(clockPhase(new Date(AFTER_SETTLE), true)).toBe("settled");
    expect(js).toContain('"Settling"');
    expect(js).toContain('"Settlement window"');
  });

  it("settled evidence: status, settlement rows, or scores", () => {
    expect(computeLiveSettled(null)).toBe(false);
    expect(computeLiveSettled({ status: "open", agents: [] })).toBe(false);
    expect(computeLiveSettled({ status: "settled", agents: [] })).toBe(true);
    expect(computeLiveSettled({ status: "open", settlement: [{ ticker: "NVDAx" }] })).toBe(true);
    expect(computeLiveSettled({ status: "open", agents: [{ mae_pp: 1.2 }] })).toBe(true);
    expect(computeLiveSettled({ status: "open", agents: [{ mae_pp: null }] })).toBe(false);
  });
});

describe("B4: fallback snapshot reveal invariant", () => {
  it("renderLive treats a past hidden-until time as revealed", () => {
    const js = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    expect(js).toContain("hiddenUntil <= new Date()");
  });

  it("snapshot: once hidden-until is null/past, scored agents carry calls", () => {
    const snapshot = JSON.parse(
      readFileSync(new URL("../web/data/leaderboard.json", import.meta.url), "utf8"),
    ) as {
      rounds: Array<{
        scope: string;
        calls_hidden_until_lock: string | null;
        agents: Array<{ is_test?: boolean; calls?: unknown[] }>;
      }>;
    };
    const live = snapshot.rounds.find((r) => r.scope === "live");
    expect(live).toBeDefined();
    const hiddenUntil = live?.calls_hidden_until_lock
      ? new Date(live.calls_hidden_until_lock)
      : null;
    const revealed = !hiddenUntil || hiddenUntil <= new Date();
    if (revealed) {
      const scored = (live?.agents ?? []).filter((a) => !a.is_test);
      expect(scored.length).toBeGreaterThan(0);
      for (const agent of scored) {
        expect(Array.isArray(agent.calls)).toBe(true);
        expect((agent.calls ?? []).length).toBeGreaterThan(0);
      }
    }
  });
});
