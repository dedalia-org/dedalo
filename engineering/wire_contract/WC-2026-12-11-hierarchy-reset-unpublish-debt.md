# WC-2026-12-11-hierarchy-reset-unpublish-debt — a reset of a published thesaurus records the unpublish of the terms it removes, or is refused

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-056; review of
  the fix, C-review #1/#2 (stale drain supersede), #15 (map failure escaped as an exception), #24 (this
  entry)). Amends `WC-2026-10-10-hierarchy-json-manifest` (the `add_hierarchy` reset answer), in the
  manner of `WC-2026-10-21-hierarchy-import-partial-refused` (a new `ok: false` outcome on the same
  `{tld, ok, msg}` answer).
- **Decision:** DEC-12 (the rule is gated: `test/unit/hierarchy_reset_unpublish_debt_native.test.ts`
  (a)–(m), on the scratch `zzrud` tld through the real psql unit, with a private dd1758 seam table).
- **Shape before (TS):** `installHierarchies` with `replace: true` (the `add_hierarchy` maintenance
  widget's reset, `reset_hierarchies`) deleted every `<tld>N` record through psql and answered, per tld,
  `{tld, ok: true, msg: 'copied — … re-publish it if it is diffused …'}`. A published term the reset
  removed and did not re-create got no unpublish and no dd1758 row: it stayed public.
- **Shape after (TS):** keys unchanged (`{tld, ok, msg}` per tld; `skipped` as before).
  - A successful reset that removed published terms carries one more `' — '`-joined clause in `msg`,
    before the follow-up line: `'<N> removed published term(s) owed an unpublish: <W> withdrawn from the
    public tier, <P> pending in the publication ledger (retried by the pending-unpublish queue)'`. The
    follow-up line now says the removed terms are unpublished through the publication ledger and the
    re-publish is for the re-created terms' values. A reset that owed nothing: the msg as before.
  - New refusals, each `{tld, ok: false, msg}`, nothing changed:
    - `'the publication map could not be resolved, so the reset cannot tell which removed terms the
      public tier still serves — refused, nothing changed (see the server log)'`;
    - `'<sections> are published, and the debt of the terms a reset removes is recorded in the engine's
      database ('<db>'), not in '<target db>' — refused, nothing changed'`;
    - `'reading the terms of <sections> failed — nothing changed'`;
    - `'the unpublish debt of the terms the reset would remove could not be recorded — refused, nothing
      changed (see the server log)'`;
    - `'reset failed — nothing changed: the publication ledger could not be prepared, so the reset cannot
      record what it owes the public tier — refused, nothing changed (see the server log)'`;
    - `'reset failed — nothing changed: … the reset removes published terms whose unpublish is not
      recorded in the publication ledger (<tipo>/<id>, …) — refused, nothing changed; run the reset
      again'` (the unit's guard: a term added after the debt was written, or a row a drain superseded
      before the unit took the drain's lock).
  - The lock-wait refusal names the second lock a published reset waits for: `'… another session held a
    lock the unit needs — the thesaurus's rows, or (a reset of a published thesaurus) the
    pending-unpublish drain's — past the lock_timeout …'`.
  - A failure to resolve the map is the per-tld refusal above, never a whole-request
    `internal.unexpected` (the unit reuses the sections the debt step resolved).
- **Reason:** the reset is a delete outside the record delete door; it owes the public tier what the
  door owes (RCY-056). Fail closed: when what is owed cannot be known or recorded, nothing is deleted.
- **Gate reconciliation:** TS-only (the install/maintenance hierarchy door has no oracle shape; no
  re-harvest, no fixture change). `hierarchy_reset_unpublish_debt_native` (a)–(m): (m) pins the WIRE
  answer through `installHierarchies` — `{tld, ok, msg}` exactly, the whole success msg verbatim;
  (j) the lock-wait sentence naming the drain's lock; (d)/(f)/(k)/(e) the refusal sentences.
