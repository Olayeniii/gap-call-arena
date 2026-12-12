/**
 * Gap Call Arena — 5-minute VWAP method (design change 1).
 *
 * Single-minute closes are too noisy to settle on — one thin print can
 * move a ticker. So both prices are 5-minute VWAPs:
 *
 * - Reference price = VWAP of the 1-minute candles over the 5 minutes
 *   ENDING at the reference minute inclusive: Fri 20:56, 20:57, 20:58,
 *   20:59, 21:00 UTC.
 * - Settlement price = VWAP of the candles Mon 14:26, 14:27, 14:28,
 *   14:29, 14:30 UTC.
 * - VWAP = sum(close × volume_usd) / sum(volume_usd) over the candles
 *   PRESENT in the window. Missing minutes are skipped, never
 *   interpolated — a missing candle is evidence of thin trading, and the
 *   volume floor (see passesVolumeFloor) is what catches it.
 * - Predicted gap % = (settlement VWAP − reference VWAP) / reference
 *   VWAP × 100.
 *
 * The same method is used for the lock-time implied price (Market
 * baseline): the 5-minute VWAP ending at the lock minute, Mon 01:00 UTC.
 *
 * Dec 4–7 2026 backtest, recomputed live from GeckoTerminal candles
 * (replaces the single-minute gaps from the Hour 0 proof):
 *   NVDAx  ref 138.8971 → settle 130.0560  gap −6.365%
 *   TSLAx  ref 409.9072 → settle 366.8811  gap −10.497%
 *   SPYx   ref 731.0686 → settle 728.7723  gap −0.314%
 *   MSFTx  ref 453.4570 → settle 460.2391  gap +1.496%  (floor pass)
 *   AAPLx  ref 346.9064 → settle 350.7240  gap +1.100%  (NOT scored — floor fail)
 */

import {
  MIN_CANDLES_PER_WINDOW,
  VOLUME_FLOOR_USD,
  WINDOW_MINUTES,
} from "./config.js";

export interface Candle {
  timestamp: number; // unix seconds, minute-aligned
  open: number;
  high: number;
  low: number;
  close: number;
  /** USD volume in that minute (GeckoTerminal `volume_usd`). */
  volumeUsd: number;
}

/** The 5 minute-aligned timestamps of a window ending at `endEpoch` inclusive. */
export function windowTimestamps(endEpoch: number): number[] {
  const out: number[] = [];
  for (let i = WINDOW_MINUTES - 1; i >= 0; i--) {
    out.push(endEpoch - i * 60);
  }
  return out;
}

export interface VwapResult {
  /** null when no candle in the window has volume (cannot divide by zero). */
  vwap: number | null;
  volumeUsd: number;
  candlesPresent: number;
  missing: number[];
  present: Candle[];
}

/** VWAP over the candles present in the window. Missing minutes are skipped. */
export function computeVwap(candles: Candle[], window: number[]): VwapResult {
  const byTs = new Map(candles.map((c) => [c.timestamp, c]));
  const present: Candle[] = [];
  const missing: number[] = [];
  for (const ts of window) {
    const c = byTs.get(ts);
    if (c) present.push(c);
    else missing.push(ts);
  }
  let numerator = 0;
  let denominator = 0;
  for (const c of present) {
    numerator += c.close * c.volumeUsd;
    denominator += c.volumeUsd;
  }
  return {
    vwap: denominator > 0 ? numerator / denominator : null,
    volumeUsd: denominator,
    candlesPresent: present.length,
    missing,
    present,
  };
}

/** Gap % between two VWAPs: (settle − ref) / ref × 100. */
export function gapPct(referenceVwap: number, settleVwap: number): number {
  return ((settleVwap - referenceVwap) / referenceVwap) * 100;
}

export interface FloorCheck {
  pass: boolean;
  reasons: string[];
}

/**
 * Volume floor (design change 2): total window volume >= $1,000 USD in
 * EACH window AND at least 4 of 5 candles present in EACH window.
 * A ticker that fails in either window is left unscored — shown as
 * "not scored — thin volume", never scored on a thin print.
 */
export function passesVolumeFloor(ref: VwapResult, settle: VwapResult): FloorCheck {
  const reasons: string[] = [];
  if (ref.volumeUsd < VOLUME_FLOOR_USD) {
    reasons.push(
      `reference window volume $${ref.volumeUsd.toFixed(2)} < $${VOLUME_FLOOR_USD}`,
    );
  }
  if (settle.volumeUsd < VOLUME_FLOOR_USD) {
    reasons.push(
      `settlement window volume $${settle.volumeUsd.toFixed(2)} < $${VOLUME_FLOOR_USD}`,
    );
  }
  if (ref.candlesPresent < MIN_CANDLES_PER_WINDOW) {
    reasons.push(
      `reference window has ${ref.candlesPresent}/5 candles (need ${MIN_CANDLES_PER_WINDOW})`,
    );
  }
  if (settle.candlesPresent < MIN_CANDLES_PER_WINDOW) {
    reasons.push(
      `settlement window has ${settle.candlesPresent}/5 candles (need ${MIN_CANDLES_PER_WINDOW})`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}
