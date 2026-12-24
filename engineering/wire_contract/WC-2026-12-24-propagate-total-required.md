# WC-2026-12-24-propagate-total-required — a propagation without the caller's record count is refused

- **Date:** 2026-12-24 (RC deep re-audit RDA-1045).
- **Decision:** the documented contract (`total` is required) is the one enforced.
- **Shape before (TS):** `tool_propagate_component_data` `propagate_component_data` with no `total` (or a
  negative, non-numeric one) ran with the count-drift check skipped, in silence: a selection wider than
  the caller believed was written whole.
- **Shape after (TS):** `total` must be a whole number, 0 or more; anything else answers
  `request.invalid_options` (400) before anything is searched or written.
- **Client:** unchanged, it always sends the number of records the section shows.
- **Reason:** a safety check that a missing option turns off is no check.
- **Gate reconciliation:** `test/unit/tool_propagate_component_data_drive.test.ts`. No parity fixture → no
  fixture change.
