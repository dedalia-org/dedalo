# WC-2026-12-13-get-data-record-address — a get_data reads only the record the gate admitted

- **Date:** 2026-12-13 (RC delta re-audit lane C1: RCY-008, RCY-028, RCY-029, RCY-146; the
  RCX-019 class). Extends WC-059 ("a temporal instance resolves, never persists") and
  WC-2026-12-06-tm-preview-grant ("a temporal source carries no record id").
- **Decision:** none new — WC-059's promise made true for every consumer.
- **Why:** the record gate exempts a source that addresses no record (a temporal sentinel; the
  `resolve_data` route, which has no record gate at all), but consumers downstream still read the
  client's `section_id` as an address: the temporal literal emission row (component_info widgets
  and component_inverse computed over record N — RCY-008), the node's owning record
  (fixed_filter `component_data` walked N's relations into `context.request_config[].sqo` —
  RCY-029), the main context's per-record options (text_area `related_component_lang` read
  from N — RCY-028/029), and a section column's options paired the column's section with the
  FIRST ROW's id (another section's record of the same number — RCY-146). A zero-padded id
  (`'007'`, refused by the gate's classifier) was read as record 7 by the context.
- **Shape before:** a temporal / `resolve_data` get_data naming N answered values computed from
  N, N's original language and N's linked ids; a section read stamped a nested or second-section
  column's `options.related_component_lang` from (column section, first row id).
- **Shape after (TS):**
  - ONE rule (`concepts/rqo.ts sourceAddressesRecord`): a temporal or `resolve_data` source
    addresses no record — the record gate (`read_facade.ts`) exempts exactly what it says.
  - The component get_data emits a temporal source at row id 0 (no record has it) and echoes the
    sentinel back on the item's `section_id` / `row_section_id` / `parent_section_id`
    (`read.ts emissionRowId` / `echoTemporalSentinel`) — the client still finds its item; a
    temporal relation_children computes no children; the node's owning record is the admitted
    one or none.
  - The context's record (`read.ts getDataContextRecord`): the gate's own classifier, only for a
    source that addresses a record; null otherwise (no owner record, no per-record options).
  - A section column's options come from the record the column's first item was EMITTED at
    (`stampColumnContextOptions` → `firstEmittedRecord`); a column that emitted nothing gets none.
  - INVARIANT (dev/test only, `scopeGuardArmed`): the context record must be one the record-scope
    predicate admitted in this request (`assertEmissionScoped`, the actor's own account excepted).
- **Compatibility:** the vendored client sends temporal instances with the sentinel `section_id: 1`
  (service_tmp_section, text_area reference/draw pickers, graph context fallback) and needs only
  the static context and the staged value — unchanged. Only values computed from the sentinel's
  (or a crafted N's) record disappear.
- **Gate reconciliation:** no parity fixture carries a temporal read of a record-computing model;
  no re-harvest. Gate: `test/unit/read_record_address_native.test.ts` (matrix + invariant probe,
  mutants in its header).
