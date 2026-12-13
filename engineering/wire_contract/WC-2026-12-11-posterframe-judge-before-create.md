# WC-2026-12-11-posterframe-judge-before-create — tool_posterframe judges its image and source before it creates, and bounds its inverse read

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-074, RCY-230, RCY-342).
- **Shape before:** `create_identifying_image` wrote the frame under the payload's
  `item_value.component_image`, whatever component it named on the portal's target
  section; created and linked the new record BEFORE resolving the AV source, so an AV with
  no file (`media.file_not_found`) or no video stream (`tool.action_failed`) left an empty
  record in the portal on every press. `get_ar_identifying_image` read every inverse
  reference of the record unbounded and scoped them in JS afterwards.
- **Shape after:** `create_identifying_image` refuses `request.invalid_tipo` when
  `component_image` is not the portal's declared `properties.identifying_image`, or the
  declared one is not a `component_image` of the target section; resolves the AV source
  first (same codes, now with nothing created); a failure after the create deletes the new
  record through the delete door (its portal locator goes with it). `get_ar_identifying_image`
  reads the inverse references scoped in SQL (`rowScopeFor`) and at most 1001; past 1000 it
  refuses `request.read_too_large` (`details.cap` = 1000). Success payloads unchanged.
- **Reason:** a payload tipo wrote `media.<any tipo>` past the media containment law
  (RCX-003); an unbounded backlink read let one level-1 request materialize an
  install-sized set; a failed press left orphan records with Time Machine rows.
- **Gate reconciliation:** no parity fixture replays these actions; no re-harvest. Gates:
  `posterframe_identifying_image_native` (judge-before-create ×4, compensating delete,
  scoped + bounded read), `inverse_read_bound_census` (class census).
