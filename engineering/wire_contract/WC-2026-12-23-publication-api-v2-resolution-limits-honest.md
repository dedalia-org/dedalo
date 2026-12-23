# WC-2026-12-23-publication-api-v2-resolution-limits-honest — relation resolution reports what it leaves out

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-476, RDA-477, RDA-558).
- **Code:** `publication/server_api/v2/src/services/resolve.service.ts` (`raiseInverseTruncated`, `assertExpandedCardinality`).

## Shape before

- `resolve_inverse_relations` cut a `dd_relations` cell at its first 50 locators, before dropping those outside the map: mapped relations past the 50th were lost with no sign. A record named by several locators came back several times.
- Each locator cost two database statements, so a default page answered `429` from about 2.5 inbound relations per record.
- A map of 4 dotted paths was refused as naming 12 columns.

## Shape after

- A table is read once for the whole page, and each related record is returned once.
- The bound counts distinct **mapped** records, first in stored order. When a cell holds more, one notice `{code: "resolve.inverse_truncated", records, omitted, message}` per response.
- The refusal states the levels it counted: `resolve_relations resolves 12 columns: the 4 named and the levels their paths pass through (…); at most 10 may be resolved in one request`.

## Compatibility

An additive key and a changed `detail` text.

## Gates

- Package: `tests/integration.test.ts`, `tests/sec7_s3_pubapi_hardening.test.ts`.
