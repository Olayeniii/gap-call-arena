# Gap Call Arena — VPS storage service

File-per-entity storage for Gap Call Arena, running on Esta's Oracle
VPS after the Vercel Blob free-tier store was suspended (Simple
Requests exhausted, 2026-12-12).

- `server.mjs` — Node stdlib only, zero dependencies. Plain HTTP;
  the Cloudflare tunnel terminates TLS. Bearer auth
  (`GAP_STORAGE_TOKEN`, timing-safe, fail-closed) on everything
  except `GET /healthz`. Atomic writes (tmp + rename). Entity paths
  must match `^arena/[A-Za-z0-9._/-]+$`, no `..`.
- Endpoints: `GET /healthz`, `GET /v1/list?prefix=`,
  `GET /v1/get?path=`, `POST /v1/batch-get`, `PUT /v1/put?path=`,
  `GET /v1/stats`.
- Data lives in `./data` on the VPS (`~/gap-call-arena/data`),
  mirroring the old blob layout (`arena/v2/agents/...`,
  `arena/v2/calls/...`, `arena/signer.json`, ...).

Deploy (on the VPS, in `~/gap-call-arena/`):

```sh
# .env holds GAP_STORAGE_TOKEN (mode 600, never committed)
docker compose up -d --build
docker compose logs cloudflared   # prints the trycloudflare URL
```

The Vercel app reads `GAP_STORAGE_URL` + `GAP_STORAGE_TOKEN`
(Production env). Note: trycloudflare quick-tunnel URLs change if
the cloudflared container restarts — update `GAP_STORAGE_URL` on
Vercel if that happens.
