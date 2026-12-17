# WC-2026-12-17-section-terms-id-identity — get_section_terms reads an address under its canonical id; an oversized non-address id is dropped

- **Date:** 2026-12-17 (RC deep audit Phase C2 — Z2, RCZ-034; the RCY-001 class through `section_id`).
- **Decision:** none new — the RCY-001 rule "no process-cache key holds an unvalidated request string".
- Code: `src/core/api/handlers/section_terms.ts` (`termIdentity`, `withinTermIdBound`),
  `src/core/api/handlers/dd_core_api.ts` (`get_section_terms`),
  `src/core/ts_object/term_resolver.ts` (`termCacheKeyBytes`, read-only).

## Shape before

Each batch entry's `section_id` reached the term read — and the process-wide term cache key — in the
spelling the client sent. A zero-padded address (`'000…7'`, up to the 4 MiB string bound) passed the
record-scope probe as record 7 and left one multi-megabyte cache key per request; it also escaped the
per-record eviction (`invalidateNode(tipo, 7)` removes `tipo_7_…` only).

## Shape after

- An **address** (a spelling `Number()` reads as a safe integer) is read and cached under its canonical
  int. The response map is still keyed by the client's own `${section_tipo}_${section_id}`.
- A **non-address** id (an external remote id, a graph token) longer than `SCALAR_BOUNDS.identifier`
  (128) is dropped from the batch like any malformed entry (absent from the answer, no notice). A
  non-address id within the bound is unchanged.
- **Wire:** only the oversized non-address entry changes (was answered `''`, now omitted).
- **Fixtures:** no frozen gate sends such an id; no re-harvest.

## Gates

`test/unit/section_terms_read_door_native.test.ts` → "what a request leaves in the process (RCZ-034)";
`test/unit/section_terms_native.test.ts` → "the term identity (RCZ-034)".
