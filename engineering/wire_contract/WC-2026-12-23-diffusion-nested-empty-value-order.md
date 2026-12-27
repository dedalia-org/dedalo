# WC-2026-12-23-diffusion-nested-empty-value-order — the `empty_value` placeholder of a nested hop whose chain ends in a value component carries the identity its values carry, so it keeps its slot

- **Date:** 2026-12-23. Refines WC-2026-11-22-diffusion-ddo-empty-value.
- **Decision:** owner request (catalog columns of numisdata708). Code:
  `src/diffusion/resolve/resolver.ts` (`resolveHop`, `emptyValuePlaceholder`).
- **Shape before (PHP):** v6 `diffusion_sql::resolve_value` stored `empty_value` in the slot of the
  source locator, at any depth: a type's coins `24.5`, no value, `8` published `[24.5,null,8]`.
  TS before this entry: the placeholder always named the locator's own record, while a value
  component's atoms are stamped with the FIRST hop's record. On a nested hop the two differed, so a
  parser grouping by record (`text_format` + `group_by_section_id`) moved the placeholders after
  the values: `[24.5,8,null]`.
- **Shape after (TS):** on a hop that is not the first, when the ddos under it that apply to the
  locator's section end in a value component (directly or through further hops), the placeholder
  carries no record identity of its own and receives the first hop's, as those values do:
  `[24.5,null,8]`. The placeholder's locator itself is unchanged.
  `parser_helper::merge` drops the placeholder's (null) value; on such a hop it now shares the
  values' record slot, so `merge:'string'` publishes `24.5 | 8` where it published a trailing
  empty slot (`24.5 | 8 | `). Merge keeps no position for an empty value on a nested hop.
- **Unchanged:** a first hop; a nested hop whose chain ends in a relation. Those atoms name the
  record they point to, so grouping them by record does not follow the list order: project them
  with `split: true` (`get_section_id`, `get_v6_section_id`), which gives every item its own slot.
- **Reason:** per-item alignment is the contract of a multi-locator column.
- **Gate reconciliation:** no parity gate covers the key; no fixture edit. Gate:
  `test/unit/diffusion_ddo_hop_native.test.ts` (`nested_numbers`, `nested_deep_numbers`,
  `nested_scoped_numbers`).

## Addendum 2026-12-26 — under `level: "record"` the placeholder names its own record

The values of such a hop name their own target (WC-2026-12-24-diffusion-hop-levels), so its
placeholder does too: `24.5`, empty, `8`, empty publish four records, `24.5<br>0<br>8<br>0`. Two
placeholders shared one slot. "Merge keeps no position" above holds for a hop without that level.
Gate: `test/unit/diffusion_ddo_hop_native.test.ts` (`record_slots`, `record_slots_below`).
