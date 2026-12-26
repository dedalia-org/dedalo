# WC-2026-12-23-publication-api-v2-search-words-as-indexed — a search reads and marks words as the FULLTEXT index does

- **Date:** 2026-12-23 (RC deep audit phase C2 re-audit: RDA-843, RDA-856, RDA-857, lane M).
- **Code:** `publication/server_api/v2/` `src/utils/fulltext-query.ts`, `src/utils/whole-word.ts`, `src/utils/fragments.ts` (`previewTerms`), `src/validators.ts`.

## Shape before

- The excerpts of a search marked the letters of a word wherever they stood: `mar` marked `Marta`; `malaga` found `Málaga` in the index and marked nothing.
- `word*` needed two characters counted without combining marks, so `हिन्दी*` or a decomposed `é` could be refused or miscounted.
- Words joined by punctuation counted as one towards the 20 of `q`, although the index searches each.

## Shape after

- An excerpt marks whole words: capitals and accents make no difference, `word*` marks the word to its end, and a phrase is found across punctuation, as in the index.
- A combining mark belongs to its word; a character counts once however it was typed.
- `q` is split where the index splits it: `a,b/c-d` is four words, and past 20 words it is a `400`.
- `/fragments` and `/av-fragments` are unchanged: their `terms` are literal.

## Compatibility

The rows found and their `relevance` are the same. A `q` of more than 20 words written without spaces, accepted until now, is a `400`.

## Gates

Package: `tests/fragments.test.ts`, `tests/sec7_s3_pubapi_hardening.test.ts`. Root: `publication_api_v2_result_bounds_native` leg W, against the FULLTEXT index of the suite MariaDB.
