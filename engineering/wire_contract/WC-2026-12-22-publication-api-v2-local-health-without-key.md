# WC-2026-12-22-publication-api-v2-local-health-without-key — the host's own health probe needs no API key

- **Date:** 2026-12-22 (RC re-audit, finding G3-R9-publication#4-1).
- Code: `publication/server_api/v2/src/security/auth.ts` (`isLocalHealthProbe`), `src/router.ts`,
  `src/routes/health.ts` (`handleHealthStatus`).

## Shape before

With `API_KEYS` set every route answered `401` without `X-API-Key`, `/health` included. The publication host
agent probes `/health` on v2's unix socket and holds no key: every install and rollback was refused.

## Shape after

- `GET /health` on the unix socket (`UNIX_SOCKET`), without `X-API-Key` and without any proxy header
  (`X-Forwarded-For`, `X-Forwarded-Host`, `Forwarded`, `Via`): `{ "status": "ok" | "error" }`, `200` / `503`.
  No database name, uptime or version.
- Unchanged: `/health` through the web server or on a TCP port, every other route, a wrong key (`401`), and
  the full body for a keyed caller or when no key is set.

## Gates

`publication/server_api/v2/tests/unix-socket.test.ts` (a v2 process booted with `API_KEYS`, over its socket).
