# WC-2026-11-28-user-duplicate-identity — a dd128 duplicate never clones a login identity; login fails closed on a username two records hold

- **Date:** 2026-11-28 (RC delta audit RCD-19).
- **Decision:** engine fix (security). DEC-12 gate:
  `test/unit/user_identity_duplicate_native.test.ts`.
- **Shape before (TS):** `duplicateSectionRecord` on `dd128` copied the
  source's whole `string` column: dd132 (username), dd133 (Argon2 hash), dd134
  (recovery email) landed on the clone, with their Time Machine rows (the hash
  among them). Nothing server-side keeps dd132 unique (the client's
  `find_equal` is a warning only), and `auth.ts findUserByUsername` read
  `LIMIT 1` with no `ORDER BY`: on a duplicated name login picked a row
  nondeterministically — deactivating the source (dd131) could be bypassed by
  its active clone answering the same name and password.
- **Shape after (TS):**
  - **Duplicate (every door — `dd_core_api.duplicate`, MCP
    `dedalo_duplicate_record`, agent plans):** on `dd128` the clone does NOT
    carry dd132/dd133/dd134 — not in any column, no meta counter, no Time
    Machine row, not a touched key (`duplicate_record.ts` step 1d,
    `stripAccountIdentity`). Everything else is copied as before (dd131,
    profile, projects…). The clone is a template: an administrator gives it its
    own username, password and email. Other sections: unchanged.
  - **Login:** a username held by MORE THAN ONE `dd128` record is refused —
    `auth.login_failed`, `LOGIN_FAILED_MESSAGE`, byte-identical envelope,
    counted against the three throttle dimensions, timing-normalized (one decoy
    Argon2id verify), a `deny` activity row
    (`cause: 'Username held by more than one account'`). On the SERVER one
    error line names the holders by `dd128/<section_id>` (the first two, by id)
    and the fix; never a stored value. Password recovery already refused the
    same situation (`password_reset.ts resolveSingleTarget`).
  - **Review (same day):** (a) the clone's `meta` no longer inherits the
    source's dd132/dd133/dd134 item counters (`copyMetaAndIndexBase` starts
    from the source's whole meta; step 3a `stripAccountIdentityMeta` drops
    them) — the "no meta counter" above was not true until then. (b) ROOT's
    name is never ambiguous: a collision whose first holder (ORDER BY
    section_id) is `dd128/-1` resolves to root, the other holder cannot log
    in by that name (root's hash is verified), one server line names it.
    Without it, any account allowed to edit SOME user record could lock root
    out by giving that record root's username — no in-engine recovery (the
    reason root is exempt from dd131). Gate: case A meta, case C.
- **Not changed (cross-lane, open):** an ordinary save can still give two
  records one dd132 (no server-side uniqueness at the record chokepoint yet);
  login now fails closed on it instead of picking one. Consequence: an account
  that can edit some user record can, by renaming it, lock out ANOTHER non-root
  account holding that name (audited in Time Machine, reversible by any user
  manager); root is exempt (above). Closing it is save-side dd132 uniqueness
  under a users-section lock (record chokepoint, not this entry's files).
  **Addendum 2026-11-28:** CLOSED by WC-2026-11-28-username-unique-on-save —
  the chokepoint refuses a write that adds a dd132 another record holds.
- **Reason:** a username names ONE account; a lookup that takes "the first" of
  several lets a deactivated account be answered by another record.
- **Gate reconciliation:** no parity gate covers a duplicated username (the
  frozen store has none); TS-native only.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
