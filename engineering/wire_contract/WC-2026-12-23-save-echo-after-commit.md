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
