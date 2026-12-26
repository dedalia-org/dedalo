# WC-2026-12-25-unique-hidden-duplicate — the `unique` warning also covers a record the user cannot open

- **Date:** 2026-12-25 (RC deep audit, Phase C2: RDA-1497; owner ruling of 2026-12-25, option b).
- **Area:** a new read action, `dd_component_input_text_api:check_hidden_duplicate`; the client warning of
  `component_input_text`.
- **Code:** `src/core/api/handlers/dd_component_input_text_api.ts`,
  `src/core/components/component_input_text/hidden_duplicate.ts`; client `component_input_text.js`
  (`find_hidden_equal`), `render_edit_component_input_text.js` (`check_duplicates`).

**Before.** The warning came from one search made as the user, so the projects filter applied. A duplicate in a
record of another project gave no warning, and nothing said so.

**After.** When that search finds nothing, the client asks the server for the rest of the section.

- **Request:** `source {tipo, section_tipo, section_id}` (the record being edited), `options {value}`: one non-empty
  text per call; a list is refused (`request.invalid_options`).
- **Answer:** `data: { used_in_hidden_record: boolean }`, whole. `true` = another record of the section holds the
  value and none the caller can read does.

**What an editor can learn.** That a value EXISTS in a record of the section they cannot open. This is the owner's
decision. Nothing else about that record is told: no id, project, section title, label or count, and no
different answer for one record or many.

**Who may ask.** No new permission: the section read grant the visible search asks, the WRITE grant on the component
(level 2) and the record being edited in scope. Only for a `component_input_text` whose ONTOLOGY properties set
`unique` (`true`, or the object the shipped ontologies write), resolved on the server
(`request.invalid_source` otherwise). An account editing its own user record without a grant on Users is refused.

**The comparison** is the visible search's: operator `==`, the whole value, any language, accent-blind,
case-sensitive. A text the search reads as empty (blanks) answers `false`; the client no longer searches one, which
matched every record.

**Left out.** The root account of the Users section, as in every search: a value only it holds answers `false`.

**Unchanged.** A duplicate the user can open: same warning, same link, and no second request. The warning never
stops a save. Imports and saves are not checked.

**Gates.** `test/unit/read_door_acl_native.test.ts` (the door: answers, refusals, whole body),
`test/unit/client_show_interface_ownership.test.ts` (what the client asks and shows). No frozen fixture changes: the
action is new.
