# Gap Call Arena — storage service

File-per-entity storage service for Gap Call Arena. Node stdlib only,
zero dependencies.

- `server.mjs` — plain HTTP service; serve it behind HTTPS. Bearer
  auth (`GAP_STORAGE_TOKEN`, timing-safe, fail-closed) on everything
  except `GET /healthz`. Atomic writes (tmp + rename). Entity paths
  must match `^arena/[A-Za-z0-9._/-]+$`, no `..`.
- Endpoints: `GET /healthz`, `GET /v1/list?prefix=`,
  `GET /v1/get?path=`, `POST /v1/batch-get`, `PUT /v1/put?path=`,
  `GET /v1/stats`.
- Data lives in `./data`, one file per entity path
  (`arena/v2/agents/...`, `arena/v2/calls/...`, ...).

Run:

```sh
# .env holds GAP_STORAGE_TOKEN (never committed)
docker compose up -d --build
```

The app reads `GAP_STORAGE_URL` + `GAP_STORAGE_TOKEN` from its
environment when the remote storage backend is selected
(`STORAGE_BACKEND=remote`).
