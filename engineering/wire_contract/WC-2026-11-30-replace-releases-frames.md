# WC-2026-11-30-replace-releases-frames — set_data and clear cascade frames as remove does

- **Date:** 2026-11-30 (RC deep audit, RCX-308).
- **Decision:** DEC-12 (gated: `test/unit/dataframe_delete_policy_native.test.ts` — the
  `main_set_data` / `direct_set_data` doors of the per-policy loop, `clear` on the main, the
  unchanged-replay control).
- **Shape before (TS):** only `remove` (and the lang-sliced literal collapse) queued the frame
  cascade. A `set_data` that dropped items (CSV / propagate replace, check_box select-none) or a
  `clear` left the dropped items' frames in their slots and never applied the slot's
  `delete_policy` to their targets: orphan frames that re-pair to a later item minted with the
  same id. `clear` documented this as an inherited gap.
- **Shape after (TS):** `save_component.ts` `releasedByReplace`. A MAIN releases every item id
  it held before and holds in no item (any language) after — the frames paired to it are
  stripped and each slot applies its policy, exactly as a `remove` of that id. A
  `component_dataframe` SLOT `set_data` / `clear` hands its policy the entries whose target no
  remaining entry addresses (loose `section_id`). An unchanged replay (ids adopted from the stored
  items) releases nothing. Deferred past the batch like `remove`: a refused batch cascades
  nothing.
- **Response shape:** unchanged. The stored slot no longer keeps frames of dropped items; under
  `delete_target` their target records are emptied (row kept).
- **Gate reconciliation:** no frozen fixture replays a shrinking set_data on a framed main; no
  fixture change.
