# WC-2026-12-13-tm-value-filter-secret-free — Time Machine Value (dd1574) filter and sort never compare a secret

- **Date:** 2026-12-13 (RC deep audit delta — lane C1, RCY-025; owner ruling D3).
- **Decision:** D3 (a secret value is never served by any read door, whatever the grant) —
  extended from value doors to PREDICATE doors.
- Code: `src/core/resolve/tm_filter.ts` (`secretFreeSnapshotText`, `secretFreeSnapshotValue`,
  `emitJson`), `src/core/resolve/read_tm.ts` (`buildTmOrderSql`).

## Shape before

The dd15 Value filter emitted `CAST(data AS text) ILIKE $n` over the RAW snapshot and the Value
sort ordered by raw `tm."data"`. Every display door masked `secretValue` models, but a dd133 row's
count/emptiness answered "does the stored hash match this pattern?" (a prefix oracle — the hash
recovered a character at a time by any reader of the unscoped browse, global admins included), and
the sort ranked a stored hash among known ones.

## Shape after

Whenever a predicate or an order reads `data`, a row that MAY hold a secret contributes NULL
instead of its bytes: a per-component row whose `tipo`'s ontology model is a `secretValue` model
(descriptor registry), and a record-level row (`tipo = section_tipo`, the delete snapshot) whose
text names a secret component tipo. NULL matches neither `ILIKE` nor `NOT ILIKE` and ties in a
sort (the `id` tiebreaker decides). `!*` / `*` (emptiness of the column) are unchanged.

- **Wire:** a Value search never returns a credential row; a Value sort places credential rows
  together (NULL position) in id order. No other row changes.
- **Fixtures:** no frozen gate covers a dd1574 predicate over a dd133 row; no re-harvest.

## Gates

`test/unit/secret_value_never_raw_native.test.ts` (RCY-025 legs: root's dd1574 ILIKE on the hash
digest / `$argon2id$` counts 0 over a per-component AND a record-level row, a control row counts 1;
Value sort over secret rows follows id order). `tm_filter.test.ts`, `tm_sort_policy.test.ts`
updated. Mutants: raw CAST (count 2), record-level clause dropped (count 1), raw sort (hash order).

## Addendum 2026-12-13 — key test, NULLS LAST (review fold)

- The record-level leg tested the SPELLING `"<secret tipo>"` anywhere in the snapshot text: it
  redacted whole-record rows that merely NAME the tipo (a profile's access entry, a preset's
  config) and missed escaped spellings. Now: the secret tipo must be a KEY of a column bag
  (`jsonb_each(data)` → `bag ?| <secret tipos>`, any column, so any era's column map).
- A secret row's NULL sorted FIRST on DESC (the TM default). The Value sort is now
  `… NULLS LAST` in both directions.
- Gate legs (`secret_value_never_raw_native`): a whole-record row naming dd133 in a value is
  still matched (count 1 — kills "blank every whole-record row" and the spelling test); a DESC
  Value sort lists the plain row before the secret one. Mutants red: spelling test restored,
  whole-record blanket, key test dropped, NULLS LAST dropped.
