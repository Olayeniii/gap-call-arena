/**
 * Remote storage backend: env-configured HTTP entity store
 * (GAP_STORAGE_URL + GAP_STORAGE_TOKEN).
 *
 * Implements the BlobBackend interface against a small HTTP service:
 *   Auth: Authorization: Bearer $GAP_STORAGE_TOKEN (all but /healthz)
 *   GET  /v1/list?prefix=        -> { paths: [...] }
 *   GET  /v1/get?path=           -> text, or 404
 *   POST /v1/batch-get {paths}   -> { entities: { path: text|null } }
 *   PUT  /v1/put?path= body=text -> { ok: true }
 *
 * batchGet lets the entity store fetch every entity in ONE request.
 * Failure behaviour: 10s timeout per attempt; 2 retries with backoff
 * on 5xx / network errors only. 4xx fails fast and loudly.
 * Selecting this backend without URL/token throws at construction.
 */

import type { BlobBackend } from "./blob-store.js";

export interface RemoteStorageOptions {
  baseUrl: string;
  token: string;
  /** Per-attempt timeout (ms). Default 10_000. */
  timeoutMs?: number;
  /** Retries after the first attempt, on 5xx/network. Default 2. */
  retries?: number;
  /** Base backoff (ms), doubled per retry. Default 250. */
  backoffMs?: number;
  /** Injectable fetch for tests. Default global fetch. */
  fetchImpl?: typeof fetch;
}

export class RemoteStorageBackend implements BlobBackend {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: RemoteStorageOptions) {
    if (!opts.baseUrl || !opts.baseUrl.trim()) {
      throw new Error(
        "STORAGE_BACKEND=remote selected but GAP_STORAGE_URL is missing — refusing to start on the wrong storage",
      );
    }
    if (!opts.token || !opts.token.trim()) {
      throw new Error(
        "STORAGE_BACKEND=remote selected but GAP_STORAGE_TOKEN is missing — refusing to start on the wrong storage",
      );
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.retries = opts.retries ?? 2;
    this.backoffMs = opts.backoffMs ?? 250;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Build from env; throws loudly when the env pair is incomplete. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): RemoteStorageBackend {
    return new RemoteStorageBackend({
      baseUrl: env.GAP_STORAGE_URL ?? "",
      token: env.GAP_STORAGE_TOKEN ?? "",
    });
  }

  private async request(
    method: string,
    pathAndQuery: string,
    body?: string,
  ): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) {
        await new Promise((r) =>
          setTimeout(r, this.backoffMs * 2 ** (attempt - 1)),
        );
      }
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${pathAndQuery}`, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.status >= 500 && attempt < this.retries) {
          lastErr = new Error(`remote storage ${method} ${pathAndQuery} -> ${res.status}`);
          continue;
        }
        return res;
      } catch (err) {
        // Network error / timeout: retryable.
        lastErr = err;
        if (attempt >= this.retries) throw err;
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`remote storage ${method} ${pathAndQuery} failed`);
  }

  private async expectOk(res: Response, what: string): Promise<void> {
    if (res.ok) return;
    const detail = await res.text().catch(() => "");
    throw new Error(
      `remote storage ${what} failed: HTTP ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ""}`,
    );
  }

  async getText(path: string): Promise<string | null> {
    const res = await this.request(
      "GET",
      `/v1/get?path=${encodeURIComponent(path)}`,
    );
    if (res.status === 404) return null;
    await this.expectOk(res, `get ${path}`);
    return await res.text();
  }

  async putText(path: string, text: string): Promise<void> {
    const res = await this.request(
      "PUT",
      `/v1/put?path=${encodeURIComponent(path)}`,
      text,
    );
    await this.expectOk(res, `put ${path}`);
  }

  async listPaths(prefix: string): Promise<string[]> {
    const res = await this.request(
      "GET",
      `/v1/list?prefix=${encodeURIComponent(prefix)}`,
    );
    await this.expectOk(res, `list ${prefix}`);
    const data = (await res.json()) as { paths?: unknown };
    if (!Array.isArray(data.paths)) {
      throw new Error(`remote storage list ${prefix}: malformed response (no paths array)`);
    }
    return data.paths.filter((p): p is string => typeof p === "string");
  }

  /** Fetch many entities in one request; missing paths map to null. */
  async batchGet(paths: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (paths.length === 0) return out;
    const res = await this.request(
      "POST",
      "/v1/batch-get",
      JSON.stringify({ paths }),
    );
    await this.expectOk(res, "batch-get");
    const data = (await res.json()) as {
      entities?: Record<string, string | null>;
    };
    if (!data.entities || typeof data.entities !== "object") {
      throw new Error("remote storage batch-get: malformed response (no entities object)");
    }
    for (const path of paths) out.set(path, data.entities[path] ?? null);
    return out;
  }
}
