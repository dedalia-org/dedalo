# WC-2026-12-17-publication-host-v2-unix-socket — the panel draft's `v2` block loses `port`; a draft that still carries one is refused

- **Date:** 2026-12-17, implementing the owner ruling of 2026-12-16 (RCZ-049): Publication API v2
  on a publication host listens on a per-instance unix socket, the web server proxies to it, the
  loopback ports go away (`engineering/PUBLICATION_HOST_SPEC.md` §1 item 5 / §3).
- **Decision:** DEC-12 (gated by `test/unit/publication_host_databases_native.test.ts` *RCZ-049:
  a draft that still carries v2.port …*, `test/unit/publication_host_setup_native.test.ts`,
  `test/unit/publication_host_widget_native.test.ts`, and the client gate
  `client/dedalo/test/client/js/test_publication_host_setup.js`). Amends
  WC-2026-10-09-publication-host-panel-setup.

## Shape before (PHP)

Nothing: the frozen PHP engine had no publication host. Before this entry (TS):

- The panel draft (`propose_draft` answer, `save_draft` / `validate_draft` body, `get_value`
  `drafts[].draft`) carried `v2: {unit, user, port}`; `propose_draft` proposed the next free v2
  port on that machine (from 3100); the form had a *v2 port* field (label
  `publication_hosts_draft_v2_port`).
- A field refusal could name `v2.port`.

## Shape after (TS)

- `v2: {unit, user}` — no `port`, in every one of those payloads. The socket is derived from the
  instance (`/run/dedalo_publication_v2/<instance>/live/v2.sock`) and is not a draft field.
- A `save_draft` / `validate_draft` body whose `v2` still holds `port` is refused
  (`DraftInvalid`, field `v2.unit`) with the agent's sentence: remove `v2.port`, write
  `v2.health_url` without a port, run `provision apply`. Never silently dropped.
- A STORED draft (`<private>/publication_host_drafts.json`, saved before this change) whose `v2`
  holds `port` makes the WHOLE store invalid, as any malformed stored entry does (the drafts
  store is fail-closed: `validateStored` → `DraftsStoreError('invalid')`): `get_value` answers
  `drafts_state: 'drafts_invalid'`, `drafts: null` — every draft, not only the stale one, is
  hidden — and every draft action is refused `publication_host_setup.drafts_invalid` (the
  operator-disclosure message only). The panel shows its generic `publication_hosts_drafts_invalid`
  note; the agent's sentence, naming the entry (`drafts[<i>].draft: … Remove 'v2.port' …`), reaches
  the server log only. Kept fail-closed deliberately (decided 2026-12-17, review of RCZ-049): the
  widget has no per-draft invalid row, so refusing one draft alone would need a new row state on
  the wire and in the client; v7 is pre-stable (no TS-era data compatibility), and the remedy is
  to delete or fix that entry in the file. Gate:
  `test/unit/publication_host_setup_native.test.ts` (RCZ-049 stored-draft test).
- The form has no v2 port field; the label `publication_hosts_draft_v2_port` is removed from
  `src/core/labels/master.json` and every catalog.
- The agent side matches: a host declaration with `v2.port` is refused by `provision`
  (`layout.ts` `V2_PORT_RETIRED`), `v2.health_url` is `http://localhost<path>` (no port).

## Reason

The port was the shared surface the ruling removes: any local process could bind or answer on it,
and siblings needed band bookkeeping to stay apart. The client must stop sending what the server
now refuses.

## Gate reconciliation

No parity gate covers this TS-only surface; no fixture is affected (no re-harvest). The native
gates above assert the new shape and the refusal.

## Addendum 2026-12-17 — owner ruling 2026-12-17 (Q5/Q6, RCZ-049): who connects to the socket

No wire shape changes with it: the panel draft, its refusals and the agent's routes are as above.
What the ruling adds is on the publication host, and is recorded here so the entry describes the
whole design the draft's socket belongs to:

- **Q5 — DAC.** A per-instance group `<instance>_v2sock` (derived from the instance, never a draft
  or declaration field; a `v2.group` or `engine_group` naming it is refused) holds exactly the web
  server's account and the agent. The v2 units run with it as `Group=` (runtime directory 0710,
  socket 0660); the agent holds it through its unit. `provision apply` creates the group, adds
  the web account (`groupadd --system` / `usermod -aG`, two doors that admit only that group and
  a web server account) and reloads the web server. A sibling holding it is refused.
- **Q6 — SELinux.** The socket tree `/run/dedalo_publication_v2/<instance>(/.*)?` is typed
  `dedalo_publication_v2_run_t` by the instance's fcontext; the provisioner's policy module lets
  `httpd_t` search it, write its socket file and `connectto` `unconfined_service_t` (no new
  domain). The EL drill that measures it is owed (`engineering/PUBLICATION_HOST_SPEC.md` §9.11).
- Gates: `publication/host_agent/tests/v2_socket_group.test.ts`,
  `publication/host_agent/tests/v2_socket_selinux.test.ts`.
