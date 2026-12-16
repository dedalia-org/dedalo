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

## Addendum 2026-12-16 — the Value sort ranks only values the reader may read (RCZ-025)

- **Shape before:** the D3 projection nulled only `secretValue` rows. A §7.4 grant holder's Value
  (dd1574) sort still ranked the raw snapshots of components the profile holds at level 0 — a
  comparison oracle (the withheld row's position against the reader's own probe saves recovers the
  value the cell blanks).
- **Shape after:** the SEC-1 order law (`search/conform.ts` `rootOrderStepAllowed`) on the TM read
  source (`read_tm.ts` `resolveTmOrder` → `tmValueOrderAdmitted`). For a non-admin principal the
  Value sort is honoured only when every pin names ONE component whose pair the reader holds ≥ 1
  (`canReadTimeMachineValue`). A pin without a component, or naming the section (whole-record rows,
  every component of the record), and the record-snapshot list never Value-rank for a non-admin.
  Refused → the page runs on the `id` default in the requested direction (rows and count
  unchanged), loudly: a `[frontier] REFUSED door/time_machine.order` line and a refusal recorded on
  the request context — the same channel the search assembler's own order drop uses. Global admins
  and internal resolutions are unchanged.
- **Wire:** a non-admin's dd15 page sorted by Value over a level-0 component (or a whole-record
  surface) comes back in id order. No row, cell or count changes.
- **Fixtures:** no frozen gate sorts dd15 by Value as a non-admin; no re-harvest.
- **Gate:** `tm_inspector_access_native` → "the Value (dd1574) sort never ranks a value the reader
  cannot read (RCZ-025)": admin control (the Value order differs from id order), mixed readable +
  level-0 pins id-ordered with the refusal recorded (ASC and DESC), readable-only pins honoured
  (equal to the admin's Value order), a tipo-less pin id-ordered. Mutant (admission always true):
  2 legs red.
