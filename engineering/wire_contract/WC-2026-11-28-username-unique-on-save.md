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

## Addendum 2026-11-28 — the archive restore asks the same rule (and §3j)

The "Not changed" list named the writers that bypass the chokepoint; one of them is an ENGINE
door, not an installer or a fixture: the archive restore (`archive/restore.ts`, `scripts/archive.ts
restore`, incl. `--on-existing-record overwrite`) writes each row verbatim
(`insertMatrixRecordWithExplicitId` + `updateMatrixRecord{rawTextPassthrough}`), so a restored
`dd128` row could make a dd132 collision at rest, and an overwrite could rewrite root's dd133.
Now its row write (`judgeUsersRow`) asks, inside the rows' transaction, after the row is minted
(birth) or locked `FOR NO KEY UPDATE` (overwrite):

- **§3l, on the FINAL image:** every row of the section is written first; then the claim lock of
  every name ANY row adds (against its own LIVE row's dd132; birth: none) is taken, sorted, across
  the section; then each row is judged by `assertUsernamesFree` (same verdict and error as above)
  against the now-final rows, the claimant excluded. So a consistent archive that SWAPS or MOVES
  names (live 5:X/6:Y → archive 5:Y/6:X) lands, and two rows of ONE archive claiming one name are
  refused (each probe sees the other's uncommitted row in the same transaction). Was (0fe6b7706f,
  same day): judged per row against the half-written section, which refused every such swap.
- **§3j:** a row of root (`dd128/-1`) whose dd133 differs from the live one →
  `record.root_password_write_refused` (403). Not keep-and-restore like the Time Machine's
  whole-record restore: an archived row lands byte-identical or not at all.
- Refused → the rows' transaction rolls back: no row, no TM row, no counter move. (The ontology
  transaction before it may already have committed new definitions — inert and re-runnable, as the
  restore's header states.)

Gate: `test/unit/archive_restore_username_rule_native.test.ts` (U1 birth collision, U2 overwrite
collision judged on the live image, U3 controls land, U4 root password overwrite — run inside an
always-rolled-back outer transaction, root's row and TM read inside it before the rollback, U5 two
lines claiming one fresh name refused (two births; a birth + an overwrite) with a distinct-names
control, and the swap leg that lands; U6 two CONCURRENT restores adding the same two names in
opposite line order, interleave forced by a held claim lock — one lands, the other `resource.conflict`,
never 40P01: red with the sort or the section-wide pre-acquire removed).
