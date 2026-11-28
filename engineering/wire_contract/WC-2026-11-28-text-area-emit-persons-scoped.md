# WC-2026-11-28-text-area-emit-persons-scoped — the text_area emit persons feed answers to the reader

- **Date:** 2026-11-28 (RC delta audit RCD-03, S1).
- **Decision:** AUTHZ-05 / D1 (one scope for the related search, WC-2026-10-22-related-search-one-scope);
  the persons hop of WC-2026-11-10-tags-info-read-door. No new owner decision: the emit payload is the
  SAME producer as `related_search` and `get_tags_info`, so it takes their already-ruled scope.

## Shape before (TS)

The EDIT item of a `component_text_area` declaring `properties.tags_persons` — on the section/component
edit read AND on the scalar save echo (which replaces the client's data) — embedded:

- `related_sections` (WC-065 shape) built with NO principal: every record of every project that points
  at the host, with its relation_list cells (`resolveCellValue`; only the column grant applied);
- `tags_persons` built with an undefined scope: every referencing record's persons.

A project-scoped editor of an interview therefore read the cell values and the persons of referencing
records outside their projects. The hook's own comment ledgered it ("unscoped"); the gated twins
(`related_search`, `get_tags_info`) were already scoped.

## Shape after (TS)

- `EmitHookContext.principal` is a REQUIRED field (`Principal | undefined`): the section read passes the
  ALS request principal (the one every other emitter of that read uses), the save echo its resolved
  caller. A hook that crosses to other records' content must fail closed on `undefined`.
- `related_sections`: `buildRelatedSections(..., {principal})` — a referencing record outside the
  reader's scope is ABSENT (pointer and cells), cut in the related search's SQL (`rowScopeFor`).
- `tags_persons`: `buildTagsPersons(..., {principal, door:'section.emit.text_area_tags_persons'})` — each
  owner's persons component needs its pair grant; a refused owner is skipped and the response carries ONE
  `{code:'perm.out_of_scope', label_key:'error_perm_out_of_scope', retryable:false}` notice — on the read
  envelope (emission notices) and on the save envelope (`decorateScalarSaveEcho` returns the decoration's
  notices). New notice on these two doors.
- No principal: `related_sections = {context:[], data:[{typo:'sections', tipo:<host section>,
  section_tipo:[], value:[]}]}` (WC-065: data[0] always present) and `tags_persons = []`.
- A global admin's `rowScopeFor` is unscoped: the superuser payload is byte-identical to before.

The owner rule "inverse relations always complete" (pointer + total visible, content withheld) is the
`component_relation_index` exemption (WC-2026-11-11-relation-index-related-list-context: a hidden
pointer would falsify a delete decision). `related_sections` is the persons-modal / tool parent-select
feed, carries no total, and is classed a must-scope door (`security_audit_2026_07_23_tripwire`); it
keeps the related_search semantics (omit) — flagged to the owner as an open question, not decided here.

## Reason

The client reads the feed as data only: the persons modal groups `tags_persons` by the `related_sections`
locators, the tools list the referencing records. A narrowed list is a smaller valid payload of the same
shape; the fail-closed shape is the zero-hits shape WC-065 already guarantees.

## Gate reconciliation

`test/unit/text_area_emit_persons_scope_native.test.ts` (zztags situation + the get_tags_info door
fixture; 937351 OUT carries a sentinel title in `zztags5`, the column of the new scratch relation_list
`zztags12`): E1 project-IN reader through the `get_data` door has no sentinel / no OUT id / no OUT
person, served the IN record's cell + persons; E2 the superuser carries the sentinel (pair half); E3
persons component 0 ⇒ `[]` + notice, control served; S1/S3 the same on the save echo (`dd_core_api`
`save`), S2 superuser pair half; F1 no principal ⇒ the fail-closed shape. RED before (E1, E3, S1, F1).
`tags_persons.test.ts` EDIT gating now reads inside a superuser request context. No parity fixture
change: the frozen replays are superuser/unscoped reads, byte-identical.
