# WC-2026-12-23-rag-seed-typed — a seed the store cannot hold is a typed refusal (RDA-791)

**Adopted:** 2026-12-23 · **Area:** `dd_rag_api` `similar_to`, `similar_objects`, `characterize_object`

## Shape before (TS)

A `section_id` over 2147483647, a fraction, or a NUL in `section_tipo` or `view` reached the vector
database and answered `internal.unexpected` (500).

## Shape after (TS)

The three actions read one seed rule: a well-formed `section_tipo` and an integer `section_id` from 1 to
2147483647 (a numeric string is accepted), else `request.invalid_options`. A `view` the store cannot bind is
`request.invalid_data`.

## Gates

`rag_ask` RDA-791.

**Fixture interaction (DEC-14b):** none.
