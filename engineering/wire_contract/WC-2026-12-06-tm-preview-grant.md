# WC-2026-12-06-tm-preview-grant — a component's Time Machine preview is history: own row, history grant; a temporal source addresses no record

- **Date:** 2026-12-06 (RC deep audit — RCX-018, RCX-019; lane W1).
- Code: `src/core/section/read.ts` `resolveTmPreview` → `readAdmittedTmRow` → `tmPreviewAdmitted`;
  `readComponentDataUnflagged` (`addressedRecordId`), `readRelationIndexBranch`.
- Related: WC-2026-08-14-tm-permission-floor, SECTION_SPEC §7.4 (history needs the
  `time_machine_list` grant, distinct from the read grant), WC-059 (temporal sources).

## Shape before

`get_data` `source.data_source:'tm'` + `source.matrix_id:K` served TM row K grafted into the
REQUESTED component's slot whenever K belonged to the addressed record — whatever component
K recorded, and with no history grant (only the requested component's read level was asked).
A source with `is_temporal:true` skipped the record gate (its `section_id` "addresses no
record"), yet the preview and the `component_relation_index` branch still used that
`section_id` as the record address.

## Shape after

- The preview row must be the requested component's own: `row.tipo === resolveDataTipo(tipo)`
  (a `component_dataframe` keeps its main-row rule). And the principal must hold
  `canAccessTimeMachineList(section)` AND `canReadTimeMachineValue(section, row.tipo)` — the
  same two questions the dd15 history list asks. Otherwise the answer is the empty item
  (`data: []`), exactly as for an absent row. No principal (an internal call outside a
  request scope) stays trusted.
- A temporal source carries NO record id: the preview answers empty and a
  `component_relation_index` answers the empty item.

No new error code: the refusal is the existing absent-row answer (an id/row oracle is not
reopened by a distinct reply).

## Keys a client can no longer send (effectively)

`matrix_id` of another component's row; `data_source:'tm'` without the history grant;
`data_source:'tm'` / `component_relation_index` on an `is_temporal` source. The vendored
client sends none: tool_time_machine previews the component its own row came from, as a
principal the tool is offered to only with the history grant.

## Gates

`test/unit/tm_preview_grant_native.test.ts` (zztmp situation; principals READER — read, no
history grant —, HISTORIAN, FULL): control previews served; READER previews nothing; B's row
requested as A previews nothing; a temporal preview and a temporal relation_index serve
nothing. Mutants (measured): the whole check off → 3 red; grant check off → READER red; tipo
match off → FULL's cross-row leg red (HISTORIAN's is held by the B value grant too); temporal
id kept → the temporal preview leg red; relation_index temporal guard off → the index leg red.
NOT discriminated: the value-grant half — with the tipo match the row is the requested
component, whose read level the get_data door already demands; it bites only on a dataframe
preview of its main's row (defence in depth; its mutant stays green).

## Addendum 2026-12-06 — judged at the ROW's section (review of 4325c76a47, S2)

The two grants are asked at the TM row's own `section_tipo` (`canAccessTimeMachineList(row.section_tipo)`,
`canReadTimeMachineValue(row.section_tipo, row.tipo)`), not the request's: the history read is
the row's. The request-section spelling refused a NON-ADMIN's sibling-anchored dataframe slot
preview (request section = the sibling, row = the main's section) that was served before — a
regression invisible to root. A foreign row is still refused afterwards by
`tmRowServable` / `siblingSlotServable`. Gates: `test/unit/tm_preview_frame_as_of_native.test.ts`
(c') — HISTORIAN (sibling slot read + SECTION's history + SMAIN value) is served; NOMAIN (no SMAIN
value grant) previews nothing. Mutants (measured): request-section spelling → HISTORIAN red;
value grant off → NOMAIN red (the value-grant half is now discriminated).
