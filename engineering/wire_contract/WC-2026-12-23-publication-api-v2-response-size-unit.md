# WC-2026-12-23-publication-api-v2-response-size-unit — one unit for the size of an answer, the batch envelope included

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-422, RDA-460, RDA-461).
- **Code:** `publication/server_api/v2/src/security/request-budget.ts`, `src/db/result-probe.ts` (`cellBytesSql`), `src/services/batch.service.ts`, `src/utils/response.ts` (`batchEnvelope`), `src/mcp/tools.ts`.

## Shape before

- The rows were measured in one unit before the read, another after it and a third on MCP, so an answer could pass the ~32 MB bound or be refused below it.
- The results of a `/batch` were serialised together with no measure of the whole.
- The documents said a batch runs 20 queries in parallel.

## Shape after

- The unit is the UTF-8 bytes of the JSON sent, at every door. The bound is unchanged.
- A `/batch` result that would carry the envelope past the bound is replaced by an inline `413` `response-too-large`; its siblings keep their data and the envelope stays `200`.
- Documented as it runs: at most 2 queries at a time (1 when `DB_POOL_MAX` is 3 or less), under one shared deadline.

## Gates

- Package: `tests/result-weight.test.ts`, `tests/mcp-weight.test.ts`, `tests/batch-contract.test.ts`.
- Root, suite MariaDB: `test/unit/publication_api_v2_result_bounds_native.test.ts` legs P and E (what MariaDB measures equals what is charged, for quotes, line breaks, control characters and JSON cells).
