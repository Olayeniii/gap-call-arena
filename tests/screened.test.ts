import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const screened = JSON.parse(
  readFileSync(join(root, "web", "data", "screened.json"), "utf8"),
) as {
  screened_count: number;
  scored_count: number;
  funnel: { zero_volume_24h: number; over_1000_token_volume_24h: number };
  graduation_candidates: string[];
  tokens: Array<{
    ticker: string;
    scored: boolean;
    token_volume_24h_usd?: number;
    window_floor?: {
      ref: { candles: number; volume_usd: number };
      settle: { candles: number; volume_usd: number };
      pass_both: boolean;
    };
  }>;
};

describe("screened universe data", () => {
  it("funnel counts match the token list", () => {
    expect(screened.tokens.length).toBe(screened.screened_count);
    expect(
      screened.tokens.filter((t) => !(t.token_volume_24h_usd! > 0)).length,
    ).toBe(screened.funnel.zero_volume_24h);
    expect(
      screened.tokens.filter((t) => t.token_volume_24h_usd! >= 1000).length,
    ).toBe(screened.funnel.over_1000_token_volume_24h);
    expect(screened.tokens.filter((t) => t.scored).length).toBe(
      screened.scored_count,
    );
  });

  it("every next-tier ticker carries window-floor evidence", () => {
    const nextTier = screened.tokens.filter(
      (t) => !t.scored && t.token_volume_24h_usd! >= 1000,
    );
    expect(nextTier.length).toBeGreaterThan(0);
    for (const t of nextTier) {
      expect(t.window_floor, t.ticker).toBeDefined();
      const wf = t.window_floor!;
      const expectPass =
        wf.ref.candles >= 4 &&
        wf.ref.volume_usd >= 1000 &&
        wf.settle.candles >= 4 &&
        wf.settle.volume_usd >= 1000;
      expect(wf.pass_both, t.ticker).toBe(expectPass);
    }
  });

  it("graduation candidates are exactly the unscored floor-passers", () => {
    const passers = screened.tokens
      .filter((t) => !t.scored && t.window_floor?.pass_both)
      .map((t) => t.ticker);
    expect([...screened.graduation_candidates].sort()).toEqual(
      [...passers].sort(),
    );
  });

  it("controls: scored core passes both windows, AAPLx thin Friday is on record", () => {
    const byTicker = new Map(screened.tokens.map((t) => [t.ticker, t]));
    for (const core of ["NVDAx", "SPYx", "TSLAx"]) {
      expect(byTicker.get(core)?.window_floor?.pass_both, core).toBe(true);
    }
    const aapl = byTicker.get("AAPLx")?.window_floor;
    expect(aapl?.ref.candles).toBe(2);
    expect(aapl?.ref.volume_usd).toBeCloseTo(966.75, 2);
  });
});
