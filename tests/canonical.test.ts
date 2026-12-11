/**
 * Tests: Memo hash canonicalisation (Builder B's src/memo.ts).
 * The known vector comes from the live Memo proof (PROOF-MEMO.md):
 * calls [{predicted_pct:-1.5,ticker:"NVDAx"},{predicted_pct:2,ticker:"TSLAx"},
 *        {predicted_pct:0.3,ticker:"SPYx"}]
 * canonical JSON:
 * [{"predicted_pct":-1.5,"ticker":"NVDAx"},{"predicted_pct":2,"ticker":"TSLAx"},{"predicted_pct":0.3,"ticker":"SPYx"}]
 * sha256: 9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce
 */
import { describe, expect, it } from "vitest";
import {
  buildMemoPayload,
  canonicalHash,
  canonicalJson,
  encodeMemoPayload,
} from "../src/memo.js";

const PROOF_CALLS = [
  { predicted_pct: -1.5, ticker: "NVDAx" },
  { predicted_pct: 2, ticker: "TSLAx" },
  { predicted_pct: 0.3, ticker: "SPYx" },
];

describe("canonicalJson", () => {
  it("sorts object keys and strips whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"b":1}',
    );
  });

  it("preserves array order", () => {
    expect(canonicalJson([{ ticker: "B" }, { ticker: "A" }])).toBe(
      '[{"ticker":"B"},{"ticker":"A"}]',
    );
  });

  it("is independent of the call object's key insertion order", () => {
    const a = canonicalJson(PROOF_CALLS);
    const b = canonicalJson([
      { ticker: "NVDAx", predicted_pct: -1.5 },
      { ticker: "TSLAx", predicted_pct: 2 },
      { ticker: "SPYx", predicted_pct: 0.3 },
    ]);
    expect(a).toBe(b);
    expect(a).toBe(
      '[{"predicted_pct":-1.5,"ticker":"NVDAx"},{"predicted_pct":2,"ticker":"TSLAx"},{"predicted_pct":0.3,"ticker":"SPYx"}]',
    );
  });
});

describe("canonicalHash", () => {
  it("matches the live proof's hash vector", () => {
    expect(canonicalHash(PROOF_CALLS)).toBe(
      "9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce",
    );
  });

  it("changes when a prediction changes", () => {
    const changed = canonicalHash([
      { predicted_pct: -1.6, ticker: "NVDAx" },
      { predicted_pct: 2, ticker: "TSLAx" },
      { predicted_pct: 0.3, ticker: "SPYx" },
    ]);
    expect(changed).not.toBe(canonicalHash(PROOF_CALLS));
  });
});

describe("buildMemoPayload / encodeMemoPayload", () => {
  it("builds the v1 payload with the calls hash", () => {
    const payload = buildMemoPayload("2026-12-11", "agent_test", PROOF_CALLS);
    expect(payload).toEqual({
      v: 1,
      round: "2026-12-11",
      agent: "agent_test",
      h: "9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce",
    });
    const text = encodeMemoPayload(payload);
    expect(text).toBe(
      '{"agent":"agent_test","h":"9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce","round":"2026-12-11","v":1}',
    );
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(500);
  });

  it("refuses a payload over the ~500-byte budget", () => {
    expect(() =>
      encodeMemoPayload("x".repeat(501)),
    ).toThrow(/over the 500-byte budget/);
  });
});
