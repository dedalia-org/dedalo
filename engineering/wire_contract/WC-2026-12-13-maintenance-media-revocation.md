# WC-2026-12-13-maintenance-media-revocation — maintenance withholds every non-root media credential; the lazy re-key never outlives its row

- **Date:** 2026-12-13 (RC deep audit delta RCY-339, RCY-420, RCY-164; owner ruling E7,
  2026-12-11: under maintenance a non-root user's media cookie is revoked — not re-issued,
  and cleared). Amends `WC-051-session-lifetime-retuned-media-cookie-not` (the re-issue on
  every authenticated response).
- Code: `src/core/security/maintenance_mode.ts` (`setMaintenanceMode`, the one writer of
  `maintenance_mode`), `src/core/security/maintenance_gate.ts` (Gate 2b's rule as a leaf),
  `src/core/security/session_media.ts` (`honouredMediaKeys`, `claimMissingSessionMediaKey`),
  `src/core/security/session_store.ts` (`claimSessionMediaKey`, `sessionMediaKeyOf`),
  `src/core/media/protection.ts` (`MarkerOwnership.withheld`), `src/server.ts`
  (`appendSessionMediaCookie`).

## Shape before

- Turning maintenance on was a bare state write. Inside the engine every non-root session was
  refused, but the web server serves protected media from the per-session marker, and every
  marker stayed: editors kept reading the protected media tree for the whole window.
- Every API response to a live session without a media outcome of its own re-issued
  `dedalo_media_auth` when the browser's value was stale — also on an `auth.maintenance`
  refusal — and, for a session with no key yet, minted one: marker laid, then an
  UNCONDITIONAL `UPDATE sessions SET media_key`. A session revoked while that request was in
  flight got a fresh marker with no row behind it; two first requests of one session minted
  two markers, and logout unlinked only one.

## Shape after

- `setMaintenanceMode(true)` unlinks the marker of every session Gate 2b refuses (all but
  root); rows and keys are kept. While maintenance holds, the hourly reconcile withholds
  them (no grace: the row exists, it is a revocation) and keeps their keys in the issued
  ledger. `setMaintenanceMode(false)` lays them again — no new login.
- A response to a session Gate 2b refuses carries `Set-Cookie: dedalo_media_auth=; …;
  Max-Age=0` when the browser holds the cookie, and never a value; no key is claimed, no
  marker laid. Root is unchanged.
- The lazy re-key claims the key only on a row that exists AND has none
  (`UPDATE … WHERE token_hash = ? AND media_key IS NULL`); a lost claim drops the marker it
  laid and answers the row's own key (a twin's) or none.

Gate: `test/unit/media_session_revocation_native.test.ts` (RCY-164 and RCY-339 / RCY-420 / E7
legs: withheld + re-laid, the sweep under maintenance, the cleared cookie through
`handleRequest`, the check_config door, no other `src/` writer of the flag).

## Addendum 2026-12-13 (review fold) — a credential laid AFTER the flip; a reconcile that fails

Gate 2b was read once per path BEFORE the marker was laid: a login (read before the verify) and
the lazy re-key (read before the claim) racing a flip — the flip's reconcile running before the
marker or the row key existed — answered a live media cookie under maintenance until the hourly
sweep. Both are judged again once the credential exists (`session_media.ts honouredAfterLaying`):
withheld at once (marker dropped, key kept in the row, re-laid when maintenance lifts), no media
cookie on the login answer. The flip writes its state BEFORE it reconciles, so either its
reconcile sees the key or the late read sees the state. And `setMaintenanceMode` no longer throws
when the reconcile fails after the state write (an unwritable media tree): the state stands, the
failure is logged loudly, the hourly sweep retries — a throw only aborted the caller (an update
run's rollback). Gates: `account_revocation_native` "maintenance turned on DURING a login"
(flip inside the session insert → ok, no cookie, no marker; lifting re-lays it);
`media_session_revocation_native` "a re-key that lands after a maintenance flip is withheld"
(root control) and "a reconcile failure … never thrown". Mutants red: no late check (2), login
skips it (1), reconcile un-caught (1).
