# WC-2026-11-30-rag-store-unsupported — dense search refuses a pgvector older than 0.8

- **Date:** 2026-11-30 (RC deep audit W10 review 2 #2; the change landed in 8494fb3d5d, W10 review #16).
- **Decision:** DEC-12 (native gate). No owner decision needed: a scoped dense search below pgvector
  0.8 answers SHORT silently (HNSW returns at most `ef_search` candidates, filters after), and a
  silent short answer is a wrong answer — the store is refused loudly instead.

## Shape before

Every dense search (`vector_store.ts runDense`: `denseSearch` / `queryDense`, so `dd_rag_api`
`ask` / `search` / `similar_to` / `similar_objects` / `characterize_object`, `dd_identify_api`
proposals, the MCP RAG tools and the in-app assistant's RAG tools) answered `ok:true` on any
pgvector version — on an older one with possibly-short results for a scoped query.

## Shape after

`applyDenseScanSettings` reads the installed `extversion` in the same statement that sets
`hnsw.iterative_scan = strict_order`; when the extension is below 0.8 (or absent) the request
answers `ok:false`, HTTP 503, `error.code: 'rag.store_unsupported'` (category `unavailable`,
operator disclosure: the message names the installed version and `ALTER EXTENSION vector
UPDATE`; not retryable). On pgvector ≥ 0.8: unchanged shape (results now come through the index).

## Gate

`test/unit/rag_hnsw_index_use_native.test.ts` — the version predicate on real SQL rows
(0.7.4 / 0.8.0 / 0.10.1), the refusal on the real statement text against a substituted
`pg_extension` at 0.7.4 (typed code, nothing set), and the real suite store's `strict_order`.

## Addendum 2026-11-30 — the wire message, Reason, Gate reconciliation, fixture interaction

(W10 review 3 #1.) **Shape after, corrected:** the sentence above that "the message names the
installed version and `ALTER EXTENSION vector UPDATE`" is WRONG for the wire. The disclosure is
`operator` with no `details_keys`, so the wire body carries only `ok:false`, HTTP 503,
`error.code: 'rag.store_unsupported'`, the REGISTRY message `The vector database needs pgvector
0.8 or newer` and `label_key: 'error_rag_store_unsupported'` (catalog text for the operator).
The installed version (`coordinates.extversion`) and the upgrade advice (the thrown
`DedaloError`'s own message) reach the server LOG only.

- **Reason:** the client and the assistant need a typed, labelled refusal they can render ("semantic
  search is unavailable") instead of a 200 with silently short results; the operator gets the
  version and the fix from the log.
- **Gate reconciliation:** no parity gate covers dense RAG search (RAG is TS-native, post-cutover);
  the contract is held by `test/unit/rag_hnsw_index_use_native.test.ts` alone.
- **Fixture interaction (DEC-14b):** no `test/parity/fixtures/oracle_harvest/` interaction records a
  dense RAG search, so no fixture changes and no re-harvest question arises.

## Addendum 2026-12-24 — a vector database that is not UTF8 (RDA-1745)

**Before.** On a `SQL_ASCII` or Latin-1 vector database the schema was applied, and texts were indexed wrong
or not at all, with no refusal.

**After.** The schema step refuses a database whose encoding is not UTF8 with the same code, before any DDL:
index and delete markers are parked under it. The server log carries the encoding found and the
`CREATE DATABASE` clause. The wire message and the label name both causes: `The vector database needs pgvector
0.8 or newer and UTF8 encoding`. Gate: `rag_partition_registry_native` RDA-1745.
