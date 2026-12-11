/**
 * Tests: submit_call lock validation + auth + Memo-first ordering.
 * Uses a fake Memo writer (no chain) and a fixed clock — the real
 * Memo path is proven live in scripts/prove-tools.ts, not here.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArenaService } from "../src/server.js";
import { LIVE_ROUND } from "../src/config.js";

// Fixed clocks: Sat 12 Dec 2026 12:00 UTC (before lock) and
// Mon 14 Dec 2026 02:00 UTC (after lock).
const BEFORE_LOCK = Date.UTC(2026, 11, 12, 12, 0, 0);
const AFTER_LOCK = Date.UTC(2026, 11, 14, 2, 0, 0);

function fakeMemoWriter() {
  const calls: Array<{ roundId: string; agentId: string }> = [];
  return {
    calls,
    writer: async (roundId: string, agentId: string) => {
      calls.push({ roundId, agentId });
      return {
        signature: "fake-sig-" + calls.length,
        explorer_url: "https://explorer.solana.com/tx/fake-sig?cluster=devnet",
        blockTime: Math.floor(BEFORE_LOCK / 1000),
        payload: "{}",
      };
    },
  };
}

describe("submit_call validation", () => {
  let dbPath: string;
  let service: ArenaService;
  let memo: ReturnType<typeof fakeMemoWriter>;
  let agentId: string;
  let token: string;

  beforeEach(() => {
    dbPath = join(mkdtempSync(join(tmpdir(), "gca-test-")), "db.json");
    memo = fakeMemoWriter();
    service = new ArenaService({
      dbPath,
      memoWriter: memo.writer,
      nowMs: () => BEFORE_LOCK,
    });
    const reg = service.registerAgent("Lock Tester");
    agentId = reg.agent_id;
    token = reg.token;
  });

  it("accepts a submission before lock and writes the Memo first", async () => {
    const res = await service.submitCall({
      agent_id: agentId,
      token,
      round_id: LIVE_ROUND.roundId,
      calls: [
        { ticker: "NVDAx", predicted_pct: -2 },
        { ticker: "TSLAx", predicted_pct: -5 },
      ],
    });
    expect(res.memo_signature).toBe("fake-sig-1");
    expect(res.verified_before_lock).toBe(true);
    expect(memo.calls).toHaveLength(1);
    const stored = service.load().submissions;
    expect(stored).toHaveLength(1);
    expect(stored[0].calls).toEqual([
      { ticker: "NVDAx", predicted_pct: -2 },
      { ticker: "TSLAx", predicted_pct: -5 },
    ]);
  });

  it("normalises calls: sorted by ticker, predicted_pct to 4dp", async () => {
    const res = await service.submitCall({
      agent_id: agentId,
      token,
      round_id: LIVE_ROUND.roundId,
      calls: [
        { ticker: "TSLAx", predicted_pct: -5.123456 },
        { ticker: "NVDAx", predicted_pct: -2 },
      ],
    });
    expect(res.calls).toEqual([
      { ticker: "NVDAx", predicted_pct: -2 },
      { ticker: "TSLAx", predicted_pct: -5.1235 },
    ]);
  });

  it("rejects after lock", async () => {
    const late = new ArenaService({
      dbPath,
      memoWriter: memo.writer,
      nowMs: () => AFTER_LOCK,
    });
    await expect(
      late.submitCall({
        agent_id: agentId,
        token,
        round_id: LIVE_ROUND.roundId,
        calls: [{ ticker: "NVDAx", predicted_pct: -2 }],
      }),
    ).rejects.toThrow(/locked/);
    expect(memo.calls).toHaveLength(0); // no Memo attempted after lock
  });

  it("rejects a wrong token and an unknown agent", async () => {
    await expect(
      service.submitCall({
        agent_id: agentId,
        token: "wrong-token",
        round_id: LIVE_ROUND.roundId,
        calls: [{ ticker: "NVDAx", predicted_pct: -2 }],
      }),
    ).rejects.toThrow(/invalid token/);
    await expect(
      service.submitCall({
        agent_id: "agent_nope",
        token,
        round_id: LIVE_ROUND.roundId,
        calls: [{ ticker: "NVDAx", predicted_pct: -2 }],
      }),
    ).rejects.toThrow(/unknown agent_id/);
  });

  it("rejects unknown tickers, duplicates, and out-of-range predictions", async () => {
    const base = { agent_id: agentId, token, round_id: LIVE_ROUND.roundId };
    await expect(
      service.submitCall({ ...base, calls: [{ ticker: "FAKE", predicted_pct: 1 }] }),
    ).rejects.toThrow(/unknown ticker/);
    await expect(
      service.submitCall({
        ...base,
        calls: [
          { ticker: "NVDAx", predicted_pct: 1 },
          { ticker: "NVDAx", predicted_pct: 2 },
        ],
      }),
    ).rejects.toThrow(/duplicate ticker/);
    await expect(
      service.submitCall({ ...base, calls: [{ ticker: "NVDAx", predicted_pct: 101 }] }),
    ).rejects.toThrow(/within ±100/);
  });

  it("rejects BACKTEST rounds for live submissions", async () => {
    await expect(
      service.submitCall({
        agent_id: agentId,
        token,
        round_id: "2026-12-07",
        calls: [{ ticker: "NVDAx", predicted_pct: -2 }],
      }),
    ).rejects.toThrow(/BACKTEST/);
  });

  it("resubmission overwrites until lock, each with a new Memo", async () => {
    const first = await service.submitCall({
      agent_id: agentId,
      token,
      round_id: LIVE_ROUND.roundId,
      calls: [{ ticker: "NVDAx", predicted_pct: -2 }],
    });
    const second = await service.submitCall({
      agent_id: agentId,
      token,
      round_id: LIVE_ROUND.roundId,
      calls: [{ ticker: "NVDAx", predicted_pct: -3 }],
    });
    expect(second.resubmission).toBe(true);
    expect(second.memo_signature).toBe("fake-sig-2");
    const db = service.load();
    const latest = db.submissions.filter((s) => s.superseded_by === null);
    expect(latest).toHaveLength(1);
    expect(latest[0].call_id).toBe(second.call_id);
    expect(latest[0].calls[0].predicted_pct).toBe(-3);
    const old = db.submissions.find((s) => s.call_id === first.call_id);
    expect(old?.superseded_by).toBe(second.call_id);
  });

  it("a Memo failure stores nothing", async () => {
    const failing = new ArenaService({
      dbPath,
      memoWriter: async () => {
        throw new Error("devnet unreachable");
      },
      nowMs: () => BEFORE_LOCK,
    });
    await expect(
      failing.submitCall({
        agent_id: agentId,
        token,
        round_id: LIVE_ROUND.roundId,
        calls: [{ ticker: "NVDAx", predicted_pct: -2 }],
      }),
    ).rejects.toThrow(/devnet unreachable/);
    expect(service.load().submissions).toHaveLength(0);
  });

  it("stores only the token hash, never the token", async () => {
    const db = service.load();
    const agent = db.agents.find((a) => a.agent_id === agentId);
    expect(agent).toBeDefined();
    expect(agent?.token_hash).not.toContain(token);
    expect(agent?.token_hash).toHaveLength(64); // sha256 hex
  });
});
