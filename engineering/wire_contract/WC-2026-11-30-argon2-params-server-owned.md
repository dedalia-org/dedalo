# WC-2026-11-30-argon2-params-server-owned — a stored password hash must declare the server's Argon2 parameters; verify cost is bounded

- **Date:** 2026-11-30 (owner ruling D4, RC deep audit `audits/2026-11-29_rc_deep/`
  RCX-025, S1).
- **Decision:** owner ruling D4. DEC-12 gate:
  `test/unit/argon2_cost_bound_native.test.ts` (runtime: verify bound, login,
  save door, replay door, login rehash); `test/unit/password_cost_tripwire.test.ts`
  (the rehash predicate).
- **Shape before (TS):** any `$argon2…` string was a stored hash and passed
  through every write door verbatim (`hashPasswordForStorage`), whatever cost
  its PHC parameters declared; `Bun.password.verify` ran every stored value at
  the cost it declared. dd133 is self-editable, so any account could store
  `$argon2id$v=19$m=65536,t=4000000000,p=1$…` as its own password and hold the
  shared work pool with ~12 anonymous logins (no failure was ever counted: the
  verify never returned). The login rehash was upgrade-only.
  (PHP: `password_hash`/`password_verify` with the same pass-through.)
- **Shape after (TS):** the parameters are the server's (`argon2_params.ts`,
  m=65536, t=3, p=1, argon2id, v=19):
  - **write** — a dd133 value that is an Argon2 hash at any other parameters
    (variant, version, m, t or p) is refused: a save with
    `validation.password_policy`, `details.rule: 'hash_parameters'` (nothing
    stored); a replay (Time Machine restore, bulk revert) with
    `tool.snapshot_credential_unrestorable`. A hash at exactly the policy still
    passes through (import round-trip);
  - **verify** — `verifyStoredPassword`, the one verify of a stored value, never
    hands Bun a value it cannot parse whole or one above
    `ARGON2_VERIFY_CEILING` (m ≤ 131072, t ≤ 8, p ≤ 4): `malformed`, code
    `COST_OUT_OF_BOUND`. The login answers it as WC-2026-11-27-login-malformed-argon2-refused
    does (wrong-password envelope, decoy verify, counted on all three buckets);
    the server line names the code. Two shapes that previously reached Bun's
    own codes (`$argon2id$garbage`, `$argon2`) now answer `COST_OUT_OF_BOUND`;
  - **login rehash** — a bounded hash not at the policy is rewritten at the next
    successful login in EITHER direction (a PHP-era t=4 included).
- **Reason:** the parameters a stored hash declares are a work order the
  anonymous login executes; a caller must not choose them.
- **Gate reconciliation:** no parity gate covers a stored hash's parameters;
  TS-native only. The password hash wire shape (never served) is unchanged.
- **Fixture interaction (DEC-14b):** none — no re-harvest.

- **Addendum 2026-12-22 (WC-2026-12-22-prehashed-password-import-only):** the policy-hash pass-through of the
  *write* bullet holds for the CSV import and the replays only; any other save refuses it
  (`details.rule: 'prehashed'`).
