/**
 * Gap Call Arena — CoinGecko client.
 *
 * Primary settlement source: GeckoTerminal OHLCV (CoinGecko Onchain),
 * keyless, proven live 2026-12-10 (HOUR0 §2–3). This is the same
 * CoinGecko Onchain data as the pro onchain endpoints, fetched without
 * a key. Every price on the leaderboard is labelled GeckoTerminal /
 * CoinGecko Onchain unless the pro path below is proven.
 *
 * Pro onchain endpoints (`/api/v3/onchain/...` on pro-api.coingecko.com)
 * return 401 without a key (verified live 2026-12-10, HOUR0 §3). If
 * COINGECKO_API_KEY is set in the environment, the client switches to
 * pro-api with the `x-cg-pro-api-key` header. The key test returned 200s on 2026-12-11 (search, token,
 * OHLCV minute — timeframe in the path, /ohlcv/minute). Settlement still
 * runs keyless GeckoTerminal unless COINGECKO_API_KEY is set in the
 * server environment; this repo claims pro data only when actually fetched — never claim pro
 * data that was not fetched.
 *
 * Keyless public endpoints also used (proven 200, 2026-12-10):
 * - GET /api/v3/simple/price — current price checks.
 * - GET /api/v3/rwas/markets — tokenized-market data. NOTE, verified
 *   2026-12-10: this endpoint returns TOKENIZED prices only
 *   (tokenized_market_data.current_price). It has NO underlying
 *   (real-stock) price field, so it cannot supply the token-vs-underlying
 *   column — see src/underlying.ts for the source that actually can.
 * - GET /api/v3/rwas/issuers/xstocks-ecosystem — issuer / mint resolution.
 *
 * Rate limits are real: GeckoTerminal 429'd a 10-request parallel burst
 * on 2026-12-10. All requests go through a serial throttle (≥1.5 s
 * between GeckoTerminal calls, ≥1 s between CoinGecko public calls)
 * and retry 429/5xx with backoff. Do not parallelise these calls.
 */

import type { Candle } from "./vwap.js";

const GECKOTERMINAL_BASE = "https://api.geckoterminal.com/api/v2";
const COINGECKO_PUBLIC_BASE = "https://api.coingecko.com/api/v3";
const COINGECKO_PRO_BASE = "https://pro-api.coingecko.com/api/v3";

export type PriceSource = "geckoterminal" | "coingecko-pro";

export function priceSourceInUse(): PriceSource {
  return process.env.COINGECKO_API_KEY ? "coingecko-pro" : "geckoterminal";
}

/** Serial throttle: at most one call per `minGapMs`, queueing the rest. */
export class Throttle {
  private last = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly minGapMs: number) {}

  async wait(): Promise<void> {
    const run = this.queue.then(async () => {
      const now = Date.now();
      const waitMs = this.minGapMs - (now - this.last);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      this.last = Date.now();
    });
    // Keep the chain alive even if a waiter throws.
    this.queue = run.catch(() => {});
    await run;
  }
}

// GeckoTerminal's free limit is ~30 calls/min and Vercel egress IPs are
// shared, so stay under it: >=2.1 s between calls (~28/min). A live
// force-dry-run hit HTTP 429 on 2026-12-12 at the old 1.1 s gap.
const geckoTerminalThrottle = new Throttle(2100);
const coingeckoPublicThrottle = new Throttle(1000);

export interface FetchJsonOptions {
  headers?: Record<string, string>;
  /** Throttle to apply before the request (defaults to none). */
  throttle?: Throttle;
  /** Retries on 429 / 5xx / network errors. Default 3. */
  retries?: number;
}

const RETRY_DELAYS_MS = [3_000, 8_000, 15_000, 25_000];

/** GET JSON with retries on 429/5xx. Throws on a final non-2xx. */
export async function fetchJson<T>(
  url: string,
  opts: FetchJsonOptions = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.throttle) await opts.throttle.wait();
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json", ...(opts.headers ?? {}) },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return (await res.json()) as T;
      const body = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status >= 500;
      lastError = new Error(
        `GET ${url} → HTTP ${res.status}: ${body.slice(0, 300)}`,
      );
      if (!retryable || attempt === retries) throw lastError;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("GET ")) {
        lastError = err;
      } else {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt === retries) throw lastError;
    }
    await new Promise((r) =>
      setTimeout(r, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]),
    );
  }
  throw lastError ?? new Error(`GET ${url} failed`);
}

interface GeckoTerminalOhlcvResponse {
  data?: {
    attributes?: {
      /** [timestamp, open, high, low, close, volume_usd] */
      ohlcv_list?: Array<[number, number, number, number, number, number]>;
    };
  };
  status?: { error_code?: number; error_message?: string };
}

interface ProOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: Array<[number, number, number, number, number, number]>;
    };
  };
}

function toCandles(
  list: Array<[number, number, number, number, number, number]> | undefined,
): Candle[] {
  if (!list) return [];
  return list.map(([timestamp, open, high, low, close, volumeUsd]) => ({
    timestamp,
    open,
    high,
    low,
    close,
    volumeUsd,
  }));
}

export interface OhlcvResult {
  candles: Candle[];
  source: PriceSource;
}

/**
 * 1-minute OHLCV for a pool, ending at `beforeTimestamp` (exclusive
 * upper bound in practice — the API returns candles with
 * timestamp <= beforeTimestamp, most recent first).
 *
 * Fetch MORE than the window (limit 10) and filter to the exact window
 * timestamps in the caller: with limit=5 and before=target+60 the API
 * returns the target+60 candle as well, shifting the window by a minute.
 */
export async function getOhlcvMinute(
  pool: string,
  beforeTimestamp: number,
  limit = 10,
): Promise<OhlcvResult> {
  const source = priceSourceInUse();
  if (source === "coingecko-pro") {
    const key = process.env.COINGECKO_API_KEY as string;
    const url =
      `${COINGECKO_PRO_BASE}/onchain/networks/solana/pools/${pool}/ohlcv/minute` +
      `?aggregate=1&limit=${limit}&before_timestamp=${beforeTimestamp}`;
    const json = await fetchJson<ProOhlcvResponse>(url, {
      headers: { "x-cg-pro-api-key": key },
      throttle: coingeckoPublicThrottle,
    });
    return { candles: toCandles(json.data?.attributes?.ohlcv_list), source };
  }
  const url =
    `${GECKOTERMINAL_BASE}/networks/solana/pools/${pool}/ohlcv/minute` +
    `?aggregate=1&limit=${limit}&currency=usd&before_timestamp=${beforeTimestamp}`;
  const json = await fetchJson<GeckoTerminalOhlcvResponse>(url, {
    throttle: geckoTerminalThrottle,
    retries: 4,
  });
  if (json.status?.error_code) {
    throw new Error(
      `GeckoTerminal error ${json.status.error_code}: ${json.status.error_message}`,
    );
  }
  return { candles: toCandles(json.data?.attributes?.ohlcv_list), source };
}

/** Current USD price per CoinGecko coin id (keyless public endpoint). */
export async function getCurrentPrices(
  ids: string[],
): Promise<Record<string, number>> {
  const url =
    `${COINGECKO_PUBLIC_BASE}/simple/price?ids=${ids.join(",")}&vs_currencies=usd`;
  const json = await fetchJson<Record<string, { usd?: number }>>(url, {
    throttle: coingeckoPublicThrottle,
  });
  const out: Record<string, number> = {};
  for (const id of ids) {
    if (typeof json[id]?.usd === "number") out[id] = json[id].usd as number;
  }
  return out;
}

export interface RwasMarketEntry {
  id: string;
  symbol: string;
  name: string;
  asset_type: string;
  /** Tokenized price data — NOT the underlying stock price. */
  tokenized_market_data?: { current_price?: number };
}

/**
 * Keyless /rwas/markets (proven 200, 2026-12-10). Returns tokenized
 * market data only — there is no underlying-price field in this
 * response, so do not use it as the underlying source. It is used for
 * token-price cross-checks and issuer context.
 */
export async function getRwasMarkets(
  perPage = 100,
): Promise<RwasMarketEntry[]> {
  const url = `${COINGECKO_PUBLIC_BASE}/rwas/markets?per_page=${perPage}`;
  return fetchJson<RwasMarketEntry[]>(url, {
    throttle: coingeckoPublicThrottle,
  });
}

export interface XstocksIssuerToken {
  id: string;
  symbol: string;
  name: string;
  platforms?: Record<string, string>;
}

/** Keyless /rwas/issuers/xstocks-ecosystem — mint resolution by platform. */
export async function getXstocksIssuer(): Promise<{
  tokens: XstocksIssuerToken[];
}> {
  const url = `${COINGECKO_PUBLIC_BASE}/rwas/issuers/xstocks-ecosystem`;
  return fetchJson<{ tokens: XstocksIssuerToken[] }>(url, {
    throttle: coingeckoPublicThrottle,
  });
}
