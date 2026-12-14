import type { IncomingMessage, ServerResponse } from "node:http";
import { ArenaService, httpStatusForError, warmPriceCache } from "../server.js";
import { ensureSigner, syncDbDown, syncDbUp } from "../blob-store.js";

// Cold-start warm: as soon as an instance boots, pull storage + signer
// + current prices into cache so the first judge/agent call after idle
// doesn't pay for all three. Fire-and-forget; failures just mean the
// first request does the work itself.
void (async () => {
  try {
    await syncDbDown();
    await ensureSigner();
    warmPriceCache();
  } catch {
    // best-effort warm only
  }
})();

export type ApiRequest = IncomingMessage & { body?: unknown; query?: Record<string, string | string[]> };
export type ApiResponse = ServerResponse & {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
};

/** Load per-entity Blob union, run handler, write back changed entities only. */
export async function withArena<T>(
  fn: (service: ArenaService, signerPubkey: string) => Promise<T>,
): Promise<T> {
  const dbPath = await syncDbDown();
  const signerPubkey = await ensureSigner();
  try {
    return await fn(new ArenaService({ dbPath }), signerPubkey);
  } finally {
    await syncDbUp(dbPath);
  }
}

export function sendJson(res: ApiResponse, code: number, body: unknown): void {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.setHeader("access-control-allow-origin", "*");
  res.end(JSON.stringify(body, null, 2));
}

/**
 * Domain-error response: not-found → 404, bad request → 400, anything
 * else → 500. Body shape is unchanged ({ error, data_by }).
 */
export function sendError(res: ApiResponse, err: unknown): void {
  sendJson(res, httpStatusForError(err), {
    error: err instanceof Error ? err.message : String(err),
    data_by: "CoinGecko API",
  });
}

export function queryParam(req: ApiRequest, name: string): string | undefined {
  const fromQuery = req.query?.[name];
  if (typeof fromQuery === "string") return fromQuery;
  const url = new URL(req.url ?? "/", "https://gap-call-arena.vercel.app");
  return url.searchParams.get(name) ?? undefined;
}
