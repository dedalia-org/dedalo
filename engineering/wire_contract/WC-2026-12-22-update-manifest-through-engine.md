# WC-2026-12-22-update-manifest-through-engine — the update panels read a master's manifest through their own engine

- **Date:** 2026-12-22 (RC re-audit finding G2-R1-tools-core-maint-1, S1)
- **Status:** ADOPTED

## The failure

SEC7-225 stopped sending the masters' access codes to the browser. Both update panels
still asked the master FROM the browser and echoed the code of the picked entry, now
absent: every master answered "Invalid code", and no installation could update its code
or its ontology.

## The change

The code stays on the server, so the server asks. Two read actions on
`dd_area_maintenance_api` / `widget_request` (door class `RS`: read, superuser — the
audience of the updates themselves):

- `update_code.get_code_update_info`, options `{ server: { url }, channel }` →
  `data` = the code master's own manifest `data` (`info`, `files`), unchanged in shape.
- `update_ontology.get_ontology_update_info`, options `{ server: { url, code? } }` →
  `data` = the ontology master's own manifest `data`; `code: 'localhost'` picks this
  installation's own export.

`url` must be one of the masters configured on the server (`CODE_SERVERS`,
`ONTOLOGY_SERVERS`); any other is refused, and the request goes out under the same
address policy and bounds as the update run's own manifest read. The engine adds the
version, the release and the access code: a client that sends them is not read. A master
that cannot be read is an action failure whose message names the master and the reason.

The masters' side is unchanged: `dd_utils_api:get_code_update_info` /
`get_ontology_update_info` answer older clients as before.

## Supersedes

The premise of WC-2026-08-08-csp-connect-src-update-masters (the browser fetches the
master, so the page's `connect-src` must admit it). The derivation it added was removed
on 2026-12-23 (owner decision; addendum there).

## Gates

`client_release_identity_wire`, `update_code_widget_native`,
`update_ontology_widget_native`, `maintenance_door_doc_table_native`.
