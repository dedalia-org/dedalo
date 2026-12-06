# WC-2026-12-06-translatable-media-lanes — a translatable media key has one history lane per language

- **Date:** 2026-12-06 (RC deep audit, review fold 679979e65a S3 #10; owner ruling 2026-12-06; lane W11).
  Closes the Open line "translatable media lose other languages' items" of
  WC-2026-12-06-import-files-bulk-run (addendum "review fold 971966b7b9..679979e65a").
- **Why:** the media models (`component_image/av/pdf/svg/3d`) were ONE unsliced Time Machine lane
  (`isLangSlicedModel`: a model with a `resolveData` is never sliced). A translatable media key
  stores one item per language (`lang` + its own `id`, files `<tipo>_<section>_<id>_<lang>.<ext>`),
  yet every history row was filed `lg-nolan` holding the WHOLE key, and a restore, a component
  save and a bulk revert wrote the whole key back: on test3205, upload eng-1, spa-1, eng-2, restore
  eng-1 → the key became [eng-1] and spa-1 was DROPPED (data loss; its file stayed on disk).
- **Shape before:** TM rows of a translatable media key: `lang = 'lg-nolan'`, `data` = every
  language's item. Restore / save / bulk revert: whole-key replace. The TM list filtered a media
  key by no language.
- **Shape after:**
  1. **The key law** (`src/core/components/registry.ts`): `isLangSlicedKey(model, translatable)` —
     a model sliced by its class (`isLangSlicedModel`), or a model declaring the facet
     `langSlicedWhenTranslatable` (the five media descriptors) on a TRANSLATABLE node.
     `keyLaneLaw(model, translatable)` = `lawOfKey` (`relations/main_lanes.ts`), which adds
     `nolanWholeKey` for a key sliced by its items but not by its class. Every history door reads
     it: the save door (`save_component.ts` lane stamp, replace, monovalue insert, update;
     `bulk_capture.ts` `beginSaveHistory`), the media write-back (`files_info_persist.ts`
     `beginMediaHistory`), the request-lang law (`save_request_lang.ts`), the TM list / value
     cell (`read_tm.ts` `isUnslicedMain`, `graftFrameRowValue`, `isLaneValueKey`), the frame
     as-of (`frame_as_of.ts`), the bulk revert plan and record rules, the propagate tool. The
     facet does NOT give the class `classSupportsTranslation` (the read filter and the literal
     laws stay off media).
  2. **New rows:** a translatable media write files its row in the item's language and holds that
     language's items only (`lg-eng` → the English item). A restore / save / bulk revert in L
     replaces L's items and keeps every other language (`mergeRestoredLangSlice`). A
     NON-translatable media key keeps ONE `lg-nolan` lane, listed in every language.
  3. **A lang-less upload of a translatable key** (`persistUploadedMedia` `uploadLang`) takes the
     request's data language for the item's tag AND its history lane — they always agree.
  4. **Historical rows — no migration.** A row recorded before the lanes (`lg-nolan`, the whole
     key; `[]` = every file deleted) stays as written and is read as the WHOLE key
     (`lane_state.ts` `isWholeKeyNolanRow`): restored / previewed in L it is L's items (none: L
     was empty), listed in every language; its value cell in L is L's items
     (`readLaneValueAt`: the newer of L's row and the whole-key row); the key AS OF it
     (`componentValueAsOf`, a frame target's child) is the whole key it recorded — every language
     it lacks, live or judged, was empty — unless a NEWER lane row speaks for that language. A
     bulk run recorded before the lanes (an `lg-nolan` pair) is replayed whole, as written
     (`bulk_revert_plan.ts` `rowIsSliced`).
- **Wire:** the TM list of a translatable media key now filters by the locator's `lang`
  (`lang IN (L, 'lg-nolan')`), like any sliced key; the client already sends the component's lang.
  TM row `lang` values of new media rows are language codes. No response key added or removed.
- **Gates:** `media_translatable_lanes_native` (upload door, panel list + preview, save door,
  historical rows in both orders incl. list cell / value as of / emptied row, non-translatable
  one lane, lang-less upload, bulk revert post- and pre-lane); `media_upload_tm_row_native` leg 5
  flipped from the known gap to the contract. Mutants red: the facet ignored in
  `isLangSlicedKey`; the save door's lane law reverted to the class law; the facet removed on
  `component_pdf`; the bulk plan's pre-lane guard removed; the legacy reader off; the as-of fold
  off; its live-language candidates dropped; the `readLaneValueAt` legacy branch off; the
  lang-less upload left untagged.
