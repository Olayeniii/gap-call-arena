import { describe, expect, it } from "vitest";
import { initialDbFromLeaderboard } from "../src/blob-store.js";
import { canonicalHash } from "../src/memo.js";

describe("initial DB from published leaderboard", () => {
  const db = initialDbFromLeaderboard();
  it("carries all 4 BACKTEST settlements, labelled, never live", () => {
    expect(db.settlements).toHaveLength(4);
    for (const s of db.settlements) {
      expect(s.scope).toBe("backtest");
      expect(s.label).toBe("BACKTEST");
      expect(s.agents).toHaveLength(4);
    }
  });
  it("backtest submissions hash matches canonical memo hash", () => {
    for (const sub of db.submissions) {
      expect(sub.scope).toBe("backtest");
      expect(sub.calls_hash).toBe(canonicalHash(sub.calls));
    }
  });
  it("no live submissions are invented", () => {
    expect(db.submissions.every((s) => s.scope === "backtest")).toBe(true);
  });
});

import { mergeDb } from "../src/blob-store.js";
import { emptyDb } from "../src/db.js";
describe("mergeDb (blob eventual consistency guard)", () => {
  it("stale download never erases a local submission", () => {
    const local = emptyDb();
    local.submissions.push({
      call_id: "call_1", agent_id: "a1", round_id: "2026-12-11", scope: "live",
      calls: [{ ticker: "NVDAx", predicted_pct: 1 }], calls_hash: "x",
      memo_signature: "sig", memo_payload: null, memo_block_time: 1,
      explorer_url: null, verified_before_lock: true,
      submitted_at: "2026-12-11T22:00:00Z", superseded_by: null,
    });
    const stale = emptyDb();
    expect(mergeDb(local, stale).submissions).toHaveLength(1);
    expect(mergeDb(stale, local).submissions).toHaveLength(1);
  });
});
