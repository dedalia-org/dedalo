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

## Addendum 2026-12-06 — review fold 922784e38f (S2 #1-#4, S3 #5-#11)

THE LAW: on an item-lane key an item's id is unique across ALL languages; no door relabels or
shares one.
- **set_data (S2 #1):** `assertItemLaneTargets` now reads EVERY item id of a set_data value (not
  only update/insert): a set_data in lg-eng carrying the Spanish item's id is refused
  `request.invalid`, key unchanged (before: stored {5,spa} and {5,eng}). An `insert` naming it is
  refused the same way (S3 #10, now gated).
- **Leg B on an item lane keys the id ALONE** (`item_id_law.ts` `introducedDuplicateIds(…,
  idAlone)`, passed `isItemLaneKey` at all three save-door sites): two languages under one id are
  a duplicate there; a lang-sliced CLASS keeps the (lang, id) pair (translations share ids).
- **Keyed id-less update (S2 #2/#3):** the sibling-id resolution (`getIdFromKey`, PHP :4169, the
  translation rule) applies to lang-sliced CLASSES only (`applyUpdate` `itemLane`); on an item lane
  an id-less update with a `key` goes to the per-lane mono-value replace: over a Spanish-only key
  English gets its OWN id; with an English item stored, exactly one English item, its id kept.
- **Untagged items (S2 #4, regression fixed):** set aside only around the one-language VALUE
  actions (update/insert/set_data; `item_lanes.ts` `untaggedScope`, per change). `clear` empties
  the key, the untagged item included; `remove id:N` addresses the whole array, so an untagged
  item is removable.
- **Per-lane mono-value is the item lanes' alone (S3 #9):** a lang-sliced class (translatable
  `component_text_area`, …) keeps the PHP append of an id-less update (`slicedAppend` gets
  `monovalue && itemLane`); no change to the literal classes.
- **No own item in the viewed language (S3 #5):** the emit withholds nothing — entries[0] is the
  first other-language item (stored order). The client shows it; its save from the viewed language
  (an update naming that item's id) is refused `request.invalid` ("item N belongs to lg-xxx: save
  it in that language"), nothing written; an upload in the viewed language creates that language's
  own item, which then leads.
- **Census (S3 #6/#8):** L1 also counts `lawOfKey` (declared: registry `keyLaneLaw` only); L2 walks
  the WHOLE corpus for `isLangSlicedModel` (every site declared with its class-law reason; floor
  ≥ 11 counted), no hand list of doors; planted controls in a file no list names.
- **tool_import_rdf deps (S3 #7/#11):** worded as an OPEN limit in OUTBOUND_SPEC §3 / TRIPWIRES /
  the seam gate — no gate proves a production caller leaves the exported `deps` empty.
- **Gates:** `media_translatable_save_native` +3 legs (foreign id via set_data/insert + keyed
  id-less update; leg B id-alone + class append; clear/remove of an untagged item) and the
  no-own-item assertions. Mutants red x6 (set_data ids, leg B pair key, sibling id on item lane,
  set-aside around every action, mono-value for classes, insert check). Leg B's id-alone flag at
  the door is reached on the plain save path (it refuses the sibling-id mutant itself,
  `request.invalid_data`); on the append-import path it is defence in depth, ungated.

## Addendum 2026-12-06 — review fold cab8db2710 (S2 #1-#3, S3 #4-#6)

- **`remove` is lane-guarded (S2 #2):** a remove matches the whole array, so on an item-lane key a
  remove of an id that ANOTHER language's item carries is refused `request.invalid`, nothing
  written — the entries[0] case (an English view removing the Spanish item) used to delete it and
  file the row in lg-eng, leaving Spanish's timeline without it. An untagged item stays removable.
- **Ids already shared across languages (S2 #3):** a value action (update/insert/set_data) in
  lane L may address an id when ANY lane-L item carries it (`item_lanes.ts` `foreignOwner` over
  every stored item with the id, not the first); it is refused only when none does. A remove of a
  shared id is refused (it would delete the other language's item too). Such ids are TOLERATED as
  stored: leg B does not block a save that keeps them (the stored count is the baseline), and no
  door re-mints them.
  **Open:** re-minting ids shared across languages (pre-fix TS saves, PHP `get_id_from_key` data)
  needs its own design — which language keeps the id, how paired frames and TM rows follow — and
  is NOT done silently by any save.
- **module_state (S2 #1):** `LANE_VALUE_ACTIONS` typed `ReadonlySet<string>`.
- **Leg B at the door (S3 #6):** an update naming its lane's own id whose VALUE carries another
  language's id is refused `request.invalid_data` by leg B's id-alone key (the lane guard passes;
  a (lang, id) key would allow it) — gated, mutant (both plain-save sites passed `false`) red.
- **Census (S3 #4/#5):** the TRIPWIRES row describes the whole-corpus census; its honest limit
  names references (a function passed as a value, rebound or re-exported and called by another
  name) as unseen.
- **Gates:** `media_translatable_save_native` +2 legs (remove of the Spanish item from English;
  a legacy shared-id key: English update + set_data ok, French refused, remove refused; leg B at
  the door). Mutants red x4 (remove unguarded, first-item ownership, remove judged as a value
  action, leg B door sites).

## Addendum 2026-12-06 — review fold 64d3891fbc (S3 #1-#3)

- A legacy `lg-nolan`-tagged item of an item-lane key belongs to no language lane: like an
  untagged one it is removable from any lane (`foreignOwner`'s remove branch skips `NOLAN`).
- The remove guard has its positive control: an lg-eng remove of the English item's own id
  succeeds, the Spanish item kept. Mutants red: the `lang !== lane` clause dropped (own remove
  refused), the `NOLAN` clause dropped (legacy item unremovable).

## Addendum 2026-12-16 — a pre-lane row without the asking language's item (RCZ-077, RCY-134)

- The contract above ("restored / previewed in L it is L's items — none: L was empty") was not
  applied to the normal pre-lane shape: a whole-key lg-nolan row holding only ANOTHER language's
  item ([spa:A] read in lg-eng) was judged frames-only by `rowRestoresValue` (isFramesOnlyImage:
  no item of the row's lane, some item of another). The restore answered ok + `tool.restore_unchanged`
  with the live English item kept, and the preview served the live value, while the list cell
  already showed English empty.
- Now `rowRestoresValue` answers true for every whole-key lg-nolan row (`isWholeKeyNolanRow`): such
  a key carries no frame slot, so the row always speaks for the asking language — its items of L,
  possibly none. Restored in lg-eng it empties English and leaves every other language live;
  previewed in lg-eng English is empty. The lg-nolan lane of a translatable main still never speaks.
- Gate: `test/unit/media_translatable_lanes_native.test.ts` → "a pre-lane row without the asking
  language's item is that language EMPTY, never frames-only (RCZ-077)" — red before the fix (the
  preview served the live English file; the restore kept it).
