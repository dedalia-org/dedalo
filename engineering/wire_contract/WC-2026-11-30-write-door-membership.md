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
  now receives `request.invalid_data` (the media door's own containment answered
  `request.invalid_tipo` where it was reached first; it stays as depth).
  `tool_propagate_component_data` per-row `errors` lines for a `request.invalid*` refusal now
  carry the refusal's public sentence (`'<tipo>' is not a component of section '<s>'
  (request.invalid_data)`) instead of the generic `invalid record address`.
- **Gate reconciliation:** no fixture holds this write; no fixture change.
  `media_bind_extension_native` D move_file_to_dir expectation moved to `request.invalid_data`.
