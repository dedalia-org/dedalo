# WC-2026-11-30-publication-host-reachable-cause — the Reachable check names the engine's own cause, and two checks carry a note

- **Date:** 2026-11-30 (install campaign C6, HEAD 844ef65d29: S1 Ubuntu 24.04 F2 — after init
  added the Dédalo account to the group of the agent's socket, Dédalo was restarted from the
  same tmux shell and kept its old groups; the panel showed `REACHABLE BLOCKED
  publication_host.unreachable` and nothing else. F5 / S2 F8 / S4 F9: `MEDIA MOUNT BLOCKED
  absent` with no word of the fix).
- **Shape before:** panel row check `{id: "reachable", state, detail: <error code>}` for every
  failed status read.
- **Shape after:**
  - `{id: "reachable", state, detail: "<error code>"}` as before, **or** `detail: "<error
    code>: <sentence>"` when the code is `publication_host.unreachable`, the host's address is
    a unix socket, and the ENGINE finds that its own process lacks the group of the socket's
    directory (`src/core/publication_host/engine_group.ts`: lstat of the directory,
    `/proc/self/status`, `/etc/group`). The sentence is the engine's own
    (`engineGroupSentence`): it names the group and gid and the fix (restart Dédalo from its
    service or from a new login). Never agent prose — nothing was answered. State and code are
    unchanged;
  - two labels read by the shared `check_row` as `publication_hosts_note_<id>` when the row is
    not ok: `publication_hosts_note_reachable` and `publication_hosts_note_media_mount`, each
    ending with the address of its troubleshooting entry. Defined in `master.json` and in every
    catalog.
- **Compatibility:** a client that compares `detail` to a code would no longer match on such a
  row; the widget renders `detail` as text and compares nothing. No registry code, status or
  check id changes. Not on Linux (no `/proc`), on a TLS host, for root, or when the process
  holds the group: the detail is the bare code, as before.
- **Gates:** `test/unit/publication_host_engine_group_native.test.ts` (the reads, the gap, the
  row's detail), `test/unit/publication_host_widget_native.test.ts` (the widget round: unix vs
  TLS, another code, a process that holds the group),
  `test/unit/publication_hosts_client_labels.test.ts` (the two notes, in every catalog, each
  naming its anchor).
