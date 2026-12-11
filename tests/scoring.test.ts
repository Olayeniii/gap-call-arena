/**
 * Tests: scoring (MAE + direction tie-break) and divergence flag.
 */
import { describe, expect, it } from "vitest";
import {
  computeDivergence,
  rankAgents,
  scoreAgent,
} from "../src/scoring.js";

describe("scoreAgent", () => {
  it("MAE is the mean absolute error in pp across scored tickers", () => {
    const actual = new Map([
      ["NVDAx", -6.365],
      ["TSLAx", -10.497],
      ["SPYx", -0.314],
    ]);
    const score = scoreAgent(
      [
        { ticker: "NVDAx", predicted_pct: -5 },
        { ticker: "TSLAx", predicted_pct: -8 },
        { ticker: "SPYx", predicted_pct: -0.5 },
      ],
      actual,
    );
    // |−5−(−6.365)|=1.365, |−8−(−10.497)|=2.497, |−0.5−(−0.314)|=0.186
    expect(score.maePp).toBeCloseTo((1.365 + 2.497 + 0.186) / 3, 3);
    expect(score.directionAccuracyPct).toBe(100);
    expect(score.scoredTickers).toBe(3);
  });

  it("direction accuracy counts sign agreement only", () => {
    const actual = new Map([
      ["NVDAx", -6.365],
      ["TSLAx", -10.497],
    ]);
    const score = scoreAgent(
      [
        { ticker: "NVDAx", predicted_pct: -1 }, // down, correct
        { ticker: "TSLAx", predicted_pct: 2 }, // up, wrong
      ],
      actual,
    );
    expect(score.directionAccuracyPct).toBe(50);
  });

  it("unscored tickers are skipped, never scored", () => {
    const actual = new Map([["NVDAx", -6.365]]);
    const score = scoreAgent(
      [
        { ticker: "NVDAx", predicted_pct: -5 },
        { ticker: "AAPLx", predicted_pct: 1 }, // AAPLx not in actuals
      ],
      actual,
    );
    expect(score.scoredTickers).toBe(1);
    expect(score.maePp).toBeCloseTo(1.365, 3);
  });

  it("no scored calls gives NaN MAE (caller renders it as null)", () => {
    const score = scoreAgent(
      [{ ticker: "AAPLx", predicted_pct: 1 }],
      new Map([["NVDAx", -6.365]]),
    );
    expect(score.scoredTickers).toBe(0);
    expect(score.maePp).toBeNaN();
  });
});

describe("rankAgents", () => {
  it("ranks by MAE; direction breaks ties", () => {
    const ranked = rankAgents([
      { agentId: "b", name: "B", maePp: 2.0, directionAccuracyPct: 50 },
      { agentId: "a", name: "A", maePp: 2.0, directionAccuracyPct: 100 },
      { agentId: "c", name: "C", maePp: 1.0, directionAccuracyPct: 0 },
    ]);
    expect(ranked.map((a) => a.agentId)).toEqual(["c", "a", "b"]);
  });
});

describe("computeDivergence", () => {
  it("flags DIVERGED at |divergence| >= 2.0 pp", () => {
    expect(computeDivergence(-6.365, -7.189)).toEqual({
      divergencePp: expect.closeTo(0.824, 3),
      diverged: false,
    });
    expect(computeDivergence(-10.497, -8.0).diverged).toBe(true);
    expect(computeDivergence(1.0, 3.0).diverged).toBe(true); // exactly 2.0
    expect(computeDivergence(1.0, 2.99).diverged).toBe(false);
  });

  it("returns nulls when either gap is missing (never invented)", () => {
    expect(computeDivergence(-6.365, null)).toEqual({
      divergencePp: null,
      diverged: null,
    });
    expect(computeDivergence(null, -7.189)).toEqual({
      divergencePp: null,
      diverged: null,
    });
  });
});
