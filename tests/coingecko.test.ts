/**
 * Tests: CoinGecko client — window filtering + 429 retry, with a
 * mocked fetch (no network in unit tests; the live path is proven by
 * scripts/prove-tools.ts and the backfill run).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { getOhlcvMinute } from "../src/coingecko.js";
import { fetchWindow } from "../src/settle.js";

const NVDAX_POOL = "49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6";

// What GeckoTerminal returns for before_timestamp=1796418060, limit=10:
// the 21:01 candle first, then the 5 window candles, then older ones.
const MOCK_LIST: Array<[number, number, number, number, number, number]> = [
  [1796418060, 138.43, 139.12, 138.35, 139.05, 2187.4],
  [1796418000, 139.37, 140.07, 138.43, 138.43, 12295.83],
  [1796417940, 138.84, 140.1, 138.68, 139.37, 11922.96],
  [1796417880, 138.9, 139.66, 138.83, 138.84, 8581.15],
  [1796417820, 139.18, 139.18, 138.43, 138.9, 14138.17],
  [1796417760, 139.16, 139.33, 138.49, 139.18, 1964.8],
  [1796417700, 139.0, 139.2, 138.9, 139.16, 900.0],
];

function mockResponse(list: typeof MOCK_LIST) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      data: { attributes: { ohlcv_list: list } },
    }),
    text: async () => "",
  };
}

describe("getOhlcvMinute / fetchWindow", () => {
  const savedKey = process.env.COINGECKO_API_KEY;
  beforeEach(() => {
    delete process.env.COINGECKO_API_KEY;
    vi.stubGlobal("fetch", vi.fn(async () => mockResponse(MOCK_LIST)));
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("fetches limit=10 before end+60 and filters to the exact 5-minute window", async () => {
    const { candles, source } = await fetchWindow(NVDAX_POOL, 1796418000);
    expect(source).toBe("geckoterminal");
    expect(candles.map((c) => c.timestamp)).toEqual([
      1796418000, 1796417940, 1796417880, 1796417820, 1796417760,
    ]);
    // The 21:01 candle (outside the window) must NOT leak in.
    expect(candles.some((c) => c.timestamp === 1796418060)).toBe(false);
    const url = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(url).toContain("limit=10");
    expect(url).toContain("before_timestamp=1796418060");
  });

  it("retries a 429 then succeeds", async () => {
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockImplementationOnce(async () => ({
      ok: false,
      status: 429,
      json: async () => ({}),
      text: async () => "rate limited",
    }));
    fetchMock.mockImplementationOnce(async () => mockResponse(MOCK_LIST));
    const { candles } = await getOhlcvMinute(NVDAX_POOL, 1796418060, 10);
    expect(candles).toHaveLength(7);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 40_000);

  it("uses CoinGecko pro primary when COINGECKO_API_KEY is set", async () => {
    const dummyKey = "test-pro-key-not-a-real-secret";
    process.env.COINGECKO_API_KEY = dummyKey;
    const result = await getOhlcvMinute(NVDAX_POOL, 1796418060, 10);
    expect(result.source).toBe("coingecko-pro");
    expect(result.fallback_from).toBeUndefined();
    expect(result.candles).toHaveLength(7);
    expect(JSON.stringify(result)).not.toContain(dummyKey);

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe(
      `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${NVDAX_POOL}` +
        `/ohlcv/minute?aggregate=1&limit=10&currency=usd&before_timestamp=1796418060`,
    );
    expect(init.headers["x-cg-pro-api-key"]).toBe(dummyKey);
    expect(url).not.toContain(dummyKey);
  });

  it("retries a pro 429, then reports coingecko-pro only after a pro success", async () => {
    const dummyKey = "test-pro-key-not-a-real-secret";
    process.env.COINGECKO_API_KEY = dummyKey;
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockImplementationOnce(async () => ({
      ok: false,
      status: 429,
      json: async () => ({}),
      text: async () => "rate limited",
    }));
    fetchMock.mockImplementationOnce(async () => mockResponse(MOCK_LIST));
    const result = await getOhlcvMinute(NVDAX_POOL, 1796418060, 10);
    expect(result.source).toBe("coingecko-pro");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toContain("pro-api.coingecko.com");
      expect(call[1].headers["x-cg-pro-api-key"]).toBe(dummyKey);
    }
  }, 40_000);

  it("falls back loudly to GeckoTerminal after a final pro failure, without logging the key", async () => {
    const dummyKey = "test-pro-key-not-a-real-secret";
    process.env.COINGECKO_API_KEY = dummyKey;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("pro-api.coingecko.com")) {
        return {
          ok: false,
          status: 401,
          json: async () => ({}),
          text: async () => "invalid key",
        };
      }
      return mockResponse(MOCK_LIST);
    });

    const result = await getOhlcvMinute(NVDAX_POOL, 1796418060, 10);
    expect(result.source).toBe("geckoterminal");
    expect(result.fallback_from).toBe("coingecko-pro");
    expect(result.candles).toHaveLength(7);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("pro-api.coingecko.com");
    expect(fetchMock.mock.calls[1][0]).toContain("api.geckoterminal.com");
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("falling back to GeckoTerminal"),
    );
    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).not.toContain(dummyKey);
    expect(JSON.stringify(result)).not.toContain(dummyKey);
  });

  it("treats a whitespace-only key as absent and uses GeckoTerminal", async () => {
    process.env.COINGECKO_API_KEY = "   ";
    const result = await getOhlcvMinute(NVDAX_POOL, 1796418060, 10);
    expect(result.source).toBe("geckoterminal");
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls[0][0]).toContain("api.geckoterminal.com");
    expect(fetchMock.mock.calls[0][1].headers["x-cg-pro-api-key"]).toBeUndefined();
  });
});
