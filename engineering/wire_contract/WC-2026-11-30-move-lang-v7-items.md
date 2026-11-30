# WC-2026-11-30-move-lang-v7-items — move_lang relabels v7 items; the TM history moves only with the data

- **Date:** 2026-11-30 (RC deep audit RCX-149, workstream W9).
- **Shape before:** `move_lang.move_lang` addressed `<column> -> tipo -> lang` (a v6
  lang-keyed object the engine never writes): no v7 row matched, no data moved — while
  `UPDATE matrix_time_machine SET lang = to WHERE tipo = $tipo AND lang = from` relabelled
  EVERY TM row of the component and reported it as applied (dry run too).
- **Shape after:** the items of `<column> -> tipo` (`[{id, lang, value}]`) whose `lang` is
  `from` get `lang = to`, positions kept. A row where such an item shares its `id` with an
  item already in `to` is refused (`refuse_collision`, D5 unchanged). The TM history is
  relabelled in the same unit ONLY at the (section_tipo, section_id) addresses whose data
  moved: the row `lang` column (when it is `from`) AND the items inside `data`. A refused
  row's history is untouched. Report deltas keep their shape (`update` on `<column>.<tipo>`
  and on `matrix_time_machine`); the TM count is now the relabelled rows of moved addresses.
- **Compatibility:** a v6 lang-keyed object is no longer moved (the engine holds none;
  v6 data is converted by the v6→v7 upgrade).
- **Gates:** `test/unit/transform_lang_native.test.ts` (v7 items; TM moves with the data,
  not at a data-less address nor a collided one; an engine-written record via the save path).
- **Fixtures:** none.
