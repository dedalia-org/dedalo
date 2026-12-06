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

## Addendum 2026-12-06 — review fold 1d60f9897b (S2 #1-#3, S3 #4-#12)

- **The save door never edits another language's item (S2 #2).** A translatable media item is
  its own file set (own id, language in its file names), not a translation sharing an id. So for
  an item-lane key (`section/record/item_lanes.ts` `isItemLaneKey` = `isLangSlicedKey` ∧
  ¬`isLangSlicedModel`): an `update`/`insert` naming the id of a stored item of ANOTHER language —
  or of an untagged one — is refused, `request.invalid` (public message: "item N belongs to
  lg-xxx: save it in that language"), nothing written. Before, the lane stamp relabelled it L and
  the sliced update PUSHED it: a duplicate id and two L items on a mono-value model. The
  mono-value law (WC-2026-08-08) now holds PER LANE on the sliced path (`slicedAppend`): an
  id-less update replaces the lane's one item, inheriting its id.
- **Media emit order (wire, client half).** The media emit (`media/component_emit.ts`
  `viewLanguageFirst`) lists the items of the ddo's language FIRST, every other item after in
  stored order — nothing withheld, no key added. The client (component_image, vector_editor)
  shows and edits `entries[0]`, so it now edits the item of the language being viewed; the client
  code is unchanged. A non-translatable key (lg-nolan view) keeps its stored order.
- **Untagged items (S3 #12, decision):** a lang-less stored item belongs to no lane — a
  one-language save keeps it (set aside before the change loop, put back first after it), an
  update naming it is refused. Never dropped, never silently adopted (its files carry no language).
- **Doorless saves (S3 #9):** a save of an item-lane key arriving with lang '' / lg-nolan is filed
  in the request's data language (`itemLaneSaveLang`), never in lg-nolan — the lane a pre-lane
  whole-key row lives in, which `isWholeKeyNolanRow` reads as the whole key. `saveRequestLang`
  (dd_core_api / temporal store) resolves a lang-less request the same way (S3 #10).
- **`tm_main.lang_sliced` (S3 #5):** the dd15 context's `tm_main.lang_sliced` is now `true` for a
  translatable media key (was `false`): the TM tool shows its language selector and the restore
  confirm names the language. `false` for a non-translatable one.
- **Propagate (S2 #3):** an English `replace` on a translatable media key leaves the Spanish
  item, its run row is lg-eng, the run's bulk revert restores English only; `add` stays refused on
  a mono-value media model (the tool's own law).
- **The law is censused (S2 #1):** `history_lane_law_census_tripwire` (own TRIPWIRES row):
  `laneLaw` only in main_lanes.ts and the recorded-law site (`bulk_revert_undo.ts`
  `recordedKeyLaneLaw`, renamed from a `keyLaneLaw` homonym), `isLangSlicedModel` in a history door
  only at reasoned literal-law sites, every live-law reader floored.
- **Gates:** `media_translatable_save_native` (new: edit order + refusal + own-item edit + per-lane
  mono-value; untagged kept + refused; doorless; saveRequestLang; propagate); the lanes gate adds
  `tm_main`, a pre-lane pair that differs in BOTH languages (S3 #7) and zero-residue teardown
  (S3 #8/#11). OUTBOUND_SPEC §3 narrowed to the seam-owning tools with tool_import_rdf's exported
  `deps` stated as an honest limit (S3 #4); the seam gate's header points at its own row (S3 #6).
