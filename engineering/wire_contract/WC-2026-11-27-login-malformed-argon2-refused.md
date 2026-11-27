# WC-2026-11-27-login-malformed-argon2-refused — a stored `$argon2…` value Bun cannot read is refused as a wrong password, not an internal error

- **Date:** 2026-11-27 (owner ruling LP-Q8 — rulings sheet 2026-11-27; the
  2026-11-21 legacy-password questions).
- **Decision:** owner ruling. DEC-12 gate:
  `test/unit/login_malformed_hash_native.test.ts`; the "ONE meaning" table of
  `test/unit/legacy_password_notice_native.test.ts` carries the shape too.
- **Shape before (TS):** the login verifies only stored dd133 values that start
  `$argon2`, but such a value can still be no hash (a hand-edited row, a cut
  restore): `Bun.password.verify` THREW (`PASSWORD_INVALID_ENCODING`,
  `PASSWORD_UNSUPPORTED_ALGORITHM`, `PASSWORD_WEAK_PARAMETERS`), `login()`
  rejected, and `dd_utils_api` `login` answered `internal.unexpected` (500).
  (PHP: `password_verify` answers false on a malformed hash — a wrong password.)
- **Shape after (TS):** the ambiguous refusal a wrong password gets —
  `auth.login_failed`, `LOGIN_FAILED_MESSAGE`, byte-identical envelope —
  counted against the three throttle dimensions, timing-normalized (one decoy
  Argon2id verify: the throw is instant), with a `deny` activity row
  (`cause: 'Malformed stored password hash'`). On the SERVER, one error line
  names the account by `dd128/<section_id>` and Bun's refusal code — never the
  stored value, never the error message, never the typed password — and the
  fix (reset its password; for root, `bun run root:password`). No session, no
  rehash. The one verify of a stored value is
  `password_hash.ts verifyStoredPassword` (`match | mismatch | malformed`).
- **Not changed:** `storedPasswordState` still calls such a value `argon2` (it is
  no v6 value), so `/health`, the legacy census and the `legacy_passwords`
  panel do not count it; the server line is how an operator finds it. The
  installer's root-drift check (`install/root_pw.ts`) is a separate reader and
  is not touched by this ruling.
- **Reason:** a damaged credential must not turn the login into a server
  error, nor tell an unauthenticated caller anything a wrong password does not.
- **Gate reconciliation:** no parity gate covers a malformed stored hash (the
  frozen store has none); TS-native only.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
