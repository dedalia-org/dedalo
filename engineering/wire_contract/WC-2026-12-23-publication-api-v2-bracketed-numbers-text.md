# WC-2026-12-23-publication-api-v2-bracketed-numbers-text — a cell of bare numbers in brackets is text

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-439).
- **Code:** `publication/server_api/v2/src/utils/parse-json.ts` (`isBracketedNumbers`).

## Shape before

`[1936]`, `[1936.50]` in a text column were served as the arrays `[1936]`, `[1936.5]`: the cataloguer's brackets lost, the digits changed.

## Shape after

A cell whose whole text is bare numbers in brackets is served as the string it is. Diffusion writes lists of ids as strings (`["1","2"]`), which are decoded as before, as is any other JSON array or object.

## Compatibility

A column published as an array of bare JSON numbers (not written by the current diffusion for relations) is now a string: `JSON.parse` it. Relation resolution reads such cells as before.

## Gates

- Package: `tests/parse-json.test.ts`.
