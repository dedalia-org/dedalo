# WC-2026-12-24-delete-mode-on-source-only — a `delete_mode` sent in `options` is refused (RDA-976)

**Adopted:** 2026-12-24 · **Area:** `dd_core_api` `delete`

## Shape before (PHP, TS)

`delete` reads its mode from `source.delete_mode` and defaults to `delete_data`. A mode sent in
`options.delete_mode` was ignored without a word: a call asking to remove the records emptied them, kept
their rows and answered `ok`.

## Shape after (TS)

`options.delete_mode` that differs from `source.delete_mode` (also when the source names none) is
`request.invalid_options` (400), before any record is read; nothing is deleted. One that repeats the source's mode
is accepted. `source.delete_mode`, its two values and its default are unchanged. The client always sent it on
`source`.

## Gates

`delete_multi_native`: a mode sent only in `options`, and one that contradicts the source's, are refused and the row
stays byte for byte.

**Fixture interaction (DEC-14b):** none.
