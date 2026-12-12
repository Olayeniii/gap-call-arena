/**
 * Gap Call Arena — static configuration.
 *
 * Mints and pools verified in HOUR0.md §1–2 (multiple independent sources,
 * shared mint authority 7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj).
 * Never match on ticker alone — at least 14 other tokens use the NVDAx
 * ticker on Solana. The mint address is the only reliable identifier.
 *
 * All times UTC in code; ET is display only.
 */

export interface TickerConfig {
  ticker: string;
  name: string;
  /** CoinGecko coin id for the xStock (used by /simple/price). */
  coingeckoId: string;
  /** Verified Solana mint (Token-2022, xStocks). */
  mint: string;
  /** Largest Raydium USDC pool on Solana (GeckoTerminal pool id). */
  pool: string;
  /** Yahoo Finance symbol for the underlying stock/ETF. */
  yahooSymbol: string;
  /** Core tickers are always scored; the rest only if they pass the floor. */
  core: boolean;
}

export const TICKERS: TickerConfig[] = [
  {
    ticker: "NVDAx",
    name: "NVIDIA xStock",
    coingeckoId: "nvidia-xstock",
    mint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh",
    pool: "49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6",
    yahooSymbol: "NVDA",
    core: true,
  },
  {
    ticker: "TSLAx",
    name: "Tesla xStock",
    coingeckoId: "tesla-xstock",
    mint: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB",
    pool: "8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF",
    yahooSymbol: "TSLA",
    core: true,
  },
  {
    ticker: "SPYx",
    name: "S&P 500 xStock",
    coingeckoId: "sp500-xstock",
    mint: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W",
    pool: "4pCZCVEiYyT4efNdXUdL2tJF8VGMgiMXrZWq6FiNXhRw",
    yahooSymbol: "SPY",
    core: true,
  },
  {
    ticker: "MSFTx",
    name: "Microsoft xStock",
    coingeckoId: "microsoft-xstock",
    mint: "XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX",
    pool: "D6bRhQUcR9B7bPbbqgxpE17MjyUjBtr8hHQCcJoHrrv1",
    yahooSymbol: "MSFT",
    core: false,
  },
  {
    ticker: "AAPLx",
    name: "Apple xStock",
    coingeckoId: "apple-xstock",
    mint: "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp",
    pool: "CKwJZwm7oj3nu4653N1EpDrqXbXAYXoPFiPeEnLouF8y",
    yahooSymbol: "AAPL",
    core: false,
  },
];

export const TICKER_MAP: Record<string, TickerConfig> = Object.fromEntries(
  TICKERS.map((t) => [t.ticker, t]),
);

export interface RoundDef {
  roundId: string;
  scope: "live" | "backtest";
  /** Friday 21:00 UTC (16:00 ET) — reference minute (window ends here). */
  referenceEpoch: number;
  /** Monday 01:00 UTC (Sunday 20:00 ET) — submissions lock. */
  lockEpoch: number;
  /** Monday 14:30 UTC (09:30 ET) — settlement minute (window ends here). */
  settleEpoch: number;
}

/** First live round: weekend 11–14 Dec 2026. */
export const LIVE_ROUND: RoundDef = {
  roundId: "2026-12-11",
  scope: "live",
  referenceEpoch: Date.UTC(2026, 11, 11, 21, 0, 0) / 1000,
  lockEpoch: Date.UTC(2026, 11, 14, 1, 0, 0) / 1000,
  settleEpoch: Date.UTC(2026, 11, 14, 14, 30, 0) / 1000,
};

/** Backtest weekends (reference Friday → settlement Monday). */
export const BACKTEST_ROUNDS: RoundDef[] = [
  {
    roundId: "2026-12-07",
    scope: "backtest",
    referenceEpoch: Date.UTC(2026, 11, 4, 21, 0, 0) / 1000,
    lockEpoch: Date.UTC(2026, 11, 7, 1, 0, 0) / 1000,
    settleEpoch: Date.UTC(2026, 11, 7, 14, 30, 0) / 1000,
  },
  {
    roundId: "2026-11-30",
    scope: "backtest",
    referenceEpoch: Date.UTC(2026, 10, 27, 21, 0, 0) / 1000,
    lockEpoch: Date.UTC(2026, 10, 30, 1, 0, 0) / 1000,
    settleEpoch: Date.UTC(2026, 10, 30, 14, 30, 0) / 1000,
  },
  {
    roundId: "2026-11-23",
    scope: "backtest",
    referenceEpoch: Date.UTC(2026, 10, 20, 21, 0, 0) / 1000,
    lockEpoch: Date.UTC(2026, 10, 23, 1, 0, 0) / 1000,
    settleEpoch: Date.UTC(2026, 10, 23, 14, 30, 0) / 1000,
  },
  {
    roundId: "2026-11-16",
    scope: "backtest",
    referenceEpoch: Date.UTC(2026, 10, 13, 21, 0, 0) / 1000,
    lockEpoch: Date.UTC(2026, 10, 16, 1, 0, 0) / 1000,
    settleEpoch: Date.UTC(2026, 10, 16, 14, 30, 0) / 1000,
  },
];

/**
 * Volume floor (design change 2). A ticker is scored only if BOTH windows
 * pass: total window volume >= $1,000 USD AND at least 4 of 5 candles
 * present. The $1,000 number comes from the data: in the Dec 4–7 backtest,
 * AAPLx's reference window totalled $966.75 across 2 candles (fails both
 * tests), while MSFTx passed at $1,108.18 across 4 candles. If a live
 * round's totals show this floor is wrong (e.g. a core ticker fails it),
 * the floor is reported and re-picked from the data — never silently
 * lowered.
 */
export const VOLUME_FLOOR_USD = 1000;
export const MIN_CANDLES_PER_WINDOW = 4;
export const WINDOW_MINUTES = 5;

/**
 * Adaptive liquidity tiers (supplementary weighted scoring only — the
 * plain MAE set above is unchanged). A ticker that misses the full
 * floor but still has usable data in BOTH windows (>= 2 candles and
 * > $0 volume each, so both VWAPs exist) is "thin": it joins the
 * weighted set with a confidence weight instead of vanishing. The
 * weight is set by the weaker window's volume: >= $250 → 0.5, else
 * 0.25. Below 2 candles or zero volume in either window the ticker is
 * "insufficient" and stays unscored everywhere, with the reason shown.
 */
export const THIN_MIN_CANDLES_PER_WINDOW = 2;
export const THIN_WEIGHT_HIGH = 0.5;
export const THIN_WEIGHT_LOW = 0.25;
export const THIN_WEIGHT_VOLUME_USD = 250;

/** DIVERGED flag threshold (design change 3): |token − underlying| >= 2.0 pp. */
export const DIVERGENCE_THRESHOLD_PP = 2.0;

/** Predicted gaps must be within ±100 pp (a weekend gap beyond that is a bad input, not a call). */
export const MAX_ABS_PREDICTED_PCT = 100;

export const DATA_BY = "CoinGecko API";
export const COINGECKO_API_URL = "https://www.coingecko.com/en/api";
