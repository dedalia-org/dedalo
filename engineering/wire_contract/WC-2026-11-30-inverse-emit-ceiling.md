# WC-2026-11-30-inverse-emit-ceiling — component_inverse emits at most 500 backlinks per read

- **Date:** 2026-11-30 (RC deep audit, RCX-045; W5).
- **Decision:** DEC-12 (gated: `test/unit/component_inverse_emit_ceiling_native.test.ts` — C a
  target with CEILING + 7 backlinks emits CEILING entries + `entries_total`, U control: a quiet
  target unchanged; mutants: ceiling ignored, total dropped).
- **Shape before (TS):** the component_inverse emit hook (dd1596, the section-info Relations field
  on every real section) read EVERY referencing locator of the row's record — no LIMIT — then
  copied each twice. A record every record points at (a project, a term, a mint) put the whole
  install's locators into one edit response.
- **Shape after (TS):** the hook reads the first `INVERSE_EMIT_CEILING` (500) + 1 backlinks
  (section_id order), emits at most 500 (scoped per requester as before), and when the scan was
  clamped adds `entries_total` = every referencing locator (`countInverseReferenceLocators`, never
  principal-scoped). The client edit view shows "Total: N" under the list; the paginated Relations
  panel (get_relation_list) walks the rest. The unbounded `resolveInverseEntries` stays for the
  export and relation-list readers.
- **Response shape:** additive — `entries_total` (int) on the dd1596 data item ONLY when clamped;
  an unclamped item is byte-identical.
- **Gate reconciliation:** no parity fixture holds a record with more than 500 backlinks; no
  fixture change.
