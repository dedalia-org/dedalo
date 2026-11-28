# WC-2026-11-28-username-unique-on-save — a write that adds a dd128 username another account holds is refused

- **Date:** 2026-11-28 (RC delta audit, RCD-19 sibling — closes the "Not changed"
  residual of WC-2026-11-28-user-duplicate-identity).
- **Decision:** engine fix (security). DEC-12 gate:
  `test/unit/username_unique_save_native.test.ts`.
- **Shape before (TS):** nothing server-side kept dd132 unique (the client's
  `find_equal` is a warning only). Since RCD-19 login fails closed on a name two
  `dd128` records hold (root excepted), so a save that gave record X the username
  of non-root account Y locked Y out — reachable by any principal allowed to edit
  some user record, through `save_component`, MCP, tools, imports, TM restore.
- **Shape after (TS):** the record-write chokepoint
  (`section_record/record_write.ts` §3l → `section_record/username_rule.ts`)
  refuses, for EVERY entry (key entries, atomic append, whole-record write,
  birth, and the INSERT doors' birth judge `assertBirthLocatorTargetsLive`), a
  write onto a `dd128` record that ADDS a `string.dd132` value another `dd128`
  record holds:
  - **error:** `resource.conflict` (409, disclosure public), `publicMessage`
    `The username '<name>' is already used by another account: choose another
    one`; nothing written, no TM row. The holder ids go to the server line /
    log coordinates only, never the wire.
  - **judged:** only values the write ADDS (absent from the record's stored
    dd132, read under the owner row lock). A record already part of a collision
    at rest re-saves unrefused; login still fails closed on that name. Exact
    bytes (`@>` on `value`, the comparison login makes); `''` names nobody.
  - **race:** every added name takes the value claim lock
    (`acquireValueClaimLock('dd128','dd132',<name>)`, sorted, after the owner
    row lock; key entries: added targets → owner row → claims; births: born
    row → claims → relation-target KEY SHARE, no cycle — KEY SHARE conflicts
    only with a target DELETE / key update, which takes no claim) before its
    probe; a second concurrent claimant waits for the first COMMIT and is refused.
  - **disclosure (accepted):** the probe spans every `dd128` record, not the
    caller's scope — a refusal tells a scoped user-record editor that the name
    exists somewhere in the installation (before: only the client `find_equal`
    signalled it). Inherent to a system-wide unique name; holder ids stay
    server-side.
  - root: its name is held by root, so renaming anyone to it is refused too.
- **Not changed:** writers that bypass the chokepoint by design (installer
  seed, operator CLI, suite fixtures, raw SQL) are not judged; no dedicated
  error code (`resource.conflict` is the generic conflict; a
  `record.username_in_use` code would need the registry + label catalogs).
- **Reason:** a username names ONE account; refusing the collision when it is
  written is what makes login's fail-closed rule not a lockout lever.
- **Gate reconciliation:** no parity gate covers it (the frozen store has no
  colliding save); TS-native only.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
