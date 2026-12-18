# WC-2026-12-18-login-held-source-bucket — a login refused under maintenance is counted on its own source bucket

- **Date:** 2026-12-18 (RC deep audit Phase C2 — Z2, RCZ-102).
- **Decision:** OWNER RULING 2026-12-18 — a separate `login_held` source bucket with its own ceiling, a
  catalog key whose default is the value of `LOGIN_SOURCE_MAX_ATTEMPTS`.
- Code: `src/core/security/auth.ts` (`login`, `namesRootAccount`, `refuseHeldLogin`),
  `src/core/security/session_store.ts` (`LOGIN_HELD_SOURCE_MAX_ATTEMPTS`),
  `src/config/catalog/security.ts` (the key, a computed default).

## Shape before

Under maintenance every login but root's was refused before the verify (RCX-289) and kept its slot on the
real-attempt source bucket `login|<source>` (RCY-042, to bound the decoy verifies). Staff retrying through
a maintenance window behind one address therefore filled `login|<source>`: root's own correct login from
that address — the one that lifts maintenance — was refused as throttled, and after the lift every login
from it stayed refused for `LOGIN_LOCKOUT_SECONDS`.

## Shape after

- **Order:** under maintenance a login whose username does not name root's record (dd128/-1) is refused
  BEFORE any real-attempt bucket is reserved. It touches none of `login|<user>|<source>`,
  `login|<user>`, `login|<source>`: the failures before it stay (RCX-286 review), none is added.
- **Its own bucket:** `login_held|<source>`, ceiling `LOGIN_HELD_SOURCE_MAX_ATTEMPTS` (default: the
  resolved value of `LOGIN_SOURCE_MAX_ATTEMPTS`), inside `LOGIN_ATTEMPT_WINDOW`. Below the ceiling every
  held refusal pays one decoy verify, account or not (no existence tell); at it, none (RCY-042 volume
  bound kept).
- **No address (owner ruling 2026-12-18, second part):** callers with no address (RCY-161: `local`,
  `proxy-malformed`, a non-address hop) share ONE held bucket, `login_held|no-address`, same ceiling.
  RCY-161 keeps them out of the real source buckets (one shared real bucket locked every account); a
  held bucket refuses nothing — it only gates the decoy of a login maintenance already refuses — so
  sharing it locks no real login out, and a no-address held flood's decoy verifies are bounded.
- **One read decides:** under maintenance the username is read ONCE (auth.ts `maintenanceGate`); a name
  that is not root's is held, and root's row is handed to the login as its account. The decision and the
  account the login verifies are the same read, so no window exists in which root's name moves to another
  account between a "root" answer and the login.
- **Root:** a username naming root's record reserves on the real-attempt buckets as before — a wrong
  password, a throttled name, or a root record with no Argon2 hash keeps its slots (a refusal of root's
  name is a real attempt, and keeping the slot is what bounds its decoy verify). A held flood from its
  address never blocks it.
- **Wire:** a non-root login under maintenance answers as before (`Server under maintenance. Please try
  again later.`, one sentence whatever the password or account); the activity row is unchanged. CHANGED:
  a refusal of ROOT's name under maintenance (wrong password — already so —, a throttled name, a root
  record with no Argon2 hash) answers the ordinary ambiguous login failure (`LOGIN_FAILED_MESSAGE`), not
  the maintenance sentence: it is a real attempt at root's account, answered as one. No new oracle: root's
  name was already told apart under maintenance by its wrong-password answer. New key, no new code.
- **Fixtures:** no frozen gate logs in under maintenance; no re-harvest.

## Gates

`test/unit/login_decision_binding_native.test.ts` — RCZ-102: `LOGIN_SOURCE_MAX_ATTEMPTS` held correct
logins from A, then root's correct login from A opens a session, then after the lift staff's correct login
from A succeeds; no held refusal touches a real-attempt bucket; a held flood locks `login_held` and spends
no verify past it; root's wrong password and a root name with no Argon2 hash keep their real-bucket slots, the latter answering `LOGIN_FAILED_MESSAGE`; the default is computed from `LOGIN_SOURCE_MAX_ATTEMPTS` (mutation-checked).
`test/unit/source_bucket_no_address_native.test.ts` — a held flood from token callers is bounded on the one
shared bucket; with it full, a token caller's correct login after the lift still opens (mutation-checked).
