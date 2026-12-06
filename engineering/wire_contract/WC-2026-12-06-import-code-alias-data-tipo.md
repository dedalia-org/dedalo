# WC-2026-12-06-import-code-alias-data-tipo — an import identifier read through a component_alias finds its holder

- **Date:** 2026-12-06 (RC deep audit RCX-082, lane W11).
- **Why:** the code lookup's byte-exact second read (`import_code_lookup.ts` `readItems`) and the
  folded reader (`findSectionIdsByFoldedText`) keyed the stored items by the ALIAS tipo; a
  component_alias stores under its TARGET's key, so every lookup through an alias id component
  answered "none" and every re-run of a MARC21 / Zotero / RDF file created another full set of
  duplicates. The claim locks (`lockCodeClaim`, the RDF term claim) keyed the alias too, so an
  alias-named and a target-named run queued on two different locks for one identifier.
- **Shape before:** `tool_import_marc21` / `tool_import_zotero` / `tool_import_rdf` with an alias
  as the id / match component → every record planned and executed as a CREATE.
- **Shape after:** the lookup, the folded reader and both claim locks resolve the DATA tipo
  (`resolveDataTipo`, exactly as `storedKeyOf` already did): an alias id component finds the
  same holder as its target and the plan updates it; one identifier is one claim lock whoever
  names it. No new code, no refusal; a plain (non-alias) component is unchanged.
- **Compatibility:** an install that ran such an import has duplicates to merge by hand; nothing
  is rewritten.
- **Gates:** `test/unit/import_code_lookup_alias_native.test.ts` (alias finds the holder through
  `findSectionIdByCode` / `findSectionIdsByCodes` / `findSectionIdsByFoldedText`, look-alike still
  none, both claim doors hold the target key). Mutants red: `readItems` alias key, folded alias
  key, `lockCodeClaim` alias key, RDF term-claim alias key.
