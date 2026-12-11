# WC-2026-12-11-publication-api-v2-av-terms-lang — Publication API v2: AV fragment `terms` per term, labelled in the transcription's language, never dropped

- **Date:** 2026-12-11 (RC deep audit RCY-266 + RCY-275, Phase C lane C6-V2; review-diff C6 S3 #14).
- **Decision:** the `terms` of `GET /{db}/av-indexation-fragment` (and the MCP tool
  `get_av_indexation_fragment`, same service) are one entry per `term_id`, capped at 10 DISTINCT
  terms, labelled in the language of the transcription served — and a term with no row in that
  language stays listed, labelled from another language.
- **Shape before → after:**
  - **cap**: `DISTINCT (term_id, term) LIMIT 10` over a thesaurus published one row per
    (term, lang) — a 3-language thesaurus listed as few as 4 terms → `GROUP BY term_id … LIMIT 10`:
    up to 10 distinct terms, so a fragment can list MORE terms than before.
  - **label**: an arbitrary language's row → the transcription's language
    (`MIN(term)` of the term's rows in it, or of a table without a `lang` column).
  - **untranslated term**: listed with its only label (before the lang work) → briefly FILTERED
    OUT by the language (same-day RCY-266 commit `2e12d56b64`: an indexation fact vanished from the
    public answer with no notice) → listed, labelled `MIN(term)` over every language
    (`COALESCE(<label in lang>, MIN(term))`, `av-indexation.service.ts` `termsForLocatorSql`).
  - **MCP `get_av_fragments` default table** (RCY-275): the literal `interview` → the configured
    `AV_TABLE`.
- **Compatibility:** `terms` keeps its shape (`{term_id, term}[]`); a client may see more terms and
  labels in the transcription's language. No term that indexes the locator is dropped.
- **Gate:** `test/unit/publication_api_v2_result_bounds_native.test.ts` leg L (real MariaDB: 12
  terms × 3 languages → 10 distinct terms; `lg-spa` labels all Spanish; `lg-deu` — no term
  translated — still the same 10 terms, labelled from `lg-cat`; a lang-less table unfiltered; red
  with the language filter restored); `publication/server_api/v2/tests/integration.test.ts` (the
  label's language is bound, first) and `tests/mcp-locator.test.ts` (MCP default table). No parity
  gate covers v2; no fixture re-harvest.
