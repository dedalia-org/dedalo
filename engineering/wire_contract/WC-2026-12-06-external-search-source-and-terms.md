# WC-2026-12-06-external-search-source-and-terms — the search caller must be a real pair; its terms are bounded

- **Date:** 2026-12-06 (RC deep audit RCX-228, RCX-227; lane W11).
- **Why:**
  - RCX-228: `dd_external_api.search` granted on `getPermissions(principal, source.section_tipo,
    source.tipo)` alone, both from the client. `ruleOrderGrant` answers dd655 (temp presets,
    edit) and dd1324 (tools register, read) for ANY tipo before the profile is read, so any user
    named `{tipo: <external-bound component>, section_tipo: 'dd655'}` and drove its outbound
    search (target context + remote rows returned).
  - RCX-227: `readTerms` took any number of terms of any length; they become ONE outbound URL
    (up to 9× longer once percent-encoded) and the coalescing key.
- **Shape after:**
  1. After existence and BEFORE the grant: `tipoBelongsToSection(source.tipo, source.section_tipo)`
     (virtual-aware, as map_tile's `mayReadGeolocation`). A non-member pair answers exactly like
     an unknown tipo: 400 `request.invalid_source` "unknown source tipo" (no membership oracle).
  2. Terms (`terms[]` or `q`): at most `SCALAR_BOUNDS.searchTerms` (256) and at most
     `SCALAR_BOUNDS.searchQ` (65 536) characters in all, else 400 `request.invalid_options`
     ("terms must hold at most 256 terms" / "the search terms must hold at most 65536 characters
     in all") — refused, never truncated.
- **Compatibility:** a client sending its component under its real section is unchanged (the
  client builds `source` from the component's own context). The existing action gate named a
  non-member pair (`test61@test3`; test61 is a node of test65) and was re-pointed.
- **Gates:** `test/unit/external_search_action_native.test.ts` (dd655 rule-grant precondition;
  test61@dd655 → 400 for a reader and the superuser; member control 200; 257 terms / 65 537
  chars / one long q → 400 with the sentence; exactly at both bounds → 200). Mutants red:
  membership check off, count bound off, length bound off. crap baseline dd_external_api 26 → 24
  (source checks extracted to `assertSearchSource`).
