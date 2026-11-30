# WC-2026-11-30-inverse-search-shape-refusal — law (c)'s scope and seed keys are judged by the classifier

- **Date:** 2026-11-30 (RC deep audit, RCX-256; W5). Amends WC-2026-10-30-observer-external-value-laws
  (the closed refusal set of `src/core/section/record/external_laws/classify.ts`).
- **Decision:** DEC-12 (gated: `test/unit/external_law_classify.test.ts` "law (c) with a malformed
  scope or seed" — a scalar / empty-string / numeric / object `section_to_search` and a non-array
  `data_from_field` refuse `inverse_search_malformed` under the refused-law counters; controls:
  absent, `'all'` and array shapes classify as law (c). Classifier check off → red).
- **Shape before (TS):** `section_to_search` and `data_from_field` were passed on verbatim ("the
  search validates"): a scalar scope threw a TypeError in every recompute of the mirror (the search
  maps it); a non-array seed silently dropped the seed peers.
- **Shape after (TS):** a new refusal reason `inverse_search_malformed` (counters
  `observers_law_refused` + alias), named with the offending value, like every other malformed
  shape of the closed set. Such a node is not a law (c) observer: no recompute runs.
- **Response shape:** no wire field changes; the observer subscription contract / boot report
  names the new reason for such a node.
- **Gate reconciliation:** no fixture or vendored ontology node carries such a shape (the
  classify sweep over the fixture ontology stays green); no fixture change.
