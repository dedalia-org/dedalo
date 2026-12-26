# WC-2026-12-24-read-ignores-full-count — a `read` answers records whatever `sqo.full_count` says (RDA-1433)

**Adopted:** 2026-12-24 · **Area:** `dd_core_api` `read` (section rows)

## Shape before (PHP, TS)

`sqo.full_count: true` reached the search assembler, which builds the count statement alone for it: a `read`
that carried the key answered one entry that named no record.

## Shape after (TS)

`read` ignores the key and answers the page of records. The total is the `count` action's, which sets the key
itself. `count`, the exports and the MCP search are unchanged.

## Gates

`read_full_count_native`: the same records with and without the key; the total from `count`.

**Fixture interaction (DEC-14b):** none.
