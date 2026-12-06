# WC-2026-11-28-save-section-membership — every save writes only a component its record's section stores

- **Date:** 2026-11-28 (RCD-50 sibling, rc delta audit 2026-11-27 completeness pass).
- **Decision:** none new — the ruling of WC-2026-11-28-import-section-membership ("a foreign key
  is data of nothing; the principal's level cannot decide membership") applied to the general
  write doors, which it named the import doors only.
- **Shape before (TS):** `saveComponentData` never asked whether `componentTipo` belongs to
  `sectionTipo`. The write door is level only and a global admin holds level 3 on every tipo, so a
  crafted `dd_core_api.save` (or an MCP / tool write) of another section's component on a record
  answered ok and stored an invisible key; `tool_propagate_component_data` wrote it into EVERY
  matched record, and a row the SQO reached in another section (TOOLS-01) got the same.
- **Shape after (TS):** `saveComponentData` asks `assertSectionStoresTipo`
  (`src/core/section/record/stored_members.ts`) after the alias hop, before the transaction:
  `request.invalid_data`, publicMessage `'<tipo>' is not a component of section '<s>' — nothing
  was written`, coordinates `{section_tipo, section_id, tipo}` — the dispatcher's 400. STORED
  tipos = the REAL section's definitions walk (box-elements subtrees included, nested sections
  not entered, `component_*` nodes only) ∪ the COMPOSED form (the section's / its real section's
  own `properties.source.request_config[].show.ddo_map` entries on its own record — `test2` shows
  `test52`) ∪ the section-info components (when it stores any; the level decides who writes them)
  ∪ a member main's dataframe slot (`resolveDataframeSlotTipos` — `dd560` for a component_iri)
  ∪ a dataframe slot its main (the slot's parent) ANCHORS on this section (ddo `section_tipo`,
  `numisdata261` → `numisdata4`; tm_record/frame_as_of.ts sibling bags).
  An alias door passes when the ALIAS or its data tipo is stored. NO exclude_elements
  subtraction (the import doors keep theirs): a virtual's records share the real section's keys
  and its list inherits the real section_list verbatim. An unknown tipo (no node) is now this
  refusal. `tool_propagate_component_data` asks the same of the DECLARED pair up front, before
  the search and the dd800 mint (the run throws, no run record); a matched row of a section that
  does not store it is a per-row `errors` line carrying the same sentence, never written.
- **Reason:** a key no form, list, export or diffusion reads is unrevertable by hand and
  invisible to the curator; level is not membership.
- **Census (app dev DB, read-only):** every stored key of every matrix table checked against the
  rule — the misses are legacy keys of a retired ontology (component_filter of another section,
  `numisdata261` frames on numisdata3), uninstalled TLDs (`qdp0`, `mdcat*`) and suite scratch; no
  current engine write path writes one.
- **Gate reconciliation:** `test/unit/save_section_membership_native.test.ts` (A–G, red before
  A/B/C/D). Fixtures that wrote orphan components onto `test3` records now box-park them under
  `test34` (`relation_insert_target_native` zzwt, `portal_order_native` zzpdo portals + aliases,
  `save_append_import_native` zzapx1); `tm_emit_row_context_native` writes `test65`'s own
  `test167` instead of `test3`'s `test52`; `ontology_tld_native` layer 2 gives `zztl0` the
  `ontology1` relation every installed `<tld>0` carries; `tool_propagate_component_data_drive`'s
  mono-value probe uses `test6265` (a text area test2 composes) instead of an arbitrary install
  text area; `ws_a_write_path` writes `test52` (composed by test2) instead of `testmint1002`;
  `media_timecode` (tool_tc) writes test3's translatable `test17` instead of `dd1005` on test2;
  `media_ingest_properties_native`'s av section composes the shared filename target in its own
  request_config (on the install both media components live in ONE real section, rsc2). No parity fixture reads these doors; no fixture change, no re-harvest.
- **Addendum (translation twin, same day):** automatic translation (`tool_lang` /
  `tool_lang_multi` `automatic_translation` → `translateAndWrite`) writes through
  `persistRecordKeys`, not `saveComponentData`, so it now asks `assertSectionStoresTipo` itself,
  before any read or provider call: a foreign tipo on a record holding a legacy key under it was
  given a new target-language slice. Refusal `request.invalid_data`, nothing written, no TM row.
  Gate `test/unit/translation_section_membership_native.test.ts` (zztlm; M1 red before).
  `translation_pipeline_native` translates `test52` (composed by test2) instead of `testmint1002`.
  Time Machine restore / bulk revert: see the TM addendum below.
- **Addendum (Time Machine twin, same day):** the KEY restores (`apply_value` component branch,
  bulk revert `writeRevertedKey` / `writeComposedUnit`) write a history row's tipo through
  `persistRestoredKeys`, so they now ask `assertRestoredKeysStored`
  (`tools/tool_time_machine/server/restore_common.ts`) per written key, in the restore's
  transaction beside the parent-link judgement: a VALUE under a key the record's section does not
  store (nor reaches through a member `component_alias` — the key is the alias's data tipo) →
  `request.invalid_data`, same sentence and coordinates as the save door, rolled back, no TM row;
  a bulk unit → `skipped[{reason:'failed', code:'request.invalid_data'}]`. A key REMOVAL (null — an
  absent image: reverting a legacy run that added the foreign key) is served. NOT asked, by
  decision: whole-record images (section restore `persistRecordColumns`, undelete
  `persistRecordBirth`, the wiped record's `writeWipedKey`) — the record's own image goes back as
  it was; a per-key refusal there makes a record with one legacy key unrecoverable. Gate
  `test/unit/tm_restore_section_membership_native.test.ts` (zztmm; T1/T3/T5/T6 red before;
  T7 alias door). Fixture reconciliation: `tm_bulk_revert` writes `test52` (composed by test2)
  instead of `testmint1002`; `tm_malformed_relation_restore_native` restores test65's own
  `test55` instead of test3's `test91`. No parity fixture; no fixture change.
- **Addendum r2 (TM twin, same day):** a SHRINK is a removal too — a key write whose every item
  deep-equals a distinct item of the locked live key (multiset: a duplicate is new data; e.g. one
  language lane of a foreign translatable key reverted while its older lanes stay) is served; was
  refused `request.invalid_data` although it adds nothing. And a MALFORMED member alias
  (`resolveDataTipo` → `ontology.invalid_node`) is no door: was its error replacing an unrelated
  foreign key's `request.invalid_data` (bulk `skipped` code wrong). Gate legs T8 (shrink served via
  bulk revert + composed unit; changed / duplicated kept item refused) and T9 (malformed alias),
  red before. No fixture change.

## Addendum 2026-12-06 — owner ruling: a virtual section's EXCLUDED elements stay saveable

- **Ruling (owner, 2026-12-06):** this entry's rule is CORRECT and final. The section-membership law
  does NOT subtract `exclude_elements`: a component a virtual section excludes from its edit form is
  still a key of the real section that the virtual's records share, so saving it on a record of the
  virtual is ALLOWED and stored, exactly as now. No behaviour change. The RC-audit finding that
  questioned it is closed as ruled.
- **Gates:** `save_section_membership_native` F (the predicate: `isSectionStoredTipo(virtual,
  excluded)` true) and, new, **F save** — the OUTCOME: `saveComponentData` of test52 (under the
  excluded grouper test45) on a record of the scratch virtual `zzsvm10` is `ok` and the value is
  stored. Mutant (the save door subtracting the excluded element) red on F save, while the
  predicate leg F stays green — so a later tightening at either layer is red. The write door's twin
  stays pinned in `write_door_membership_native` ("an EXCLUDED element of the virtual … served").
- **Response shape:** unchanged.
