# WC-2026-12-22-publication-api-v2-offset-cap — `offset` stops at 100000 and no `next` link passes it

- **Date:** 2026-12-22 (RC re-audit, finding G3-R1-publication#5-1; the cap itself is SEC7-184).
- Code: `publication/server_api/v2/src/utils/links.ts`, `src/validators.ts`, `src/docs/openapi.yaml`.

## Shape before

SEC7-184 made `offset` above 100000 a `400` on every list and search, undeclared. The `Link` header went on
giving `rel="next"` above it, so a client that followed links ended its walk in a `400`.

## Shape after

- `rel="next"` is absent when `offset + limit` would pass 100000, even though more rows exist
  (`pagination.total`, with `count=true`, still says how many).
- `offset`'s maximum is declared in the OpenAPI document (`maximum: 100000`) and the manual.
- A longer list is walked by range: `sort=section_id&lang=<code>&filter[section_id][gt]=<last id>`.
- Unchanged: the cap, the `400`, `rel="prev"`, every page below the cap.

## Gates

`publication/server_api/v2/tests/links.test.ts` (every `next` given parses through the request validator).
