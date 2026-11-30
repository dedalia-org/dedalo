# WC-2026-09-30-password-hash-never-served — a component_password value is served as the mask `****************`

- **Date:** 2026-09-30 (component_password rebuild; the gap the manual had
  documented as open since the TS port).
- **Decision:** a descriptor facet, `secretValue: true`
  (`src/core/components/types.ts`), read by `resolveComponentValue`
  (`src/core/resolve/component_data.ts`) — the one resolver every display door
  reads through: section read / `get_data`, the save response, the Time Machine
  history, portal list values, datalists, identify, term resolution. Gate:
  `test/unit/password_hash_on_save.test.ts` ("a stored credential is NEVER
  served") — red without the facet.

## Shape before (PHP)

PHP intended a mask (`component_password` `sample_value` `****************`).
The TS port served the stored item verbatim: every reader of the users section
(`dd128`) received the Argon2id hash (or a legacy v6 AES blob) of every
account — an offline-cracking gift, and the whole store for a v6 blob.

## Shape after (TS)

Each non-empty stored value is emitted as `SECRET_MASK` (`****************`),
the item's `id` (and `lang`) kept, on `value` and on `fallback_value`. An empty
or null value stays as it is, so "no password" remains distinguishable from
"a password is set". The engine reads the real value only where it must —
`auth.ts` verification (direct SQL) and the write path — never through that
resolver. The mask sent back cannot become a credential: it breaks the
password policy (`WC-2026-09-30-password-policy-enforced`) and is refused.

## Reason

A credential field is write-only by definition; the client needs to know only
whether one is set (component_password's idle status line reads exactly that).

## Gate reconciliation

No frozen fixture carries a component_password value (dd128 was never
harvested). No parity gate changes, no re-harvest.

## Addendum 2026-10-22 — the Time Machine RAW cell

The history door had a second copy the resolver never saw: the raw `dd1574`
cell (`component_json`, the byte-verbatim snapshot `tm_record.ts` injects) of a
credential's per-component TM row served the stored hash to every reader of the
row — admin, or a §7.4 grant holder who reads the (section, password) pair —
and the inspector record block requests `dd1574` by default. The mask now
applies where that virtual record is built (`injectComponentSnapshot`, keyed on
the row component's `secretValue`): both the raw and the split copy are masked
before they land, for every principal. Restore reads `matrix_time_machine`
itself, never the display record, so restoring a past password is unchanged.
Gate: `test/unit/tm_inspector_access_native.test.ts` ("a credential
(secretValue) history never serves the stored value") — red without the mask.

## Addendum 2026-11-30 — the raw doors (owner ruling D3; RC deep RCX-134, RCX-136)

The resolved read masked dd133; the doors that hand out a STORED SLICE did not.
`read_raw` (type `component` and type `section`, with or without a principal)
and the tool_export `dedalo_raw` grid served the stored Argon2id hash (or a v6
AES blob) to any holder of a read grant on (dd128, dd133). Ruling D3: a secret
value is never served raw by any read or export door — a fixed redaction, no
grant unmasks it.

- **Shape after:** every such door passes its stored slice through
  `src/core/security/secret_value.ts` (`redactStoredSlice` /
  `redactStoredColumns`; `read_door.projectAuthorizedColumns` always redacts).
  A secretValue model's items keep `id`/`lang`, `value` becomes `SECRET_MASK`;
  an empty slice stays empty. Keyed on the ONTOLOGY model of the tipo, never a
  caller-supplied `model` (read_raw accepts one to pick the column).
- **Unchanged:** import and Time Machine restore read the store, not a door.
- **Not covered here:** a diffusion value resolved by
  `src/diffusion/resolve/default_value.ts` (reachable only if a diffusion
  ontology maps dd133) — ledgered as open, owned by the diffusion lane.
- **Gate:** `test/unit/secret_value_never_raw_native.test.ts` — as root, every
  raw door, the caller-model lie, and a census of the secretValue models derived
  from the descriptor registry. Red without the redaction at each door.
- **Addendum 2026-11-30 (W4 review #5):** `dd_utils_api:convert_search_object_to_sql_query`
  (the global-admin SQO console) returns the STORED search rows as `db_data`;
  each row now passes `redactStoredColumns` (dd133 → `SECRET_MASK`). The gate's
  door set is DERIVED: every `READ_DOOR_POSTURE` door that can emit values is
  classified stored (probed, registered on completion, probed set must equal
  the stored set) or carries its written reason; the export legs iterate
  `EXPORT_DATA_FORMATS` (src/diffusion/export/grid.ts).
