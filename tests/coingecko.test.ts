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
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => mockResponse(MOCK_LIST)));
  });
  afterEach(() => {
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
});
