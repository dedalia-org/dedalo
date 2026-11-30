# WC-2026-11-30-login-decision-binding — a login decides against the state it acts on

- **Date:** 2026-11-30 (RC deep audit `audits/2026-11-29_rc_deep/` RCX-050,
  RCX-286, RCX-289).
- **Decision:** W4 remediation. DEC-12 gate:
  `test/unit/login_decision_binding_native.test.ts`.
- **Shape before (TS):**
  - a login read the account, ran the verify, then inserted a session; a
    revocation (deactivation, password change) committing inside that window
    ended only the sessions that existed — the new one lived the full TTL;
  - the login cost-upgrade rehash rewrote dd133 unconditionally from the
    verified plaintext, reverting a password change that committed meanwhile;
  - a correct password on a deactivated account cleared the throttle buckets
    and was not counted;
  - maintenance mode was checked AFTER the verify: a non-root caller got the
    maintenance message for a right password and the wrong-password message
    otherwise (a password oracle), and the rehash could write.
- **Shape after (TS):**
  - a revocation epoch (session store, bumped by `revokeAccountAccess` before it
    ends sessions); `createSessionAtEpoch` inserts only at the epoch read before
    the account read; on a moved epoch the account is re-read (same id, same
    hash, active) once, else the login answers the wrong-password envelope and
    no session exists;
  - the rehash locks the row and writes only while dd133 still holds the hash
    the login verified;
  - a deactivated account with a correct password is a counted failure on all
    three buckets, same envelope as a wrong password;
  - maintenance is decided before the verify: every non-root caller (right
    password, wrong password, unknown user) gets
    `Server under maintenance. Please try again later.`; no verify-driven write.
- **Reason:** every decision a login takes binds to the state it acts on.
- **Gate reconciliation:** no parity fixture exercises maintenance logins or a
  concurrent revocation; TS-native only.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
