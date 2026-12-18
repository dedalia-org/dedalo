# WC-2026-12-13-recovery-email-current-password — a self change of the recovery email proves the current password; any change is an account transition and tells the previous address

- **Date:** 2026-12-13 (RC deep audit delta RCY-160, S3; owner ruling E8, 2026-12-11: a
  dd134 email change needs the current password and is an account transition — revoke
  sessions, send a notice to the OLD address, drop reset rows).
- Code: `src/core/security/recovery_email_change.ts` (`judgeAccountCredentialWrite`,
  `CURRENT_PASSWORD_PROOF_COMPONENTS`), `src/core/security/current_password_proof.ts`
  (`takeCurrentPasswordProof`, `CurrentPasswordProof`), `src/core/security/auth.ts`
  (`proveCurrentPassword`), `src/core/section_record/record_write.ts` (§3m),
  `src/core/security/revocation.ts` (`ACCOUNT_TRANSITION_COMPONENTS` + dd134),
  `src/core/api/dispatch.ts` (`dispatchRqo`), `src/core/concepts/rqo.ts`
  (`current_password`), `src/core/errors/registry.ts`, `client/dedalo/core/common/js/current_password.js`,
  `client/dedalo/core/component_common/js/component_common.js` (`recover_save_error`),
  `client/dedalo/core/common/js/error_policy.js`.

## Shape before

- `dd134` (component_email of `dd128`, the password-recovery address) was one of the
  own-record SELF-EDITABLE components and no account transition. Any live session of user U
  saved `dd128/U dd134` through the ordinary save door: no proof, no session ended, no mail.
  The holder then ran the anonymous password recovery with U's username, received the code,
  and the reset ended every session of U and mailed the "password changed" notice to the new
  (attacker's) address.

## Shape after

- **Wire field.** The RQO accepts an optional top-level `current_password` (string, at most
  1024 characters — `boundedLabel`). `dispatchRqo` removes it from the RQO before anything else
  reads the request (access log, idempotency fingerprint, handlers, error envelope) and hands
  it to the request scope as a holder whose value is private and serializes as
  `"[redacted]"`. It is never persisted, logged or echoed.
- **Proof.** A write that changes `dd134` on the ACTOR's own `dd128` record (the request
  principal's own record — root's own included) is refused unless the request proves the
  account's password: `auth.current_password_required` (new code, category `permission`,
  HTTP 403, not retryable) when absent or wrong; `auth.current_password_throttled` (new
  code, category `limit`, HTTP 429, not retryable) when one of the LOGIN's three throttle
  buckets for the account (per-(username, source), account-global, source-global — namespace
  `login`, the account's stored username) is locked — refused before any verify. The verify
  is the login's Argon2id verify, at a decoy's cost when no Argon2 hash is stored. A wrong
  proof is a counted login failure; a right one gives back only the slots it took. One verify
  per request. Judged at the record-write chokepoint by every entry that can carry the key
  (the key entries, the atomic append, the whole-record write — Time Machine restores
  included); a birth is not asked. A background job never carries a proof.
- **No proof** for an administrator writing ANOTHER account's `dd134`.
- **Transition.** `dd134` joins `ACCOUNT_TRANSITION_COMPONENTS`: after COMMIT the account's
  other sessions end (the acting session is kept when it is the account's own), their media
  markers are unlinked and pending recovery codes are dropped.
- **Notice.** After COMMIT (commit-only lane; inline when no transaction is ambient) the
  PREVIOUS valid address receives `Your Dédalo recovery email was changed` — a body naming no
  address. Not sent when there was no valid previous address, when the stored value after
  COMMIT equals it (case-insensitive), or for a rolled-back write. A mail failure leaves the
  change committed and logs `[recovery_email] change notice for user_id=N failed: <code>`.
- **Client.** `auth.current_password_required` is `silent` in `CORE_POLICY`; the component
  save door opens a current-password dialog and resends the SAME edit once with the field (a
  repeated refusal says the password was not accepted; cancel leaves the edit unsaved). The
  value is not kept on the instance after that request. `auth.current_password_throttled`
  takes the default toast.

## Not changed (owner question)

- `dd133` (password) self change proves nothing either; the ruling names `dd134` only.
  `CURRENT_PASSWORD_PROOF_COMPONENTS` is explicit so adding it is a one-entry decision.

Gates: `test/unit/recovery_email_change_native.test.ts` (A–I),
`test/unit/account_revocation_native.test.ts` (the dd134 transition row),
`test/unit/dd128_write_census_tripwire.test.ts` (the set),
client suite `test_current_password`.

## Addendum 2026-12-13 (review fold) — the proof on the client: never printed, never kept

Two client paths held the password beyond its one send. The SHOW_DEBUG request line
(`data_manager.js debug_redacted`) masked `body.options` only, and the proof is a
TOP-LEVEL RQO field, so a root session (the only one with SHOW_DEBUG, and the one whose
own dd134 change needs root's password) printed it to the console. And the replay
handle of an outcome-unknown save froze the sent bytes, proof included, on the instance,
and a replay sent it again. Now `debug_redacted` masks `current_password` too, and a
call that carried a proof keeps no replay handle (the user saves again and is asked
again). Gate: client `test_current_password` (f) and (g), with a no-proof control.
Both red under the mutant.

Open, by design: this file's threat ("an attacker holding a live session of U") can
still change **dd133** (the password itself) with no proof. dd133 is in
`SELF_EDITABLE_COMPONENTS` and `ACCOUNT_TRANSITION_COMPONENTS` ("acting session kept").
Gating dd134 alone closes the recovery-email route, not the takeover class. That is an
owner question, reported in the C2 hand-over.

## Addendum 2026-12-17 — who may write ANOTHER account's dd134 (RCZ-023)

"No proof for an administrator" described a narrower exemption than the code: any writer with the grant
was exempt. The rule is now stated and enforced: a writer of another account's dd134 proves nothing, and
an account that OUTRANKS the writer (global admin > developer > other) is refused outright
(`perm.denied`) — WC-2026-12-17-account-rank-guard.

## Addendum 2026-12-18 — the refusal is silent at ONE door (RCZ-225)

No wire change; it corrects **Client** above. `auth.current_password_required` takes the
DEFAULT toast in `CORE_POLICY`, like any refusal. Only the component save door, which answers
it by asking for the password, declares it its own (`silent_error`, `component_common`): with
the code silent everywhere, a write refused at any other door (a tool, a bulk write) said
nothing at all. Gate: `test_current_password` (d).
