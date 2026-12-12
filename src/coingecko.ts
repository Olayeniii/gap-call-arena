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
 * COINGECKO_API_KEY is set in the server environment, OHLCV reads use
 * pro-api with the `x-cg-pro-api-key` header as the primary source.
 * The key test returned 200s on 2026-12-11 (search, token, OHLCV
 * minute — timeframe in the path, /ohlcv/minute). If a pro read fails
 * after its retries, the client logs the fallback loudly and retries
 * the same window on keyless GeckoTerminal. Every result carries the
 * source that actually served it; pro data is claimed only when a pro
 * response was actually fetched.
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

/**
 * The configured primary source. This is NOT proof of the source that
 * served a given fetch — use OhlcvResult.source / Settlement.price_source
 * for that (a pro failure falls back to GeckoTerminal).
 */
export function priceSourceInUse(): PriceSource {
  return process.env.COINGECKO_API_KEY?.trim() ? "coingecko-pro" : "geckoterminal";
}

/** Deterministic summary of the sources that actually served fetches. */
export function summarizePriceSources(sources: Iterable<PriceSource>): string {
  const seen = new Set(sources);
  if (seen.size === 0) return priceSourceInUse();
  if (seen.size === 1) return [...seen][0];
  return "mixed:coingecko-pro+geckoterminal";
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
  /** Per-attempt timeout in ms. Default 30s (settlement path). */
  timeoutMs?: number;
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
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Accept: "application/json", ...(opts.headers ?? {}) },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === retries) throw lastError;
      await new Promise((r) =>
        setTimeout(r, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]),
      );
      continue;
    }
    if (res.ok) return (await res.json()) as T;
    const body = await res.text().catch(() => "");
    const retryable = res.status === 429 || res.status >= 500;
    lastError = new Error(
      `GET ${url} → HTTP ${res.status}: ${body.slice(0, 300)}`,
    );
    // Non-retryable statuses (401/403/404...) fail immediately — a bad
    // pro key must fall back now, not after 26 s of pointless retries.
    if (!retryable || attempt === retries) throw lastError;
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
  status?: { error_code?: number; error_message?: string };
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
  /** Source that actually served this fetch (after any fallback). */
  source: PriceSource;
  /** Set when the configured primary failed and another source served. */
  fallback_from?: PriceSource;
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

async function getOhlcvMinutePro(
  pool: string,
  beforeTimestamp: number,
  limit: number,
  key: string,
): Promise<OhlcvResult> {
  // Exact pro path verified live 2026-12-11 (HTTP 200): timeframe in
  // the path, aggregate/limit as query params. CoinGecko's onchain
  // OHLCV docs also define before_timestamp (page backward from a
  // candle) and currency=usd (volume in USD, matching VWAP semantics).
  const url =
    `${COINGECKO_PRO_BASE}/onchain/networks/solana/pools/${pool}/ohlcv/minute` +
    `?aggregate=1&limit=${limit}&currency=usd&before_timestamp=${beforeTimestamp}`;
  const json = await fetchJson<ProOhlcvResponse>(url, {
    headers: { "x-cg-pro-api-key": key },
    throttle: coingeckoPublicThrottle,
  });
  if (json.status?.error_code) {
    throw new Error(
      `CoinGecko pro error ${json.status.error_code}: ${json.status.error_message ?? "unknown error"}`,
    );
  }
  const list = json.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) {
    throw new Error("CoinGecko pro OHLCV response missing data.attributes.ohlcv_list");
  }
  return { candles: toCandles(list), source: "coingecko-pro" };
}

async function getOhlcvMinuteGeckoTerminal(
  pool: string,
  beforeTimestamp: number,
  limit: number,
): Promise<OhlcvResult> {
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
  return { candles: toCandles(json.data?.attributes?.ohlcv_list), source: "geckoterminal" };
}

/**
 * 1-minute OHLCV for a pool, ending at `beforeTimestamp` (exclusive
 * upper bound in practice — the API returns candles with
 * timestamp <= beforeTimestamp, most recent first).
 *
 * Fetch MORE than the window (limit 10) and filter to the exact window
 * timestamps in the caller: with limit=5 and before=target+60 the API
 * returns the target+60 candle as well, shifting the window by a minute.
 *
 * Source selection: CoinGecko pro is primary when COINGECKO_API_KEY is
 * set (fetchJson retries 429/5xx/network failures first); on a final
 * pro failure the same window is fetched from GeckoTerminal and the
 * fallback is logged loudly. The key is sent only in the
 * x-cg-pro-api-key header and is redacted from any logged error.
 */
export async function getOhlcvMinute(
  pool: string,
  beforeTimestamp: number,
  limit = 10,
): Promise<OhlcvResult> {
  const key = process.env.COINGECKO_API_KEY?.trim();
  if (!key) {
    return getOhlcvMinuteGeckoTerminal(pool, beforeTimestamp, limit);
  }
  try {
    return await getOhlcvMinutePro(pool, beforeTimestamp, limit, key);
  } catch (proErr) {
    const proMessage = redactSecret(
      proErr instanceof Error ? proErr.message : String(proErr),
      key,
    );
    console.error(
      `[price-source] CoinGecko pro OHLCV failed for pool ${pool} ` +
        `(before_timestamp=${beforeTimestamp}, limit=${limit}); ` +
        `falling back to GeckoTerminal for this window. Pro error: ${proMessage}`,
    );
    try {
      const fallback = await getOhlcvMinuteGeckoTerminal(pool, beforeTimestamp, limit);
      return { ...fallback, fallback_from: "coingecko-pro" };
    } catch (fallbackErr) {
      const fallbackMessage = redactSecret(
        fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        key,
      );
      throw new Error(
        `OHLCV fetch failed for pool ${pool}: CoinGecko pro failed (${proMessage}); ` +
          `GeckoTerminal fallback failed (${fallbackMessage})`,
      );
    }
  }
}

/**
 * Current USD price per CoinGecko coin id (keyless public endpoint).
 * Informational only — short timeout + one retry so a slow price check
 * can never hang get_round (callers also serve stale cache, see
 * server.ts currentPricesWithBudget).
 */
export async function getCurrentPrices(
  ids: string[],
): Promise<Record<string, number>> {
  const url =
    `${COINGECKO_PUBLIC_BASE}/simple/price?ids=${ids.join(",")}&vs_currencies=usd`;
  const json = await fetchJson<Record<string, { usd?: number }>>(url, {
    throttle: coingeckoPublicThrottle,
    timeoutMs: 4_000,
    retries: 1,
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
