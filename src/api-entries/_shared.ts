import type { IncomingMessage, ServerResponse } from "node:http";
import { ArenaService } from "../server.js";
import { ensureSigner, syncDbDown, syncDbUp } from "../blob-store.js";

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

export function queryParam(req: ApiRequest, name: string): string | undefined {
  const fromQuery = req.query?.[name];
  if (typeof fromQuery === "string") return fromQuery;
  const url = new URL(req.url ?? "/", "https://gap-call-arena.vercel.app");
  return url.searchParams.get(name) ?? undefined;
}
