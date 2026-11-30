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
