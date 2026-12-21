# WC-2026-12-20-client-request-door-outcomes — the client reads status before body, and its request doors always answer an envelope

- **Date:** 2026-12-20 (inherited-audit P2-26, Q8.1 — P1-3, P2-25, P2-27).
- Code: `client/dedalo/core/common/js/api_error.js` (`normalize_api_error`, `client_refusal`, `client_skipped`, `client_success`, `request_skipped`), `api_transport.js`, `data_manager.js`, `utils/util.js` (`get_json_langs`), `component_common.js` (`save`, `change_value`), `component_dataframe.js` (`create_new_section`), `record_assembly.js`, `service_autocomplete.js`.
- Canon: `engineering/ERRORS_SPEC.md` §4.1.

## Shape before → after

| Case | Before | After |
|---|---|---|
| non-2xx answer whose body is an object without a v2 error (`{status:500}`, `{ok:true, data}` behind a 502) | read through the body: a success, or its `data` handed on | `client.http_status` — never a success |
| 2xx answer whose body has no `ok: true` | a success | `client.bad_response` |
| a door that sends nothing because something is wrong (identity revoked, already saving, malformed `changed_data`, unnamed remove, pinned unknown outcome, no search engine / section) | `false`, `{result:false}`, or a throw | `{ok:false, error}` code `client.refused` (label `error_client_refused`), `details.reason` |
| a door that sends nothing because nothing needed sending (nothing to save, unchanged, superseded, cancelled remove, empty query, pending caller changes saved first, the earlier create) | `false` / `{result:{data:[]}}` | `{ok:true, data:null}` + the `Symbol.for('dedalo.request_skipped')` marker (`request_skipped`) |
| a dataframe "+" (`create_new_section`) | `create` then an `insert` save: a refused second request left the record unpaired, editor opened | ONE `save` carrying `add_new_element` + `source.caller_dataframe`, sent once (`request_once`) — record and pairing in one server transaction (WC-2026-12-20-dataframe-new-frame-one-save); a double click shares it (skip `in_flight_creation`) |
| a preset record (print layout, export / search preset) whose field save is refused or whose field cannot be built | left behind | deleted again (`delete_mode:'delete_record'`); its fields drop the edits they hold; a failed delete is named (`assembly_partial`); a double click sharing the creation answers the same outcome |
| `lang.json` (a static bare JSON array) | read through `data_manager` | a plain `fetch` with its own shape check — a static asset is no envelope |
| a remote update master (`get_ontology_update_info` / `get_code_update_info`) answering without `ok:true` | its body handed on (then read as "no data") | `client.bad_response`, rendered as the failure |

The server wire is unchanged by this entry (the one server change has its own: WC-2026-12-20-dataframe-new-frame-one-save); it records the client's READING of the wire and the one new client code.

## Gates

Browser `test_api_error` (status law), `test_client_local_doors` (four outcomes per door, rollbacks, the migrated callers, `lang.json`, cache); `client_error_contract_tripwire` rules 6/7 (`engineering/client_outcome_baseline.json`, shrink-only, no growth path); `labels_tripwire` / `error_taxonomy_tripwire` C2 (`client.refused` resolves).

**Fixture interaction (DEC-14b):** client-side only; no frozen fixture is read differently; no re-harvest.
