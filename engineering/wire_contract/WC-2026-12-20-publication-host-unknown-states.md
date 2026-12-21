# WC-2026-12-20-publication-host-unknown-states — an unreadable store is said, never shown as a state it is not

- **Date:** 2026-12-20 (code-health register P2-22).

## Shape before

- `publication_hosts` `get_value` (root) → `drafts[].state` was `'awaiting' | 'paired'`. With
  the host registry unreadable, every draft read `'awaiting'` and an awaiting one-machine draft
  carried its `install` block — advice to install a host that may already be paired.
- `rows[].public_api.paths_from` (and `publication_api`'s docs entries) was
  `'draft' | 'default'`. With the drafts store unreadable, every host read `'default'` — "no
  panel draft is paired" — although a paired draft's own paths were simply unknown.

## Shape after

- `drafts[].state` is `'awaiting' | 'paired' | 'unknown'`: `'unknown'` when the registry could
  not be read; `paired_as` null and `install` null for it. The client shows the state line
  (label `publication_hosts_draft_unknown`) and offers no install block and no kit build.
- `paths_from` is `'draft' | 'default' | 'drafts_unreadable'`: the default paths because the
  drafts could not be read (v1 unknown, as for `'default'`). The client says so (label
  `publication_hosts_public_api_drafts_unreadable`; the Publication API widget appends
  "(default path: drafts unreadable)").

## Reason

A store the panel cannot read is a fact the operator must see; presenting it as "awaiting" or
"no draft" gives advice the server cannot back.

## Fixture interaction (DEC-14b)

None: no parity fixture covers these widgets. Gates: `test/unit/publication_host_setup_native.test.ts`
(P2-22 test), `test/unit/publication_api_docs_native.test.ts` (both doors).
