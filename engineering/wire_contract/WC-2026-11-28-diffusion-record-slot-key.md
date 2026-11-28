# WC-2026-11-28-diffusion-record-slot-key — diffusion parsers group linked-record values by (section_tipo, section_id), never by section_id alone

- **Date:** 2026-11-28.
- **Decision:** none (bug fix; owner report on numisdata1063 → numisdata159, a
  `component_autocomplete_hi` targeting rsc197 people + rsc106 entities). Code:
  `src/diffusion/parsers/record_slot.ts` (`recordSlotKey`), its two callers
  `src/diffusion/parsers/parser_helper.ts` (`merge`, column-aware Phase 1) and
  `src/diffusion/parsers/parser_text.ts` (`textFormat`, `group_by_section_id`).
- **Shape before (PHP):** frozen v7 `diffusion/api/v1/lib/parsers/parser_helper.ts:210`
  (and its `text_format` twin) keyed the per-record slot by `String(item.section_id)`.
  Two DIFFERENT linked records of two target sections with the same id (rsc197#3,
  rsc106#3) shared one slot: merge `string` published `"Pérez Juan Museo"` (columns joined
  by `fields_separator`), `nested`/`flat`/`pipe` one sub-array; text_format zipped the
  entity into the person's pattern row. The TS port reproduced it byte for byte.
- **Shape after (TS):** the slot key is `(section_tipo, section_id)`; each linked record is
  its own slot, joined by `records_separator` — `"Pérez Juan | Museo"`. Items without a
  `section_id` keep sharing the `__no_section__` bucket. Output for linked records whose ids
  never collide across sections is unchanged byte for byte.
- **Reason:** a record's identity is the pair; publishing two records as one corrupts the
  published value of every multi-target portal field the moment ids coincide (ids are
  per-section counters, so they coincide routinely).
- **Gate reconciliation:** no parity gate covers a cross-section id collision (no harvested
  element carries one); no fixture edit, no re-harvest. New gate:
  `test/unit/diffusion_record_slot_native.test.ts` (zzdrk: person #3 + entity #3 → two
  records for merge and text_format; control person #3 + entity #7 unchanged), plus unit
  cases in `test/unit/diffusion_parsers.test.ts`.
