# WC-2026-12-23-save-echo-after-commit — a save that was written never answers as a failure

- **Date:** 2026-12-23 (RC deep re-audit RDA-659).
- **Decision:** what the answer of a `save` needs from the request is checked before the write; what fails
  after the commit is a notice, not an error.
- **Shape before:** a relation save whose `source.properties` the client-config door refuses was written, then
  answered `400 request.config_override_refused`. The client showed a failure; a repeat inserted the link again.
- **Shape after (TS):**
  - `request.config_override_refused` (same code, same status) is answered BEFORE the write: nothing is saved.
  - any other failure while the saved field is read back: HTTP 200, `ok: true`, `data` without the field's
    context, and one notice `record.saved_answer_incomplete` (new code). The failure is logged by the server.
- **Client:** `component_portal.js` does not apply an answer that carries no context: it reads the field again.
- **Gate reconciliation:** TS-only; no fixture change. Gates:
  `test/unit/add_new_element_create_gate_native.test.ts` (RDA-659). The client branch has no gate.

## Addendum 2026-12-24 (RDA-1676) — the temporal save follows the same rule

- **Shape before:** a save with `source.is_temporal` created the "+" record and stored the staged value, then answered
  the refusal of `source.properties` (400), or any failure of the read, as an error with no `created_section_id`.
- **Shape after:** `request.config_override_refused` is answered before anything is staged. A failure after a record was
  created or a scratch row written answers 200, `ok: true`, the picked locators unresolved, no context,
  `created_section_id` when there is one, and the notice `record.saved_answer_incomplete`. When nothing was stored (no
  `temporal_scope`, no "+") the failure is still the answer.
- **Gates:** `test/unit/add_new_element_create_gate_native.test.ts` (both doors), `test/unit/temporal_door_native.test.ts`.
