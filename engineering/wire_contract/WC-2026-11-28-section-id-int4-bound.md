# WC-2026-11-28-section-id-int4-bound — an Id search bound past int4 is answered exactly, never cast

- **Date:** 2026-11-28 (RC delta audit RCD-38, S3).
- **Decision:** none needed — the old behaviour was an internal error, not a shape; the answer
  follows from the int4 column (`INT4_MAX`, `src/core/concepts/section_id.ts`).

## Shape before (PHP)

`trait.search_component_section_id.php` digit-stripped the q and interpolated it against the
integer column; a value past int4 made Postgres fail the query (22003) — the search errored.

## Shape before (TS, the defect)

`builder_section_id.ts` digits-only with no magnitude cap, every bound bound as `$n::integer`
(and the `,` sequence as `'{…}'::integer[]`). `5...99999999999`, `=99999999999`,
`1,99999999999` aborted the WHOLE search with 22003 "value out of range for type integer" → an
`internal.unexpected` 500; a session-saved SQO re-threw on every list load of that section.

## Shape after (TS)

`int4Comparison` / `buildSequence`: a bound past `INT4_MAX` (leading zeros magnitude-neutral) is
never cast. No id lies above `INT4_MAX`, so:

- `=` / `>` / `>=` past it (also a range LOW side) → `section_id::integer > 2147483647` — no id;
- `<` / `<=` / `!=` past it (also a range HIGH side) → `section_id::integer <= 2147483647` — every id;
- `,` sequence: out-of-range members are left out; none in range → the no-id predicate.

The clause is never dropped (a dropped leaf widens the result). In-range bounds are
byte-identical (`builder_shallow_snapshot` unchanged). Deep-path `!=` keeps its NEG twin
(`=` past int4 → no id → NOT → true), the same answer.

## Reason

A typo or a pasted external id in the Id filter must not turn every list load into a 500.

## Gate reconciliation

No frozen-fixture gate carries an out-of-int4 Id bound; no fixture edit. Gate:
`test/unit/search_section_id_int4_range_native.test.ts` (rows executed against an inline
`(-1, 0, 5, INT4_MAX-1, INT4_MAX)` table: every operator, range side, sequence, the exact edge,
leading zeros, a megabyte of digits, the full pipeline on `test3`/`test102`).
