/**
 * Tests: 5-minute VWAP method + volume floor.
 * Fixtures are REAL GeckoTerminal candles for the Dec 4–7 2026 weekend
 * (fetched live 2026-12-10), not invented numbers.
 */
import { describe, expect, it } from "vitest";
import {
  computeVwap,
  gapPct,
  passesVolumeFloor,
  windowTimestamps,
  type Candle,
} from "../src/vwap.js";
import { LIVE_ROUND } from "../src/config.js";

type Row = [number, number, number, number, number, number];
const toCandle = (row: Row): Candle => ({
  timestamp: row[0],
  open: row[1],
  high: row[2],
  low: row[3],
  close: row[4],
  volumeUsd: row[5],
});

// NVDAx, Fri 4 Dec 2026, 20:56–21:00 UTC — real GeckoTerminal candles.
const NVDAX_FRI: Candle[] = (
  [
    [1796417760, 139.16075909756938, 139.33464101417266, 138.4908022576249, 139.1768614039437, 1964.7954413774883],
    [1796417820, 139.1768614039437, 139.1768614039437, 138.42819642261122, 138.89770632176538, 14138.171797981286],
    [1796417880, 138.89770632176538, 139.66124965328146, 138.83083821617294, 138.8390827671676, 8581.146716046382],
    [1796417940, 138.8390827671676, 140.09556932186817, 138.67994020529358, 139.37338877944555, 11922.957901950142],
    [1796418000, 139.37338877944555, 140.07273166574447, 138.4303492900866, 138.4303492900866, 12295.83128927198],
  ] as Row[]
).map(toCandle);

// AAPLx, Fri 4 Dec — only 2 of 5 candles exist (thin).
const AAPLX_FRI: Candle[] = (
  [
    [1796417760, 346.68380243213244, 346.8965819785745, 346.68380243213244, 346.8574810382938, 947.5208583768162],
    [1796418000, 346.8574810382938, 349.3151421791813, 346.8574810382938, 349.3151421791813, 19.232305391708227],
  ] as Row[]
).map(toCandle);

// MSFTx, Fri 4 Dec — 4 of 5 candles (20:59 missing), $1,108.18 total.
const MSFTX_FRI: Candle[] = (
  [
    [1796417760, 451.904465798316, 451.99217811410614, 451.9016831892362, 451.99217811410614, 571.0524360815775],
    [1796417820, 451.99217811410614, 451.99217811410614, 451.9563930588145, 451.9563930588145, 0.2566298791066561],
    [1796417880, 451.9563930588145, 454.2526687223201, 451.8192681977922, 454.2526687223201, 324.0351878271519],
    [1796418000, 454.2526687223201, 456.17757238190524, 451.4450617179593, 456.17757238190524, 212.8315944868432],
  ] as Row[]
).map(toCandle);

describe("windowTimestamps", () => {
  it("is the 5 minutes ending at the reference minute inclusive", () => {
    expect(windowTimestamps(1796418000)).toEqual([
      1796417760, 1796417820, 1796417880, 1796417940, 1796418000,
    ]);
  });
  it("live round reference is Fri 11 Dec 21:00 UTC", () => {
    expect(LIVE_ROUND.referenceEpoch).toBe(1797022800);
    expect(new Date(LIVE_ROUND.referenceEpoch * 1000).toISOString()).toBe(
      "2026-12-11T21:00:00.000Z",
    );
  });
});

describe("computeVwap", () => {
  it("NVDAx Dec 4–7 reference VWAP is 138.8971 (live GeckoTerminal data)", () => {
    const v = computeVwap(NVDAX_FRI, windowTimestamps(1796418000));
    expect(v.candlesPresent).toBe(5);
    expect(v.volumeUsd).toBeCloseTo(48902.9, 1);
    expect(v.vwap).toBeCloseTo(138.8971, 3);
  });

  it("skips missing minutes instead of interpolating", () => {
    const v = computeVwap(AAPLX_FRI, windowTimestamps(1796418000));
    expect(v.candlesPresent).toBe(2);
    expect(v.missing).toEqual([1796417820, 1796417880, 1796417940]);
    expect(v.volumeUsd).toBeCloseTo(966.75, 2);
    expect(v.vwap).toBeCloseTo(346.9064, 3);
  });

  it("returns null VWAP when a window has no volume", () => {
    const v = computeVwap([], windowTimestamps(1796418000));
    expect(v.vwap).toBeNull();
    expect(v.volumeUsd).toBe(0);
  });

  it("gapPct matches the Dec 4–7 NVDAx VWAP gap", () => {
    // Settle VWAP 130.0560 (live data, computed in the same run).
    expect(gapPct(138.8971, 130.056)).toBeCloseTo(-6.365, 2);
  });
});

describe("passesVolumeFloor", () => {
  const fatWindow = (volume: number, candles: number) => ({
    vwap: 100,
    volumeUsd: volume,
    candlesPresent: candles,
    missing: [],
    present: [],
  });

  it("passes for a fat window on both sides", () => {
    const ref = computeVwap(NVDAX_FRI, windowTimestamps(1796418000));
    expect(passesVolumeFloor(ref, fatWindow(87024.55, 5)).pass).toBe(true);
  });

  it("fails AAPLx: $966.75 and 2/5 candles in the reference window", () => {
    const ref = computeVwap(AAPLX_FRI, windowTimestamps(1796418000));
    const check = passesVolumeFloor(ref, fatWindow(15545.44, 4));
    expect(check.pass).toBe(false);
    expect(check.reasons.join(" ")).toMatch(/966\.75/);
    expect(check.reasons.join(" ")).toMatch(/2\/5/);
  });

  it("passes MSFTx: $1,108.18 across 4 candles is a (borderline) pass", () => {
    const ref = computeVwap(MSFTX_FRI, windowTimestamps(1796418000));
    expect(ref.volumeUsd).toBeCloseTo(1108.18, 2);
    expect(ref.candlesPresent).toBe(4);
    expect(passesVolumeFloor(ref, fatWindow(14230.78, 5)).pass).toBe(true);
  });

  it("fails when the settlement window is thin even if the reference is fat", () => {
    const ref = computeVwap(NVDAX_FRI, windowTimestamps(1796418000));
    expect(passesVolumeFloor(ref, fatWindow(999.99, 5)).pass).toBe(false);
    expect(passesVolumeFloor(ref, fatWindow(50000, 3)).pass).toBe(false);
  });
});
