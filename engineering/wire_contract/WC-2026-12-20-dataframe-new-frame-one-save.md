# WC-2026-12-20-dataframe-new-frame-one-save — a new dataframe frame is ONE save: `add_new_element` on the slot creates the record and its pairing together

- **Date:** 2026-12-20 (inherited-audit P1-3; design ruled by the audit coordinator).
- Code: `src/core/relations/save.ts` (`applyAddNewElement` option `pairing` → the link law's insert context); `src/core/section/record/save_component.ts` (the `add_new_element` branch hands the save's `dataframePairing`); client `client/dedalo/core/component_dataframe/js/component_dataframe.js` (`create_new_section`).
- Canon: `engineering/RELATIONS_SPEC.md` (dataframe contract: `normalizeDataframeEntry`, id_key pairing); `docs/core/components/component_dataframe.md`.

## Shape before → after

| Case | Before | After |
|---|---|---|
| the dataframe "+" on the wire | two requests: `create` (record in the frame target), then a `save` with an `insert` of the frame locator | ONE `save` of the slot (`model: component_dataframe`, `source.caller_dataframe`) with `changed_data: [{action:'add_new_element', id:null, value:<frame target section tipo>}]` |
| the stored link of an `add_new_element` on a dataframe save | a plain relation link (no dd490, no pairing — invisible to every frame reader) | the canonical frame: `type:'dd490'`, `id_key` + `main_component_tipo` from `caller_dataframe`, `from_component_tipo` the slot — normalized like every frame insert (`normalizeDataframeEntry`), capped per main item |
| a refusal anywhere in that save (invalid caller context, the create gate, the cap, a later change of the same save) | the record of the first request stayed, unpaired | nothing is created: the record and its link commit in the save's ONE transaction |
| the answer | `create`: the new id; the save: the slot echo | the slot echo + `created_section_id` (WC-081), as for a portal `add_new_element` |

The old two-request path is removed from the client (no other caller); the server `create` action is unchanged.

## Gates

`test/unit/dataframe_new_frame_one_save_native.test.ts` (canonical frame + paired read, a thrown and a returned refusal after the create leave no record, a refused caller context creates nothing, the new frame's item id obeys P3-29); browser `test_client_local_doors` (one save on the wire, no client create/delete, a refusal opens no editor and is not resent, a double click shares the creation).

**Fixture interaction (DEC-14b):** a TS-native write path; no frozen fixture records a dataframe `add_new_element`; no re-harvest.
