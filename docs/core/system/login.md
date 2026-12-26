# login

> See also: [security](security.md) · [component_password](../components/component_password.md) · [Architecture overview](../architecture_overview.md)

The authentication subsystem is Dédalo's entry point: it validates credentials
against the users section and issues a **server-side session** — Argon2id
verification, rotating tokens, a sliding-window throttle and a per-session CSRF
token.

## Role

Authentication lives in **`src/core/security/auth.ts`** (the credential gate) on
top of **`src/core/security/session_store.ts`** (session issuance, storage and
the login throttle). Together they own the **authentication** half of Dédalo's
access control: they turn a username/password into an authenticated
server-side session, and tear that session down on logout.

They are deliberately thin on *what you may do* once you are in: per-element
**authorization** (profiles, projects, integer permissions) lives in
[`permissions.ts`](security.md), which the login path only *touches* to stamp
the admin flag. The split is:

| module | role |
| --- | --- |
| **`security/auth.ts`** | **Authentication** — verify credentials against the shared user records, throttle brute force, open a session, stamp the admin flag. A user record is just a record in the **users section** (`dd128`); `auth.ts` reads its components to authenticate. |
| **`security/session_store.ts`** | **Sessions & throttle** — issue/rotate/expire tokens (bun:sqlite store), mint the per-session CSRF token, keep the sliding-window login-attempt counter. |
| **`security/permissions.ts`** | **Authorization** — given a logged user, resolve the integer permission over any ontology element, the user's projects, and the `isGlobalAdmin` / `isDeveloper` flags. |

!!! warning "The session store holds hashes, not tokens"
    Sessions are rows in a **bun:sqlite** database in the private config
    directory. The cookie (`dedalo_ts_session`) carries a raw random token, and
    only that token's **SHA-256** is stored — so a leaked database file cannot be
    replayed as a live session.

## Responsibilities

- **Authenticate** a username/password pair (`login()` in `auth.ts`), running the
  gate: maintenance-mode gate (refuses all but root) → throttle check → user lookup →
  Argon2id verification → active-account check → session issuance.
- **Throttle** brute-force / credential-stuffing attempts, by
  username and canonical client address (the keys are in
  [Brute-force throttle](#brute-force-throttle-sec-019)), persisted in the sqlite
  store and shared across processes.
- **Build the authenticated session** (`createSession()`): issue a fresh random
  token (session rotation), mint the per-session CSRF token, stamp `userId` /
  `username` / `isGlobalAdmin`.
- **Verify** the current session (`getSession()`) — the dispatcher resolves the
  request cookie to a live session (sliding TTL) on every authenticated call.
- **Log out** (`destroySession()`): delete the session row; the HTTP layer clears
  the cookie.
- **Resolve the login-form context** consumed by the client
  (`buildLoginContext()` in `src/core/api/handlers/login_context.ts`).

## Key concepts

### The session row

A successful login writes a row in the sqlite `sessions` table; the dispatcher
consumes it as a `Session` value:

```ts
interface Session {
    userId: number;          // the user's section_id (root = -1)
    username: string;        // short login name
    isGlobalAdmin: boolean;  // stamped at login (superuser in v0)
    csrfToken: string;       // per-session, constant-time compared
    applicationLang: string | null; // per-session lang override (change_lang)
    dataLang: string | null;         // null ⇒ installation default
    expiresIn?: number;              // seconds left, the lower of the two clocks
    absoluteExpiresIn?: number | null; // seconds left on the cap alone
}
```

The DB stores only the token's SHA-256 (`token_hash` is the primary key), plus
`created_at` / `last_seen`. The session is the single source of truth — there is
no separate token store, and the CSRF token is only ever compared with
`crypto.timingSafeEqual`.

### Two expiry clocks

A session dies at whichever comes first:

| clock | key | default | measured from |
| --- | --- | --- | --- |
| Idle timeout | `SESSION_TTL_SECONDS` | `3600` (1h) | `last_seen`, refreshed by every authenticated request |
| Absolute cap | `SESSION_ABSOLUTE_TTL_SECONDS` | `43200` (12h) | `created_at`, and nothing can postpone it |

`getSession()` enforces both on read, touching `last_seen` (this is what makes
the idle window sliding) and destroying the row when either clock has run out.
`pruneExpiredSessions()` sweeps on **both** as well — a session the reader
rejects but the GC keeps would be a row that never dies.

The idle window alone is not a policy: the client polls in the background, so an
unattended browser renews itself indefinitely. The cap is what actually ends a
working day. Set it to `0` to disable it and keep the idle limit only.

!!! note "Long-running work is not affected"
    Background jobs never re-read the session. A background tool keeps its
    requesting user on the job record (`core/tools/background.ts`) and diffusion
    re-derives the enqueuing principal from `owner_user_id` at run time
    (`diffusion/runner.ts`). A **publication run or a massive import therefore
    survives its owner's logout**, and reattaches to the same user after
    re-login (`listBackgroundJobs` filters by `userId`). A **revocation** is
    another matter: changing the account's password, deactivating or deleting it
    stops its jobs (`core/security/revocation.ts`).

### Expiry as the client sees it

Two mechanisms, in order:

1. **The warning.** The boot payload carries three `page_globals` keys —
   `dedalo_session_ttl_seconds`, `dedalo_session_absolute_expires_in` and
   `dedalo_session_warning_seconds` (`SESSION_WARNING_SECONDS`, default `300`;
   `0` disables). `session_expiry.js` re-arms a local timer from the
   `session_activity` beat that `data_manager` publishes on every authenticated
   response, and warns once the window drops below the threshold. Only the
   *absolute* deadline is sent because it is the only one the client cannot
   re-derive — the idle window restarts on every request.
2. **The recovery.** Once the session is gone, the auth gate answers **401**
   with the envelope v2 refusal `{ ok: false, request_id, error: { code:
   'auth.not_logged', category: 'auth', message, label_key, retryable } }`.
   The client raises the re-login modal in place
   (`render_relogin`), and a queued save or read is retried once, only when
   `error_dispatch.settle_relogin_attempt` reports `'resume'` — the page's own
   user logged back in — so page state survives. Any other identity latches the
   page (`is_page_identity_revoked()`: no transport sends anything but the
   login actions, so not even a keyboard-triggered delete leaves the page) and
   reloads it. `login_successful` is a notification, never an authorisation to resume. `error.message` carries the human text; `error.code` is
   the one machine channel every client branch dispatches on (the `relogin`
   action in `error_policy.js`). The body has no `result`, `msg` or `errors`
   key.

!!! note "A *re*-login, never a second login"
    The modal opens only on a page that booted **logged in**
    (`page_globals.is_logged`). A page loaded logged out is already showing the
    login form, and overlaying a dimmed copy of it on top made the operator
    enter the credentials twice — which is exactly what happened when the
    activity tray read the server from the login screen. Any caller may
    therefore answer `auth.not_logged` pre-auth without duplicating the form.

!!! warning "`auth.not_logged` is load-bearing on both sides"
    The server must emit that exact code at **401**, and the client must be
    able to *receive* it: `data_manager` reads the body of every status once
    and dispatches the resulting `ApiError` on its code — there is no
    401 carve-out to keep. A core code's policy cannot be overridden: a tool
    that registers a softer action for `auth.not_logged` is refused (it throws
    under `SHOW_DEBUG`). The server half is pinned by
    `test/unit/session_not_logged_contract.test.ts`, the client half by
    `test/unit/client_error_contract_tripwire.test.ts`.

Media access is bound to the same clock — see
[media protection](media_protection.md).

### The users section is the credential store

There is no bespoke `users` table. A user is a record in the section `dd128`, and
`auth.ts` authenticates by reading its components straight from `matrix_users`:

| datum | tipo | model | read by |
| --- | --- | --- | --- |
| Login name | `dd132` | `component_input_text` | `findUserByUsername()` |
| Password | `dd133` | `component_password` | `login()` (Argon2id verify) |
| Active account | `dd131` | relation | `login()` (refuses every user but root when it is present and is not *Yes*) |
| Global-admin flag | `dd244` | relation | `resolvePrincipal()` ([security](security.md)) |
| Developer flag | `dd515` | relation | `resolvePrincipal()` |
| Projects (filter master) | `dd170` | `component_filter_master` | `getUserProjects()` |
| Profile select | `dd1725` | relation | `resolveProfileId()` |

User lookup is **not** done through the SQO/search stack. `findUserByUsername()`
issues a direct, parameterised JSONB-containment query against `matrix_users`
(`string->'dd132' @> $3::text::jsonb`, `LIMIT 1`), deliberately without a
`section_id > 0` restriction so the root user (`section_id = -1`) is found. The
value is bound as a parameter (`$3`), never interpolated.

!!! note "root user (`-1`) special cases"
    The super-user (`root`, `section_id = -1`) carries an `$argon2id$` hash, is
    the only account allowed while maintenance mode is set, and is always treated
    as global admin (`resolvePrincipal` short-circuits it to admin+developer).
    The **session row's** `isGlobalAdmin` field is stamped `true` only for `-1`;
    it is informational — per-request authorization identity is resolved fresh
    by `resolvePrincipal(userId)`, which reads the `dd244` admin flag from the
    user record, so flag-based admins are fully recognized regardless of the
    session stamp. Note that root is also the only identity that bypasses the
    permissions matrix; a `dd244` admin resolves per-element levels through
    their profile like any other user (see [security](security.md)).

    **Root's password is not written by the application.** Root's own form
    serves `dd133` of `dd128/-1` read-only (level 1), so root's save or Time
    Machine restore of that field is refused at the level (`perm.denied`); any
    other door that writes it is refused by the record-write chokepoint for every
    caller, root included, with `record.root_password_write_refused` (403,
    nothing written). A Time Machine whole-record restore of root — by root
    only — keeps the stored password and restores the rest. It is
    changed on the server with the operator command `bun run root:password`,
    which also ends root's open sessions — see
    [Changing the root password](../../administration/users_and_permissions.md#changing-the-root-password).
    Four writes are not that door: the operator command, the installer's first set, the
    [v6 password conversion](../../install/migrating_from_v6.md#62-migrate-the-passwords)
    and the login's own re-hash of the same password at a higher cost.

### Argon2id verification

Verification is `verifyStoredPassword(password, hash)`
(`core/security/password_hash.ts`): Argon2id, refusing without running it a stored
hash that declares a cost above the server's ceiling. `auth.ts` refuses any
stored value that does **not** start with `$argon2` — there is no fallback
algorithm and no "try the old scheme" branch.

!!! warning "A v6 account cannot log in until its password is migrated"
    Very old installations stored passwords **reversibly encrypted** rather than
    hashed. Such a value is refused: `auth.ts` denies loudly in the server log
    (naming the account) and ambiguously on the wire.

    These accounts do **not** need to choose a new password. Convert them from
    the command line with `bun run dedalo:migrate-passwords`
    (`scripts/migrate_v6_passwords.ts`), or — when `root` can
    already log in — from **Maintenance → Legacy passwords**, a panel that shows
    how many accounts are affected and, for `root` only, runs the conversion from
    the server. Both
    are the same code (`src/core/security/legacy_password_migration.ts`): it
    decrypts each legacy value once, re-hashes it with Argon2id, and writes the
    hash back. There is no upgrade at the next login: the earlier engine's
    rehash-on-login is retired, because it needs the v6 encryption key inside the
    running server.

    The server tells you when accounts are waiting. At start it counts the
    accounts whose stored password is not Argon2id and logs one warning with the
    number and the command (`[boot] LEGACY PASSWORDS: …`); `/health` then carries
    `"notices": ["legacy_password_accounts"]` — a notice, the probe stays green,
    and it goes within a minute of the migration, without a restart —
    and the refusal of each such login names the command in the server log. See
    [Migrate the passwords](../../install/migrating_from_v6.md#62-migrate-the-passwords).

### Brute-force throttle (SEC-019)

Failed attempts are rows in the sqlite `login_attempts` table, keyed by
`buildThrottleKey('login', username, ip)` = `namespace|pair|username|source`. The
username is lower-cased, and either part longer than 128 characters is replaced by
`#` and its SHA-256; a `\` or `|` inside a part takes a backslash before it.
The source is the client address in canonical form (`throttleSource`,
`src/core/security/throttle_source.ts`): an IPv4 address as its dotted quad (an
IPv4-mapped `::ffff:a.b.c.d` and NAT64 `64:ff9b::a.b.c.d` included, a forwarded
`ip:port` / `[v6]:port` without its port), an IPv6 address as its /64 network
(`v6:h:h:h:h::/64`), so rotating the low bits of one site's allocation cannot mint
a fresh bucket per attempt; any other text verbatim. The account-global
(`buildAccountThrottleKey`) and source-global (`buildSourceThrottleKey`, same
canonical source) keys are the other two dimensions: `namespace|acct|username`
and `namespace|src|source`.

A source-global bucket is keyed on an ADDRESS only (`sourceThrottleKey`). A
request with no address gets a placeholder instead: `local` on the unix socket
without a forwarded hop, `proxy-malformed` when the header is shorter than
`TRUSTED_PROXY_HOPS`, or a hop that is not an address. A placeholder is one
value for every caller it stands for, so a bucket on it would lock every account
at once. Such a caller has no source-global bucket and is bounded by its
per-account buckets only. The same rule holds for the password-recovery request
and verify throttles.
Defaults (env-overridable via `../private/.env`): `LOGIN_MAX_ATTEMPTS` = 10,
`LOGIN_ATTEMPT_WINDOW` = 900s, `LOGIN_LOCKOUT_SECONDS` = 900s. `isThrottled()`
locks the key when that many attempts fall inside one window, for the whole
lockout counted from the attempt that reached the limit; attempts no single window
holds enough of never lock. A locked login
returns the same **ambiguous** failure message *before* touching the user
lookup, so lockout never confirms the account exists.

Every attempt that reaches the user lookup is counted. A login that passes both the
password and the active-account check clears its two account counters
(`clearAttempts()`) and gives its own attempt back to the source counter. Every other
answer keeps the attempt counted: a wrong password, an unknown user, an empty,
malformed or legacy stored password, and also the **right** password of an account
that is not active.

!!! note "Shared across processes, per node"
    The throttle state is a single sqlite file, so every worker on a node shares
    the counter. Behind a multi-node load balancer the state is still per node.

### Maintenance-mode gate

`login()` blocks any non-superuser while the server state `maintenance_mode` is
set, returning an "under maintenance" message. Only `root` (`-1`) passes.

The gate is decided before any throttle bucket is touched: a username that does
not name root's record is refused at once. A refused attempt never reached the
password, so it adds nothing to the three login buckets (account, account and
source, source) and erases nothing from them. It is counted on a bucket of its
own, `login_held|<source>`, with the ceiling `LOGIN_HELD_SOURCE_MAX_ATTEMPTS`
(by default the value of `LOGIN_SOURCE_MAX_ATTEMPTS`). Below that ceiling each
refusal costs one decoy Argon2id verify, whether or not the account exists; at
it, none, so one address cannot queue unlimited verifies on the shared pool.
Callers with no address (see [Brute-force throttle](#brute-force-throttle-sec-019))
share one such bucket, `login_held|no-address`: it refuses no login by itself, so
sharing it locks nobody out, and it bounds their decoy verifies too.
Because the held refusals never fill the real source bucket, staff retrying
behind a shared address cannot lock out root's own login, the one that lifts
maintenance, nor anybody's login after the lift.

The same rule holds for a session that already exists. The API dispatcher refuses
a non-superuser session with `auth.maintenance`, and every route outside the
dispatcher — media and staged-upload files, model weights, the text-area tag
redirect, uploads, the raw record and environment views, the counters, the
hierarchy dump download, the export download and the map tile proxy — reads the
session through one function, `liveSessionFromCookie()`
(`src/core/security/session_gate.ts`), which answers "no session" for it. Such a
route replies as it does to an anonymous caller (a 404). `root` is served
throughout: it is the account that lifts maintenance.

On a protected install the web server serves media itself, from a per-session
marker file, and never asks the engine (see
[Media access protection](media_protection.md)). So maintenance has to reach
those markers too. Turning maintenance on (`setMaintenanceMode()`,
`src/core/security/maintenance_mode.ts`, the one door every switch goes through)
unlinks the marker of every non-root session. The sessions themselves are kept.
While it stays on, the hourly sweep keeps those markers away, and every API
response to such a session clears its media cookie instead of renewing it.
Turning maintenance off lays the markers again, so editors get their media back
without logging in again.

### Every attempt is audited

`login()` appends a `LOG IN` row to the [activity log](logger.md) on **both**
outcomes, and the `quit` action appends a `LOG OUT` row before it destroys the
session. The WHERE tipo is the fixed `dd229`.

A denial records why — `wrong password`, `User does not exist`, `Legacy
(pre-Argon2) password hash`, `Too many failed attempts (throttled)`, `Server
under maintenance`, `Account is not active (dd131)`, `Username held by more than one
account`, `Malformed stored password hash` or `Account revoked during login` — together with the attempted username, under the WHO
`ANONYMOUS_USER_ID` (`-666`), because no principal exists yet.

A **lock** is one row, not one per refused try: the first login a full bucket
refuses writes `Too many failed attempts (throttled): … locked`, naming what is
locked (`account_and_source`, `account` or `source`), and the tries that follow
while the lock lasts write nothing. Otherwise anyone could keep the table growing
by retrying. The maintenance refusals follow the same rule at their own ceiling.
So after a lock row, silence does not mean the attempts stopped.

!!! note "The audit is deliberately more specific than the response"
    The response to a failed login is intentionally **ambiguous** so it never
    reveals whether an account exists. The audit row is not: it is readable only
    by operators through the Activity section, and a trail that cannot
    distinguish "unknown user" from "wrong password" cannot tell a typo from a
    credential-stuffing run. Do not copy a `cause` value into a client response.

## The media-auth cookie

A successful login also arms the **media-auth cookie**. `login()` calls
`issueSessionMediaKey()` (`src/core/media/protection.ts`), which mints THIS
SESSION's media credential, lays its marker file and refreshes the generated
web-server rule files; the value is then stored on the session row and
`src/server.ts` sets it alongside the session cookie. Because it belongs to one
session, logging out revokes it — see
[media protection](media_protection.md).

This is what lets the web server authorize a protected-media read with a single
`stat()`, without calling back into the application. The cookie is arranged
**before** the session is issued, so a failure there cannot leave a logged-in user
whose every media file 404s.

See [Media protection](media_protection.md) for the marker store, the cookie
grammar and the generated rule files.

## The session lifecycle

Authentication is done through the module functions; nothing is instantiated.

```ts
// Authenticate (what the dd_utils_api::login dispatch handler calls)
const outcome = await login(username, password, clientIp);
if (outcome.ok) {
    // outcome.sessionToken is the RAW cookie value; the HTTP layer sets it as
    // `dedalo_ts_session=<token>; HttpOnly; SameSite=Lax; Path=/`
    // outcome.userId is the user's section_id
}
```

The full life cycle: `login()` → `createSession()` (session row + CSRF minted) →
… work (each request `getSession()`-resolves the cookie, sliding the TTL) …→
`destroySession()` (logout). Session **rotation on login** is structural: a fresh
token is always issued, so any pre-login token is superseded (the SEC-004
session-fixation guarantee).

## Public API

Grouped by concern. Functions are exported from `auth.ts` and `session_store.ts`
and verified against the source.

### Authentication (`auth.ts`)

| function | purpose |
| --- | --- |
| `login(username, password, clientIp)` | The credential gate. Runs maintenance-mode gate → throttle → `findUserByUsername()` → Argon2id verify (`verifyStoredPassword`) → active-account check → `createSession()`. Returns `{ ok, message, sessionToken?, userId? }`. Every refusal returns the same ambiguous `LOGIN_FAILED_MESSAGE`, except the maintenance one, which says so. |
| `LOGIN_FAILED_MESSAGE` | The single ambiguous message ("User does not exist or password is invalid") — never reveals whether the account exists. |

### Sessions & throttle (`session_store.ts`)

| function | purpose |
| --- | --- |
| `createSession(userId, username, isGlobalAdmin)` | Insert a session row; return the RAW token (cookie value). Mints a per-session CSRF token; stores only the token's SHA-256. |
| `getSession(rawToken)` | Resolve a raw cookie token to a live `Session` (touching `last_seen`); `null` if unknown or past the TTL (self-expiring). |
| `destroySession(rawToken)` | Delete the session row (logout). |
| `verifyCsrf(session, candidate)` | Constant-time CSRF comparison (`crypto.timingSafeEqual`); `false` on empty/length-mismatch. |
| `setSessionLangs(rawToken, {applicationLang?, dataLang?})` | Persist the user's per-session language choice (the `change_lang` handler). |
| `buildThrottleKey(namespace, username, ip)` | The per-account-and-source throttle key; its format is in [Brute-force throttle](#brute-force-throttle-sec-019). |
| `isThrottled(key)` / `recordFailedAttempt(key)` / `clearAttempts(key)` | The sliding-window throttle: test lockout, record a failure, clear on success. |
| `pruneExpiredSessions()` | Delete sessions idle past the TTL. |
| `SESSION_COOKIE` | The cookie name constant, `dedalo_ts_session`. |

### The pre-auth language cookie (`dedalo_lang`)

The login form has a language selector, but an anonymous caller has no session
row to store the choice in — so before this cookie existed the form snapped back
to the install default on the reload that follows every switch.

`change_lang` is therefore in `NO_LOGIN_ACTIONS`. With a session it writes
`setSessionLangs()` as always; whenever an APPLICATION language is named it also
returns
`ApiResult.setPreauthLangCookie`, which `src/server.ts` emits as `dedalo_lang`
(HttpOnly, SameSite=Lax, Path=/, `Secure` per `SESSION_COOKIE_SECURE`,
`Max-Age` one year — a preference, not a credential). It carries the
**application** language only, so an anonymous call that names only the data
language is refused (`auth.not_logged`) rather than answering OK and storing
nothing.

The cookie is refreshed by **authenticated** changes too, not only by the login
form. It outlives the session and `login()` adopts it, so a cookie that only the
form could move would reinstate itself over every later in-app choice: pick
Català once on the form, set Deutsch from the menu, log out — and the next login
would come back Catalan with no way to undo it.

On a SHARED browser the cookie carries a preference across users: an
application-language change made in the app is inherited by the next person to
log in there, until they change it themselves. Accepted deliberately — the
alternative makes the login form forget the choice again, which is the bug this
exists to fix.

Precedence when dispatch seeds the request language scope is
`session → cookie → install default`: a logged-in user's session row always
wins. The cookie is caller-controlled input, so it is read back through one
door — `allowlistedPreauthLang()` in `src/core/resolve/request_lang.ts` — and
only if it names a language of this install's `DEDALO_APPLICATION_LANGS` map, so
it never reaches a lang-keyed JSONB path unvalidated. `login()` adopts it onto
the fresh session through that same door (re-applying `DEDALO_DATA_LANG_SYNC` by the same rule as `change_lang`: the data language follows only when the cookie's language is also a data language),
so the app opens in the language the form was switched to.

Because the anonymous branch runs before the CSRF gate — the login POST's own
posture — a third-party page can make a browser store a `dedalo_lang`, and
adoption carries it into the victim's next session. Accepted deliberately: the
cookie authorizes nothing, names no record, and the whole effect is labels in the
wrong language until the user picks another. The reasoning is in the divergence
entry.

Divergence entry: `engineering/wire_contract/WC-2026-08-22-preauth-language-cookie.md`.
Gates: `test/unit/change_lang.test.ts`.

### Login-form context (`src/core/api/handlers/login_context.ts`)

| function | purpose |
| --- | --- |
| `buildLoginContext()` | Build the login-form `ddo` (`type:'login', tipo:'dd229', model:'login'`): the ontology children of `dd229` (`login_items`) plus an `info` block (entity, code/build/data/ontology versions). Served pre-auth by the `get_login_context` / `start` handlers so the form renders before any session exists. |

## How it fits with the rest of Dédalo

- **API surface.** Clients never call `auth.ts` directly; they hit the API
  dispatcher (`src/core/api/dispatch.ts`). The `dd_utils_api` registry exposes
  `get_login_context`, `login`, `quit` and `change_lang`; `dd_core_api.start`
  serves the login element context when unauthenticated. The `login` handler maps
  the wire `{username, auth}` to `login(username, auth, clientIp)` and, on
  success, returns the envelope with the fresh session's `csrf_token`, its
  `user_id` and the account's `user_image` — the URL of the user's own image
  (users-section `component_image`, `dd522`), or `null` when the account has
  none, which the login panel shows in its loading circle; the `quit` handler
  calls `destroySession()` and clears the cookie. The client model is the copied
  `core/login/js/login.js`.
- **The dispatch gates.** `dispatchRqo()` runs three gates per request:
  (1) the action must be in the `ACTION_REGISTRY` allowlist; (2) a session is
  required unless the action is in `NO_LOGIN_ACTIONS`: `login`,
  `get_environment`, `start`, `get_login_context`, `change_lang` (the login
  panel's own language selector, see below), the password recovery pair
  `request_password_reset` and `confirm_password_reset`, and the three doors other
  installations ask, `get_server_ready_status`, `get_ontology_update_info` and
  `get_code_update_info`, which refuse unless this installation is an ontology
  server or a code server; (3) CSRF is verified
  (`verifyCsrf`) for every authenticated, non-exempt action — read and count are
  **not** exempt. A CSRF failure (`auth.csrf_failed`) carries the session's
  current token and, beside it, its owner `session_user_id` (every token on the
  wire does). The client's single transparent retry runs only when that owner is
  the page's own user: a session replaced by another user's login (in another
  tab or window) is never adopted — the page latches and reloads, as after a
  refused re-login.
- **Authorization.** `login()` stamps `isGlobalAdmin` into the session;
  [`permissions.ts`](security.md) then decides per-element access.
  `resolvePrincipal(userId)` reads the admin/developer flags back for the current
  user. An unauthenticated request never reaches a permission check — the auth
  gate rejects it first, which is the structural "not logged ⇒ 0".
- **Credentials.** Hashing and the credential lifecycle are owned by
  [`component_password`](../components/component_password.md); verification here
  is `verifyStoredPassword` against the stored Argon2id hash.
- **Media protection.** A successful login arms the media-auth cookie — see
  [Media protection](media_protection.md).

```mermaid
flowchart TB
    JS["client login.js"] -->|"action:'login' {username, auth}"| API["dd_utils_api login handler"]
    API --> L["login() (auth.ts)"]
    L -->|verify| PW["verifyStoredPassword (Argon2id)"]
    L -->|throttle| TH["session_store: isThrottled / recordFailedAttempt"]
    L -->|admin flag| SEC["security (isGlobalAdmin)"]
    L --> CS["createSession() → sqlite sessions row + CSRF"]
    CS -->|raw token| CK["Set-Cookie: dedalo_ts_session=... (HttpOnly, SameSite=Lax)"]
```

**Prose description of the diagram above:** The client posts `action:'login'` to
the `dd_utils_api` login handler, which calls `login()` in `auth.ts`. That runs
the throttle check, verifies the password with `verifyStoredPassword` (Argon2id),
resolves the admin flag, and calls `createSession()` — inserting a row in the
sqlite `sessions` store (with a per-session CSRF token) and returning the raw
token. The HTTP layer sets it as the `HttpOnly; SameSite=Lax` `dedalo_ts_session`
cookie.

## Examples

### Guard an API action

```ts
// The dispatcher's gate 2 already rejected unauthenticated requests, so a
// handler for a non-NO_LOGIN action can rely on context.session being non-null:
const principal = context.principal ?? (await resolvePrincipal(context.session.userId));
```

### Authenticate and open a session

```ts
const outcome = await login('render', plaintext, clientIp);
if (!outcome.ok) {
    // ONE ambiguous refusal on any deny: auth.login_failed's registry message
    // IS LOGIN_FAILED_MESSAGE (non-2xx failure envelope, no account oracle)
    throw new DedaloError('auth.login_failed', { coordinates: { client_ip: clientIp } });
}
// success: ok(true, { requestId, extend: { user_id, user_image, csrf_token, session_user_id } })
// and outcome.sessionToken → the dedalo_ts_session cookie
```

### Log out

```ts
if (context.sessionToken) destroySession(context.sessionToken);
// the HTTP layer clears the cookie:
//   Set-Cookie: dedalo_ts_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0
```

## Related

- [security](security.md) — authorization: profiles, projects, integer
  permissions, `isGlobalAdmin` / `isDeveloper`.
- [component_password](../components/component_password.md) — the credential
  field: Argon2id hashing, masked reads, `verify_password()`.
- [component_security_access](../components/component_security_access.md) — the
  per-profile permission grid resolved after login.
- [Architecture overview](../architecture_overview.md) — the request lifecycle
  and the dispatch gates this login path sits in front of.
