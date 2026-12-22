# WC-2026-12-22-prehashed-password-import-only — a ready-made password hash enters through the CSV import only

- **Date:** 2026-12-22 (security audit SEC7-064; RC re-audit finding G1-R1-security-core-1).
- **Decision:** SEC7-064's plan ("restricting hash pass-through to explicit import/replay doors") with the
  owner ruling D4 of WC-2026-11-30-argon2-params-server-owned. Amends that entry's *write* bullet.
- Code: `src/core/security/password_hash.ts` (`hashPasswordChanges`), `SaveRequest.importsStoredCredential`
  (`save_component.ts`; NOT a wire field), set by `src/core/tools/import_csv_execute.ts` alone.

## Shape before → after

| A dd133-style value that is an Argon2 hash at the server's parameters | WC-2026-11-30 | SEC7-064 as first landed | Now |
|---|---|---|---|
| CSV import (`import_files`) | stored verbatim | refused | stored verbatim |
| any other save | stored verbatim | refused | refused: `validation.password_policy`, `details.rule: 'prehashed'` |
| Time Machine restore, bulk revert | stored verbatim | stored verbatim | stored verbatim |

A hash at any other parameters is refused at every door, as before (`details.rule: 'hash_parameters'`),
and an `$argon2…` value is never hashed as a plaintext.

- **Why:** a caller who may type a password may not plant a hash whose plaintext the policy never saw;
  accounts moved from another installation can only be carried as hashes.
- No frozen fixture saves a password hash; no re-harvest.

## Gates

`argon2_cost_bound_native` (both doors; the census that only the CSV executor sets the option),
`password_hash_on_save`, `import_csv_execute` ("accounts migrated from another installation by CSV").
