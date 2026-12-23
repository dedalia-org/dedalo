# WC-2026-12-23-publication-api-v2-scan-truncated-notice — excerpts say when a text was not searched to its end, and highlight what matched

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-420, RDA-459, RDA-513).
- **Code:** `publication/server_api/v2/src/services/search.service.ts` (`raiseScanTruncated`), `src/utils/fragments.ts`, `src/utils/fulltext-query.ts` (`booleanTerms`), `src/security/request-budget.ts` (`takeScanChars`), `src/routes/fragments.ts`, `src/mcp/tools.ts`.

## Shape before

- A text past the scan bounds, or the last tapes of an interview, was skipped in silence: `200` with `data: []`.
- Each term charged the whole text again, so four terms spent the 2,000,000 characters of a request on 500,000 of text.
- A search did not highlight a word written with an operator: `+word` and `"a phrase"` came back with no excerpt.

## Shape after

- A top-level `notices` entry `{code: "fragments.scan_truncated", section_ids, message}` on `/fragments`, `/av-fragments`, `/search`, and MCP `get_text_fragment`, `get_av_fragment`, `fulltext_search`. At most one per response; absent when every text was read whole.
- A text is charged once, whatever the number of terms. The bounds themselves (1,000,000 characters of a text, 2,000,000 of a request) are unchanged.
- Search excerpts highlight a phrase as a whole, the full word found for `word*`, and never an excluded word.

## Compatibility

An additive key.

## Gates

- Package: `tests/fragments.test.ts`, `tests/search-decoration.test.ts`, `tests/sec7_wave7_pubapi_security.test.ts`, `tests/sec7_s3_pubapi_hardening.test.ts`.
