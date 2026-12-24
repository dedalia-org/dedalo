# WC-2026-11-28-import-section-membership — an import writes only members of its target section

- **Date:** 2026-11-28 (RCD-50, rc delta audit 2026-11-27).
- **Decision:** none new — PHP `verify_csv_map` (every mapped target a component of the section)
  made a door rule instead of a preflight-only report, and extended to the mapped-record executor.
- **Shape before (TS):** `tool_import_dedalo_csv` `validate_import` reported a column mapped to a
  tipo outside the target section, but `import_files` never checked it; the write door passed it
  for a global administrator (level 3 on every tipo), so the column landed as a key in the
  section's records that no form, list or diffusion reads. `importMappedRecords` (MARC21, Zotero)
  had no check at all: a server map entry, `dd_action` companion or link slot onto another
  section's component did the same.
- **Shape after (TS):** one membership rule, `importSectionStoredTipos`
  (`src/core/tools/import_section_members.ts`): the REAL section's definitions walk
  (`getSectionDefinitionTipos` — box-elements subtrees included: a box-parked code field is a
  stored key), COMPONENTS ONLY (runtime model `component_*`; a grouper, list, button, box container
  or nested `section` tipo is not a member — review addendum below), minus a virtual's excluded
  subtrees (each pruned by the definitions walk rooted at it, so box-parked descendants go too), plus a
  `component_dataframe` slot a member main declares (`resolveDataframeSlotTipos` — `dd560` for a
  `component_iri`), plus the section-info components for a GLOBAL ADMIN only (when the section has
  stored keys). Doors:
  - CSV `import_files`: the FILE is refused before its dd800 mint, nothing written, the report's
    `errors` = `Column '<header>' maps to '<tipo>', which is not a component of section '<s>' — nothing
    was written` (several joined by `; `), `bulk_process_id: null`. `validate_import` reports the
    same per-column sentence (unchanged wording) under the same rule — so a box-parked column or a
    member dataframe slot now validates clean, and a non-admin's section-info column is refused by
    both (it was preflight-refused and run-ignored per row).
  - `importMappedRecords`: the RUN is refused before its dd800 mint (after the derived-field
    refusal), `request.invalid_data`, publicMessage `Import refused: '<tipo>' is not a component of
    section '<s>'[; …] — nothing was written`, coordinates `{section_tipo, tipo: <first>}`. Covers
    `fields[].component_tipo` and `links[].component_tipo`. An UNKNOWN tipo (no ontology node) is
    now this run refusal, not a per-field `IGNORED: unknown component tipo` line.
  - The CSV mapper's offer (`get_section_components_list`, `importSectionComponents`: edit scope +
    section info) is unchanged.
- **Reason:** a foreign key in a record's JSONB is data of nothing: invisible, unexported, and
  unrevertable by hand. The importing principal's level cannot decide membership.
- **Gate reconciliation:** `test/unit/import_section_membership_native.test.ts` (A–J, red before
  A/D/E/G). `import_csv_append_native` scratch nodes moved from orphans to box-parked under
  `test34` (members, outside test3's edit form); `bulk_process_id_tripwire` per-record failure
  now a mapper `refusal` field (an unknown tipo no longer reaches the record loop). No parity
  fixture reads these doors; no fixture change, no re-harvest.
- **Addendum (same day, RCD-50 review):** the first cut took every node of the definitions walk,
  so a column mapped to a section's grouper, `section_list`, button or box container validated
  clean (then failed per row, `no matrix column`), and a NESTED `section` tipo was a member with a
  write path (column `data` → an invisible `data-><nested>` key; latent, no shipped ontology nests
  one). And the virtual's excluded-subtree pruning came from the section walk, which never lists
  box-parked nodes, so a box-parked component under an excluded grouper stayed a member. Both fixed
  in `importSectionStoredTipos`; gate cases K (scratch real section `zzimem30`) and L (its virtual
  `zzimem40` excluding the grouper), red before.
- **Addendum (same day, save-door sibling — WC-2026-11-28-save-section-membership):** the walks
  moved to `src/core/section/record/stored_members.ts`, shared with the save door. The import
  membership now also admits a COMPOSED form's components (the section's / its real section's own
  `request_config` show.ddo_map entries on its own record — `test2` composes `test52`; was:
  refused as foreign though the section's form edits it) and a dataframe slot its main ANCHORS on
  this section (ddo `section_tipo`). Exclusion pruning and the admin-only section info unchanged.
- **Addendum 2026-12-24 (WC-2026-12-20-import-refusals-public):** the refusal is thrown as
  `request.invalid`, not `request.invalid_data`. Its sentence is unchanged.
