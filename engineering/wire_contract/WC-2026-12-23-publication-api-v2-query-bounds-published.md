# WC-2026-12-23-publication-api-v2-query-bounds-published — the bounds that refuse a request are part of the published contract

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-419).
- **Code:** `publication/server_api/v2/src/constants.ts`, `src/validators.ts`, `src/utils/query-params.ts` (the bounds, in force since SEC7-046/175/182/184/186); `src/docs/openapi.yaml`; `docs/diffusion/publication_api/v2/{security,querying,search_and_fragments}.md`.

## Shape before

The bounds below were enforced and answered `400`, but no document named them.

## Shape after

No behaviour changes. The manual and the OpenAPI document state them:

- 25 filters; 100 values per `in`/`not_in`; 1024 characters per value; `like` 256 characters and 6 wildcards; 5 sort fields;
- `q`: 20 words (each word of a phrase counts), 6 `*` each after 2 characters or more, 3 levels of parentheses, balanced quotes and parentheses;
- `section_tipo`/`component_tipo`: 64 characters.

The escaped excerpt (`&`, `<`, `>`) is recorded in WC-2026-12-22-publication-api-v2-excerpt-html.

## Gates

- Package: `tests/version-agreement.test.ts` — a census over every cap `src/constants.ts` exports (each has its value in a row of security.md, or a reason not to) and the sentences of the OpenAPI document and querying.md built from the constants.
