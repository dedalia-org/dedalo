# WC-2026-12-27-login-says-maintenance — a login held by maintenance answers `auth.maintenance`

- **Date:** 2026-12-27 (RC1 VM check, finding D2).
- **Decision:** none new: WC-2026-11-30-login-decision-binding and WC-2026-12-18-login-held-source-bucket
  already give every non-root login under maintenance the maintenance sentence.
  Code: `src/core/api/handlers/dd_utils_api.ts` (`login`), `src/core/security/auth.ts` (`LoginResult.held`).
- **Shape before:** `login()` returned the maintenance sentence and the handler dropped it: the wire said
  `auth.login_failed`, "User does not exist or password is invalid", to staff with the right password.
- **Shape after:** `{ ok: false, error: { code: 'auth.maintenance' } }`, HTTP 401. Root's name keeps
  `auth.login_failed` when it is refused. The order, the buckets, the decoy verify and the activity row
  are unchanged. The answer is decided before the password is read and is the same for every name but
  root's, so it tells nothing about an account or a password.
- **Client:** none needed: the login form renders the error's label (`error_auth_maintenance`).
- **Fixtures:** no frozen gate logs in under maintenance; no re-harvest.
- **Gate:** `test/unit/maintenance_preauth_doors_native.test.ts` (class: a refusal whose reason the handler drops).
