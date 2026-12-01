# WC-2026-11-30-write-door-membership — the record write door asks the section-membership law

- **Date:** 2026-11-30 (RC deep audit, write-door containment; W5). Amends the write door
  (`src/core/security/write_door.ts` authorizeRecordAccess) and extends
  WC-2026-11-28-save-section-membership from the save chokepoint to EVERY write door.
- **Decision:** DEC-12 (gated: `test/unit/write_door_membership_native.test.ts` — superuser, so
  the grant is total and membership is the only verdict: a component of another section, the
  other section's component on a virtual, a section tipo named as the component, a tipo with no
  node, and the real section's component on another section → `request.invalid_data`; served
  twins: member, member through the virtual, alias door, the section itself, and an EXCLUDED
  element of the virtual (the ruling's stored key); read mode not asked. Step removed → 6 red,
  incl. `media_bind_extension_native` D move_file_to_dir. Order: `media_action_context_native`
  ORDER leg reds if the step runs before the pair/scope).
- **Shape before (TS):** grammar → section floor → pair → scope → grant. No door asked whether
  the named component belongs to the section; only the save chokepoint did
  (`assertSectionStoresTipo`). Media, tool and MCP doors whose effect bypasses that chokepoint
  authorized a foreign tipo on any writable record.
- **Shape after (TS):** a step 4b (write mode only) after scope and before the grant:
  `isSectionStoredTipo(section, tipo)` for the tipo and its alias data tipo
  (`resolveDataTipo`); refusal `request.invalid_data`, publicMessage
  `'<tipo>' is not a component of section '<section>'`, coordinates `{door, section_tipo, tipo}`.
  A target naming no component (the section itself) is not asked. NO exclude_elements
  subtraction (the ruling of WC-2026-11-28-save-section-membership is unchanged): an excluded
  component of a virtual section is still served. Asked AFTER pair and scope: a caller without
  the grant gets `perm.*`, never an ontology answer.
- **Response shape:** an authorized caller naming a foreign tipo through a media/tool/MCP door
  now receives `request.invalid_data`; on the envelope that is the REGISTRY message (operator
  disclosure — the throw's publicMessage is log/operator text, never echoed by a door). The media
  door's own containment answered `request.invalid_tipo` where it was reached first; it stays as
  depth (read-mode media actions, where step 4b is not asked, still rely on it).
  `tool_propagate_component_data` per-row `errors` line for this refusal is built by the tool
  from its own fields: `'<tipo>' is not a component of section '<row section>'
  (request.invalid_data)` (any other `request.invalid*` stays `invalid record address (<code>)`).
- **Addendum (same day, W5 review #7/#9):** every batch door classifies the door's refusal through
  ONE predicate, `isRecordDoorRefusal` (perm.* or request.invalid*; was an exact
  `=== 'request.invalid'` in update_cache, bulk revert/undo, rdf import, media ingest companions,
  pdf transcription) — a foreign row is a skipped, reported row, never the end of a run;
  `isMembershipRefusal` names step 4b (log-only coordinate `law: section_membership`).
  `tool_update_cache` refused-target line: was `<tipo>#<id>: not writable by the caller`, now
  `<section>/<tipo>#<id>: refused by the write door (<code>) — nothing written`. Gate:
  `test/unit/update_cache_foreign_row_native.test.ts` (multi-section sweep completes, the foreign
  row reported, nothing written to it; exact-code mutant red).
- **Gate reconciliation:** no fixture holds this write; no fixture change.
  `media_bind_extension_native` D move_file_to_dir expectation moved to `request.invalid_data`.

## Addendum 2026-11-30 (W5 review 3 #2/#5/#9/#10) — the classifier and the propagate lines, gated

- **No shape change.** The batch-door adoption above was gated for update_cache only.
- **Gates now:** `record_door_classifier_census_native` — AST census over every
  `authorizeRecordAccess` caller: an inline `perm.` / `request.invalid` code test outside an
  `isRecordDoorRefusal` / `isMembershipRefusal` scope is red, beyond three named exemptions with
  reasons (import_execute recordDoorRefusal — record-level; hierarchy_state
  principalRootNameWriter + ensureRootTerm — single ontology-named target / create rule);
  adopter floor; each of the 7 adopters' exact-code revert red. `propagate_foreign_row_native` —
  tool_propagate_component_data errors[] lines pinned exactly: membership
  `section_id <id>: '<tipo>' is not a component of section '<section>' (request.invalid_data)`,
  scope `section_id <id>: out of the user scope`, grammar `invalid record address (<code>)`
  (authorizeRow, exported for the gate); the run continues past each. Honest limit: the
  membership sentence equals the door's publicMessage words today, so an echo mutant is
  equivalent there.

## Addendum 2026-12-01 (W5 checkpoint 071c84322e) — the TM key restores ask membership themselves

- **Shape after:** `RecordAccessOptions.membership: 'caller'` delegates step 4b to the caller's own
  law. It is accepted ONLY for `MEMBERSHIP_BY_CALLER_DOORS` = `tool_time_machine.apply_value`,
  `tool_time_machine.bulk_revert_process`; any other door naming it → `internal.invariant` before
  anything is read. Those doors' law (`restore_common.ts` `assertRestoredKeysStored`,
  WC-2026-11-28-save-section-membership addendum, ac973e5cbc) serves a REMOVAL (null) or a SHRINK of
  a foreign key, resolves a member alias the TM way, and refuses a value under a foreign key with
  `request.invalid_data` inside the restore's transaction. Step 4b had preempted it: removals,
  shrinks, alias-reached keys and an undeclared live dataframe slot's emptying were refused, and a
  bulk revert reported a foreign-key value as `out_of_scope` (the door refusal) instead of
  `failed` + `request.invalid_data` (the restore's). Restored as before step 4b.
- **Gates:** `write_door_membership_native` (the closed list pinned; a listed door with the
  delegation served on a foreign tipo, without it refused; an unlisted door with it
  `internal.invariant`; mutants red: list check off, delegation ignored);
  `tm_restore_section_membership_native` T3/T4/T5/T7/T8, `tm_save_order_native` undeclared live
  slot (red before, green after).
- **Gate reconciliation:** `media_timecode` tool_tc change_all_timecodes — an unknown component
  ('nope999', no node) now answers `request.invalid_data` (step 4b, before tool_tc's own
  `request.invalid_tipo` check), as the shape-after section above states for every tool door.
- **Response shape:** TM restores as before step 4b; other doors unchanged.
