# WC-2026-11-27-root-account-operator — root's password is read-only in its form, changed by an operator CLI; a Time Machine restore of root keeps it

- **Date:** 2026-11-27 (owner rulings S07-Q1, S07-Q6 + TODO-076, S07-Q7 — rulings sheet 2026-11-27).
- **Decision:** owner rulings. DEC-12 gates:
  `test/unit/root_password_write_refusal_native.test.ts` (Q1 + the bypass census),
  `test/unit/root_password_cli_native.test.ts` (Q6),
  `test/unit/root_tm_restore_strip_password_native.test.ts` (Q7).
- **Amends:** `WC-2026-11-21-root-password-write-refused` (its "level unchanged —
  open owner question", its "manual procedure only", its whole-record refusal of a
  Time Machine restore).

## Shape before (TS, 2026-11-21 → 2026-11-26)

1. The context stamp and the write level of `(dd128, dd133)` on root's OWN record
   were 2 (`SELF_EDITABLE_COMPONENTS`): root's form rendered the password editable
   (the server side; `tool_user_admin.js` forced `permissions:1` client-side), and a
   save of it answered `record.root_password_write_refused` (403) from the chokepoint.
2. No in-engine way to change root's password on a live install: the installer's
   setter writes only over an EMPTY password; the documented way was manual SQL,
   which ended no open root session.
3. A Time Machine whole-record restore of `dd128/-1` whose snapshot's `dd133`
   differed from the stored one was refused WHOLE (`record.root_password_write_refused`):
   no field of the snapshot was restored.

## Shape after (TS)

1. **Q1.** `(dd128, dd133)` on root's own record resolves to **1**
   (`permissions.ts ownUserRecordForcedLevel`), for the context stamp and the write
   level alike — the form serves the field read-only. Every other account's own
   `dd133` stays 2; root's `dd452/dd134/dd522/dd1206` stay 2. A CRAFTED save of it by
   root is now refused at the LEVEL by the write door: `perm.denied` (403) — chosen
   over keeping `record.root_password_write_refused` because the level IS the rule
   (one rule, one place); no rendered field sends it, so the `perm.*` client policy
   (page replacement) is only met by a crafted request. The Time Machine COMPONENT
   restore asks level 2 too, so root's `apply_value` of its own `dd133` is also
   `perm.denied` (every other principal is stopped earlier by the non-positive-id
   refusal). The engine doors that ask no level (`saveComponentData`, importers,
   tools) still answer `record.root_password_write_refused`, as does a bare
   whole-record write without `keepRootPassword`.
2. **Q6 / TODO-076.** A new sanctioned writer: the operator CLI
   `bun run root:password` (`scripts/root_password.ts` → `security/root_password_reset.ts`).
   Hidden TTY prompt (twice) or `--stdin`; never argv/env. Policy + Argon2id shared
   with the installer (`install/root_pw.ts hashRootPassword`); written under root's
   row lock on a live / sealed install; after COMMIT every root session ends with its
   media marker, recovery codes drop and root's jobs stop (`revokeAccountAccess(-1)`); one activity row
   — `SAVE`, WHERE `dd133`, `data: {action:'root_password.reset', section_tipo:'dd128',
   section_id:-1, via:'cli', os_user, sessions_ended, jobs_stopped}` — never the password or hash.
   `--end-sessions` ends root's sessions and jobs, and changes no password (`LOG OUT` row on `dd229`,
   `action:'root_sessions.end'`). A revocation that FAILS (`revokeAccountAccess`
   never throws; it now reports `failed: true`) is never read as "no session was
   open": the row carries `revocation_failed: true`, the door throws
   `install.step_failed` and the CLI exits non-zero (a reset's new password is
   already durable; the message says to re-run `--end-sessions`). Manual SQL stays as the fallback when the engine
   cannot run, followed by `--end-sessions`.
3. **Q7.** The whole-record restore of `dd128/-1` answers `ok:true`: every field of the
   snapshot is written EXCEPT `dd133`, which stays byte-identical to the live value
   (read under the row lock in `persistRecordColumns`, `WriteDerivation.keepRootPassword`
   — set only by `restoreSectionRow`). The answer carries a notice:

   ```json
   { "ok": true, "data": true,
     "notices": [{ "code": "record.root_password_kept",
                   "label_key": "error_record_root_password_kept", "retryable": false }] }
   ```

   and the `RECOVER SECTION` activity row carries `kept_keys: ["dd133"]`. A bare
   whole-record write without the flag still answers
   `record.root_password_write_refused`; a component-level `apply_value` of root's
   `dd133` is refused at the level (`perm.denied`, item 1). Only ROOT restores its
   own record: the section restore asks the record target
   (`assertRecordWriteTarget`, the account's own record its one exception) whatever
   it changes, so a non-root caller's restore of `dd128/-1` — even one that changes
   nothing once the password is kept — is `perm.out_of_scope` (403, nothing
   written; it used to reach the write with no gate when no key changed). Restores
   of every other record are unchanged.

## Reason

S07-Q1: an honest UI — a field no door will write is shown read-only, not
editable-then-refused. S07-Q6: shell access to the server is the authority the root
credential stands for; the operator needs a supported way to rotate it on a live
install AND to end the sessions the old credential opened. S07-Q7: a history restore
of root's record must not be lost whole because one field (the credential) may not
be restored.

## Gate reconciliation

No parity fixture writes `dd128/-1` (root is excluded from every read by
`section_id > 0`). **No re-harvest.** Re-pinned: `root_password_write_refusal_native`
(root's human save → `perm.denied`; the CLI door classified `sanctioned` in the
bypass census and driven), `root_user_hidden_tripwire` (root's own password save →
the level refusal). Census rows: `write_obligations_tripwire`,
`tree_cycle_race_native` (raw writer `root_password_reset.ts#writeRootHash`),
`activity_log_native` (opaque emitter), `production_entrypoint_coverage_tripwire`
(`root:` operator prefix).
