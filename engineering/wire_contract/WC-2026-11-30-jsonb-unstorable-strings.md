# WC-2026-11-30-jsonb-unstorable-strings — the JSONB codec refuses strings jsonb cannot hold

- **Date:** 2026-11-30 (RC deep audit, RCX-192; W5). Amends `src/core/db/json_codec.ts`
  encodeForJsonb (the one serializer of every matrix jsonb write).
- **Decision:** DEC-12 (gated: `test/unit/json_codec_roundtrip.test.ts` "codec refuses strings jsonb
  cannot hold" — U+0000, a lone high/low surrogate, a NUL in an object KEY, a nested lone surrogate
  → `request.invalid_data`; controls: a surrogate pair, plain text, every JSON scalar pass, and
  Postgres itself refuses the two raw shapes. Old body red; key check off → red).
- **Shape before (TS):** such a string passed the codec; the `::jsonb` cast failed (22P05/22P02) as an
  untyped database error mid-write — an `internal.*` 500, no path.
- **Shape after (TS):** refused before any statement: `request.invalid_data`, `coordinates.path` naming
  the location (`$.a[0].v`, or `… (key)` for an object key).
- **Response shape:** the error code for such input changes from an internal failure to
  `request.invalid_data`; nothing is written either way.
- **Gate reconciliation:** no fixture holds such a string; no fixture change.

## Addendum 2026-12-16 — every bind, not only jsonb (RCZ-081)

The probes and the codec covered jsonb binds. A NUL in request text bound as a plain TEXT
parameter (a search `q` → the string builders' `_Q1_`; `readSectionIdsByFoldedValue`'s `$3::text`)
still reached Postgres: 22021 `invalid byte sequence for encoding "UTF8": 0x00`, an untyped
`internal.unexpected` 500.

- **Shape before:** `{ ok: false, error: { code: 'internal.unexpected' } }`, HTTP 500, an error report.
- **Shape after:** `{ ok: false, error: { code: 'request.invalid_data' } }`, HTTP 400. The DB door
  (`src/core/db/postgres.ts` `unstorableTextFailure`, inside `typedFailure`) types SQLSTATE 22021 and
  22P05 on the pooled and transaction lanes — every statement, whatever builds it. The value is
  never echoed (the driver's message stays the log-only `cause`).
- Gate: `jsonb_probe_unstorable_native` — an authenticated list read of test3 with `q: "a\u0000b"`
  answers `request.invalid_data` / 400; red with the mapping removed.

## Addendum 2026-12-23 — the RAG query (RDA-219)

"Every statement" above means the matrix pool and its transactions. The vector database has its own pool,
which types nothing: a `dd_rag_api` query with a NUL still answered `internal.unexpected` 500. The one door
of every RAG query (`src/ai/bounds.ts` `assertRagQueryBound`) and the `section_tipo` scope now refuse it: `request.invalid_data`, 400,
before anything is embedded or charged. Gate: `embedding_failclosed_native` (RCY-086 block).

## Addendum 2026-12-23 (RDA-628) — the reserved connection

The mapping covered the pooled and the transaction lanes. A statement on a reserved connection (an export's
selection cursor) still answered 500 for a NUL in `q`; it answers the same `request.invalid_data` 400.
Gate: `test/unit/jsonb_probe_unstorable_native.test.ts`.
