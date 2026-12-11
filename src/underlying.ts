/**
 * Gap Call Arena — underlying (real-stock) prices.
 *
 * CORRECTION TO THE BUILD SPEC, verified live 2026-12-10: the spec says
 * the underlying gap comes from CoinGecko `/rwas/markets` (keyless).
 * That endpoint was fetched and inspected the same day — its entries
 * carry ONLY tokenized prices (`tokenized_market_data.current_price`,
 * e.g. Nvidia 126.68, which is the token price, not the stock price).
 * There is no underlying-price field anywhere in `/rwas/markets` or in
 * `/rwas/issuers/xstocks-ecosystem`. The spec's named source cannot
 * supply this column, for live rounds or backtests.
 *
 * The column is therefore sourced from Yahoo Finance's keyless chart
 * API (`query1.finance.yahoo.com/v8/finance/chart/{SYMBOL}`), proven
 * live 2026-12-10 for NVDA, TSLA, SPY, AAPL and MSFT 1-minute bars.
 * The source is labelled honestly wherever it appears
 * (`underlying_source: "Yahoo Finance"`); token prices stay
 * `data_by: "CoinGecko API"`. The underlying column is a check, not
 * the settlement source — settlement is governed by the token price.
 *
 * Underlying VWAP method (same 5-minute VWAP idea, adapted to market
 * hours — the NYSE/Nasdaq regular session ends 16:00 ET / 21:00 UTC
 * and opens 09:30 ET / 14:30 UTC, so the exact token-window minutes
 * do not all exist):
 * - Friday: the last 5 regular-session 1-minute bars at or before
 *   21:00 UTC (in practice 20:55–20:59 — the 21:00 bar is post-close).
 * - Monday: the bars present in 14:26–14:30 UTC (in practice just the
 *   14:30 open bar — the market opens 09:30 ET).
 * - VWAP = sum(close × share volume) / sum(share volume) over the
 *   bars present. At least 1 bar is required on each side, otherwise
 *   the underlying gap is null (shown as "—", never invented).
 * - Fetch detail: two separate tight requests, not one weekend-spanning
 *   range. Yahoo returns nothing for a range lying entirely after a
 *   short-session close — Fri 27 Nov 2026 closed 13:00 ET (18:00 UTC),
 *   so a [20:00, 21:01] UTC range is empty and the first backfill run
 *   left the whole 2026-11-30 round's underlying column null. The
 *   Friday request looks back 5 hours so it covers an early close.
 *
 * Dec 4–7 2026 backtest, computed live from Yahoo 1-minute bars:
 *   NVDAx  underlying −7.189%  vs token −6.365%  divergence +0.824 pp
 *   TSLAx  underlying −11.697% vs token −10.497% divergence +1.200 pp
 *   SPYx   underlying −0.720%  vs token −0.314%  divergence +0.406 pp
 *   MSFTx  underlying +0.990%  vs token +1.496%  divergence +0.506 pp
 *   AAPLx  underlying +0.538%  vs token +1.100%  divergence +0.562 pp
 *   (AAPLx token unscored — volume floor — so its divergence is shown
 *   for information only.) No ticker flagged DIVERGED (|div| >= 2.0 pp).
 */

import { fetchJson, Throttle } from "./coingecko.js";
import { gapPct } from "./vwap.js";

const YAHOO_BASE = "https://query1.finance.yahoo.com/v8/finance/chart";
const yahooThrottle = new Throttle(1000);

export const UNDERLYING_SOURCE = "Yahoo Finance";

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      indicators?: { quote?: Array<{ close?: Array<number | null>; volume?: Array<number | null> }> };
    }>;
    error?: { code?: string; description?: string };
  };
}

interface UnderlyingBar {
  timestamp: number;
  close: number;
  volume: number;
}

export interface UnderlyingGap {
  symbol: string;
  friVwap: number;
  monVwap: number;
  /** (Mon VWAP − Fri VWAP) / Fri VWAP × 100, same formula as the token gap. */
  underlyingGapPct: number;
  friBars: number;
  monBars: number;
  friBarTimesUtc: string[];
  monBarTimesUtc: string[];
  source: typeof UNDERLYING_SOURCE;
}

function vwapOf(bars: UnderlyingBar[]): number | null {
  let n = 0;
  let d = 0;
  for (const b of bars) {
    n += b.close * b.volume;
    d += b.volume;
  }
  return d > 0 ? n / d : null;
}

function isoMinute(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(11, 16);
}

/**
 * Underlying gap for one weekend. `friCloseEpoch` is the Friday 21:00 UTC
 * reference minute; `monOpenEpoch` is the Monday 14:30 UTC settlement
 * minute. Returns null when either side has no usable bars.
 *
 * Two separate tight requests (not one weekend-spanning range): Yahoo
 * returns nothing for a range that lies entirely after a short-session
 * close (e.g. Fri 27 Nov 2026 closed 13:00 ET / 18:00 UTC, so a
 * [20:00, 21:01] UTC range is empty), and a weekend-spanning range
 * can come back with only the last day's bars. The Friday request
 * looks back 5 hours so it covers an early close; the Monday request
 * looks back 1 hour.
 */
export async function getUnderlyingGap(
  symbol: string,
  friCloseEpoch: number,
  monOpenEpoch: number,
): Promise<UnderlyingGap | null> {
  const fri = await fetchBars(symbol, friCloseEpoch - 5 * 3600, friCloseEpoch + 60);
  const mon = await fetchBars(symbol, monOpenEpoch - 3600, monOpenEpoch + 60);
  // Friday: last 5 regular-session bars at or before the 21:00 UTC close.
  const friBars = fri.filter((b) => b.timestamp <= friCloseEpoch).slice(-5);
  // Monday: bars present in the 14:26–14:30 UTC window (just the open bar).
  const monBars = mon.filter(
    (b) => b.timestamp >= monOpenEpoch - 240 && b.timestamp <= monOpenEpoch,
  );
  if (friBars.length === 0 || monBars.length === 0) return null;
  const friVwap = vwapOf(friBars);
  const monVwap = vwapOf(monBars);
  if (friVwap === null || monVwap === null) return null;
  return {
    symbol,
    friVwap,
    monVwap,
    underlyingGapPct: gapPct(friVwap, monVwap),
    friBars: friBars.length,
    monBars: monBars.length,
    friBarTimesUtc: friBars.map((b) => isoMinute(b.timestamp)),
    monBarTimesUtc: monBars.map((b) => isoMinute(b.timestamp)),
    source: UNDERLYING_SOURCE,
  };
}

/** Fetch 1-minute bars for one tight range from Yahoo Finance. */
async function fetchBars(
  symbol: string,
  period1: number,
  period2: number,
): Promise<UnderlyingBar[]> {
  const url =
    `${YAHOO_BASE}/${encodeURIComponent(symbol)}` +
    `?period1=${period1}&period2=${period2}&interval=1m&includePrePost=false`;
  const json = await fetchJson<YahooChartResponse>(url, {
    headers: { "User-Agent": "GapCallArena/0.1 (backtest; contact: getdeskapp)" },
    throttle: yahooThrottle,
  });
  const result = json.chart?.result?.[0];
  if (json.chart?.error) {
    throw new Error(
      `Yahoo Finance error for ${symbol}: ${json.chart.error.description ?? json.chart.error.code}`,
    );
  }
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0];
  if (!quote) return [];
  const bars: UnderlyingBar[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const close = quote.close?.[i];
    const volume = quote.volume?.[i];
    if (typeof close === "number" && typeof volume === "number") {
      bars.push({ timestamp: timestamps[i], close, volume });
    }
  }
  return bars;
}
