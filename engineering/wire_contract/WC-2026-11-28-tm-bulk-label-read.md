# WC-2026-11-28-tm-bulk-label-read — the TM bulk-process label is a component get_data; the read door releases locks on `search` only

- **Date:** 2026-11-28 (RC delta audit RCD-42, S3).
- **Decision:** none needed — the audit's recommendation (component get_data with the model,
  `textContent`, a client test) plus PHP's own release door for the lock half.

## Shape before (TS, the defect)

`tool_time_machine.js get_bulk_process_label` sent a dd_core_api `read` with
`source = {type:'component', action:'get_value', tipo:'dd796', section_tipo:'dd800', section_id}`
and no `model`. `get_value` has no read route and is not a component get_data, so
`routeSectionRead` (`src/core/section/read_facade.ts`) served the GENERIC section read: the
client wrote that whole `{context, data}` object into `innerHTML` (`[object Object]`), and
the generic read ran `forceUnlockAllComponents` — every edit lock the admin held, in any tab,
released on a row click.

`routeSectionRead` released the reader's locks on EVERY read that fell through to the generic
section read, whatever its `source.action`.

## Shape after (TS)

- Client: `source = {typo:'source', type:'component', action:'get_data',
  model:'component_input_text', tipo:'dd796', section_tipo:'dd800', section_id, mode:'list',
  lang:'lg-nolan'}` — the component door (record gate + component level ≥ 1). Response
  `data.data[0] = {section_tipo:'dd800', section_id, tipo:'dd796', entries:[{id, lang, value}]}`;
  `bulk_process_label_from_response` answers the first non-empty `entries[].value` or `null`,
  written with `textContent` (record data, never markup).
- Server: the stale-lock release (`releaseStaleLocksOnSearchRead`) runs only when
  `source.action ?? 'search'` is `search` — PHP's `case 'search'` (dd_core_api.php :2050,
  :2322). A read with any other action that reaches the generic section read is served as
  before and leaves the reader's locks alone. `get_data` never reaches it (component door or
  empty shell), so in practice the change touches only unrouted actions.

## Reason

A label probe must not release edit locks, and record data must not be rendered as markup.

## Gate reconciliation

No frozen fixture carries `get_value` on a read source; no fixture edit. Gates:
`test/unit/tm_bulk_label_read_native.test.ts` (scratch dd800 record through
`createBulkProcessRecord`, scratch lock owner 424942: old `get_value` and an unrouted action
keep the lock; the new request answers the label and keeps it; `search` and an absent action
release it) and `client/dedalo/test/client/js/test_tool_time_machine.js` (`get_bulk_process_label`
request shape + extractor).

## Addendum 2026-12-24 — a Time Machine list releases no lock (RDA-879)

A `search` read frees every edit lock of its reader. The inspector reads its history lists that way, beside the open
form and again after every save, so the holder lost the lock of the field being edited and another user could take it.
A read with `sqo.mode: 'tm'` no longer releases anything. Every other `search` read still does. Gate:
`tm_bulk_label_read_native`.
