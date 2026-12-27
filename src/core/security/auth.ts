/**
 * Authentication — login against the SHARED user records (matrix_users,
 * section dd128) with Argon2id verification, new-native session issuance
 * (spec §7.2; session mechanics in session_store.ts).
 *
 * User data contract (verified on the live DB):
 *   matrix_users.string = { "dd132":[{value: username}], "dd133":[{value: password_hash}], … }
 *   root user is section_id -1 and carries an $argon2id$ hash.
 *
 * Guarantees carried over from PHP login (class.login.php):
 * - Argon2id verify (Bun.password — native, same algorithm);
 * - sliding-window brute-force throttle, reset on success;
 * - ambiguous failure message + no user-existence disclosure;
 * - session rotation on login (a fresh token is always issued);
 * - the dd131 'Active account' refusal (2026-08-28, SEC-07) — ONE measured divergence
 *   from the frozen PHP (a MISSING datum logs in; PHP refused it) plus the root
 *   exemption, which is PARITY (class.login.php:1086 returns true for section_id -1).
 *   Both are argued in full at `isRefusedForInactivity` and at the root branch in
 *   `login()`, and recorded as
 *   `engineering/wire_contract/WC-2026-08-28-login-active-account.md`.
 *
 * REFUSED, loudly (never silently): a stored password that is not Argon2id —
 * above all v6's reversible AES values, still present on an account nobody
 * migrated. Login never verifies one: that needs the v6 key material
 * (DEDALO_INFORMATION / DEDALO_INFO_KEY), which v7 deliberately does not carry,
 * and the PHP engine's rehash-on-next-login is RETIRED
 * (engineering/wire_contract/WC-2026-11-19-legacy-aes-lazy-rehash-retired.md).
 * The operator runs `bun run dedalo:migrate-passwords` once
 * (scripts/migrate_v6_passwords.ts); the boot counts the accounts still waiting
 * (legacy_password_migration.ts countLegacyPasswordAccounts → update/boot_state.ts).
 * WHAT a legacy value is has one definition, shared with that count and the
 * conversion door: password_hash.ts storedPasswordState. SAML is Phase 5
 * continuation.
 */

import { config } from '../../config/config.ts';
import { isJsonbStorableText } from '../db/json_codec.ts';
import { sql } from '../db/postgres.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { ARGON2_OPTIONS, needsPasswordRehash } from './argon2_params.ts';
import { MIGRATE_PASSWORDS_COMMAND } from './legacy_password_command.ts';
import {
	isArgon2Hash,
	type StoredPasswordCheck,
	storedPasswordState,
	verifyStoredPassword,
} from './password_hash.ts';
import { resolvePrincipal } from './permissions.ts';
import { LOGIN_COST_UPGRADE_SCOPE, runWithoutAccountRevocation } from './revocation_scope.ts';
import { endUserSessions } from './session_media.ts';
import {
	buildAccountThrottleKey,
	buildThrottleKey,
	claimLockNotices,
	clearAttempts,
	createSessionAtEpoch,
	currentRevocationEpoch,
	LOGIN_ACCOUNT_MAX_ATTEMPTS,
	LOGIN_HELD_NO_ADDRESS_KEY,
	LOGIN_HELD_SOURCE_MAX_ATTEMPTS,
	LOGIN_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	releaseAttempt,
	reserveAttempts,
	sourceThrottleKey,
} from './session_store.ts';

const USERS_SECTION_TIPO = 'dd128';
const USERNAME_COMPONENT = 'dd132';
const PASSWORD_COMPONENT = 'dd133';
/**
 * component_radio_button dd131, 'Active account'. Its first locator points at the
 * yes/no list dd64: entry 1 = 'Yes'/'Sí', entry 2 = 'No' (read out of
 * `matrix_dd.string.dd62` on the suite DB — this is the fact the whole rule hangs on,
 * so it was measured, not assumed).
 */
const ACTIVE_ACCOUNT_COMPONENT = 'dd131';
/** dd64 list entry that means ACTIVE. Anything else present is a refusal. */
const ACTIVE_ACCOUNT_YES_ID = 1;

/**
 * The WHERE tipo every login/logout activity row carries (PHP
 * login::get_login_tipo — "fixed because never changes").
 */
export const LOGIN_ACTIVITY_TIPO = 'dd229';

/**
 * Append the 'LOG IN' activity row (dd42 code 1). PHP logs BOTH outcomes —
 * a denied attempt is the security-relevant one, and it carries the attempted
 * username so an operator can see who is being probed.
 *
 * The actor is ANONYMOUS_USER_ID on every failure, including a wrong password
 * for a real account: PHP passes logged_user_id(), and nobody is logged in yet
 * at that point. The username lives in the payload instead.
 *
 * DIVERGENCE (recorded): PHP's success payload also carries `browser`
 * ($_SERVER['HTTP_USER_AGENT']) and `DB-backup`. The TS request path does not
 * carry a user-agent at all, so we omit both rather than fake them.
 */
async function logLoginActivity(
	outcome: 'allow' | 'deny',
	cause: string,
	username: string,
	clientIp: string,
	userId?: number,
): Promise<void> {
	const { logActivity, hostFromClientIp, ANONYMOUS_USER_ID } = await import(
		'../api/handlers/activity_log.ts'
	);
	const actor = userId ?? ANONYMOUS_USER_ID;
	await logActivity({
		what: 'LOG IN',
		tipo: LOGIN_ACTIVITY_TIPO,
		userId: actor,
		host: hostFromClientIp(clientIp),
		data: {
			// THE UNTRUSTED STRING IS STORED ONCE (audit 2026-08-26 SEC-21;
			// WC-2026-09-05-preauth-intake-bounds). It used to appear in `msg` AND
			// in `username`, so every denial — including a THROTTLED one, which by
			// definition refuses the login and used to pay the storage anyway —
			// wrote the caller's own bytes to the audit trail twice over. `username`
			// is the field that MEANS it; the sentence now says what happened.
			msg:
				outcome === 'allow'
					? `User ${actor} is logged. Hello ${username}`
					: `Denied login. ${cause}`,
			result: outcome,
			cause,
			username,
		},
	});
}

/**
 * Rewrite one user's stored password at the CURRENT cost, after they proved they know it —
 * when, and only when, the stored cost is below target.
 *
 * Through `saveComponentData` — the one write door — so the row lock, the Argon2 hashing
 * gate and the TM audit row all apply exactly as they do to any other password change.
 * The plaintext is handed over, not a hash: hashing is that door's job (`password_hash`),
 * and duplicating it here would be a second place where the cost is decided.
 *
 * Best-effort by construction. It runs off the login's critical path and swallows its own
 * failures: a full disk or a locked row must not turn a correct password into a failed
 * login. The account simply keeps its old hash and is retried at the next login.
 */
async function rehashStoredPassword(
	userId: number,
	storedHash: string,
	plaintext: string,
): Promise<void> {
	// The PREDICATE lives here, not at the call site: login is already the most
	// branch-dense function in this module, and "should this be upgraded" is this
	// function's own question, not a decision its caller has to carry.
	if (!needsPasswordRehash(storedHash)) return;
	try {
		const { withTransaction } = await import('../db/postgres.ts');
		await withTransaction(() => rewriteIfUnchanged(userId, storedHash, plaintext));
	} catch (error) {
		reportDegraded('auth', 'password_rehash_failed', error);
	}
}

/**
 * The rehash write, CONDITIONAL (RCX-286): the row is locked (FOR NO KEY UPDATE) and
 * rewritten only while dd133 still holds the very hash this login verified. A
 * password change that committed during the verify — an admin's, the user's
 * own, `bun run root:password` — is never reverted to the old password (with
 * its revocation suppressed, as this write's is).
 */
async function rewriteIfUnchanged(
	userId: number,
	verifiedHash: string,
	plaintext: string,
): Promise<void> {
	const rows = (await sql.unsafe(
		`SELECT string->$2->0->>'value' AS hash FROM matrix_users
		  WHERE section_tipo = $1 AND section_id = $3 FOR NO KEY UPDATE`,
		[USERS_SECTION_TIPO, PASSWORD_COMPONENT, userId],
	)) as { hash: string | null }[];
	if (rows[0]?.hash !== verifiedHash) return;
	{
		const { saveComponentData } = await import('../section/record/save_component.ts');
		// NOT AN ACCOUNT TRANSITION (P1-4). A dd133 write fires the revocation seam,
		// which ends every session of the account — and this rewrite carries the SAME
		// plaintext the user proved they knew a millisecond ago, right after the login
		// minted its session. Unsuppressed it would end that session (and bump the
		// revocation epoch): a correct password that sometimes does not log you in. ALS-scoped, so the suppression is
		// request-local and cannot bleed into a concurrent, genuine password change.
		const result = await runWithoutAccountRevocation(LOGIN_COST_UPGRADE_SCOPE, () =>
			saveComponentData({
				componentTipo: PASSWORD_COMPONENT,
				sectionTipo: USERS_SECTION_TIPO,
				sectionId: userId,
				lang: 'lg-nolan',
				changedData: [
					{ action: 'set_data', value: [{ id: 1, value: plaintext, lang: 'lg-nolan' }] },
				],
				userId,
			}),
		);
		if (!result.ok) {
			console.error(
				`[auth] password cost upgrade failed for user_id=${String(userId)}: ${result.message}`,
			);
		}
	}
}

/** Ambiguous by design — never reveals whether the user exists. */
export const LOGIN_FAILED_MESSAGE = 'User does not exist or password is invalid';

/**
 * Memoized Argon2id decoy hash (AUTHZ-03). Login previously returned FAST on the
 * no-user / legacy-hash paths (no crypto) but spent an Argon2id verify for an
 * existing user — a measurable timing side-channel that enumerates usernames
 * despite the ambiguous message. We run a real verify against this decoy on the
 * failure paths so every login costs ~one Argon2id regardless of whether the
 * account exists. (Online guessing rate is bounded by the two-dimension throttle,
 * which already exceeds PHP's per-connection sleep — so no fixed sleep is added.)
 *
 * COST-MATCHED, deliberately: it is built from ARGON2_OPTIONS like every other hash,
 * because `Bun.password.verify` costs what the STORED hash declares. If the decoy were
 * cheaper or dearer than a real one, the failure path would be distinguishable again by
 * exactly the difference.
 *
 * KNOWN, BOUNDED, SELF-CLOSING WINDOW (2026-08-24): raising t=2 → t=3 means an account
 * that has not logged in since the upgrade still verifies at the OLD cost, ~25 ms below
 * this decoy — a weak residual signal that such an account exists. It is far below the
 * ~70 ms-vs-0 ms gap AUTHZ-03 closed, it is bounded by the same throttle, and it closes
 * per account at that account's next login (the rehash above). Recorded rather than
 * papered over; pinning the decoy to the old cost instead would simply invert the sign
 * of the same signal for every already-upgraded account.
 */
let decoyHashPromise: Promise<string> | null = null;
function decoyHash(): Promise<string> {
	if (decoyHashPromise === null) {
		decoyHashPromise = Bun.password.hash(crypto.randomUUID(), ARGON2_OPTIONS);
	}
	return decoyHashPromise;
}
/** Spend one Argon2id verify against the decoy to normalize failure-path timing.
 * Exported for security/password_reset.ts, which applies the same AUTHZ-03
 * posture to its anti-enumeration no-op paths (in place of PHP's sleep(2)). */
export async function normalizeTiming(password: string): Promise<void> {
	try {
		await Bun.password.verify(password, await decoyHash());
	} catch {
		// swallow:cleanup decoy verify failure must not alter timing or login outcome
	}
}

export interface LoginResult {
	ok: boolean;
	message: string;
	/**
	 * The refusal is the maintenance hold, decided before the password was read: the
	 * handler answers `auth.maintenance`, never `auth.login_failed`. It says nothing
	 * about the account — every name but root's gets it.
	 */
	held?: true;
	/** Raw session token (cookie value) on success. */
	sessionToken?: string;
	userId?: number;
	/**
	 * The 128-hex media-auth cookie value (Rule A — core/media/protection.ts). Present
	 * only when media protection is enabled; absent means the mode is false and no media
	 * cookie should be set.
	 */
	mediaAuthCookieValue?: string;
}

/**
 * How the account's dd131 'Active account' flag reads, for the ONE row login resolved.
 *
 *  'active'   — the datum is present and points at dd64/1.
 *  'inactive' — the datum is present and points at anything else (dd64/2 = 'No').
 *  'missing'  — no dd131 datum at all, or an empty array. See the rule at the gate.
 */
export type ActiveAccountState = 'active' | 'inactive' | 'missing';

/** The root user record (dd128/-1): the install's recovery identity. */
const ROOT_USER_SECTION_ID = -1;

/** The ONE row a username resolves to, as login reads it. */
interface UsernameHolder {
	section_id: number;
	/** The stored dd133 value AS STORED — a text in real data, but nothing here assumes it. */
	passwordHash: unknown;
	activeAccount: ActiveAccountState;
}

/**
 * Find the user row holding an exact username (jsonb containment — indexed,
 * parameterized): `null` when none, `{ ambiguous }` when MORE THAN ONE record
 * holds it (RCD-19, WC-2026-11-28-user-duplicate-identity).
 *
 * A username names ONE account. Every engine write refuses a colliding dd132
 * (record_write §3l, section_record/username_rule.ts,
 * WC-2026-11-28-username-unique-on-save — and the archive restore's verbatim
 * row write, which asks the same rule: archive/restore.ts), but a collision can still exist at
 * rest from OUTSIDE the engine (a PHP-era install, a hand edit in SQL), and a
 * lookup that took "the first" row would let a deactivated
 * account's name be answered by another record holding it. So the lookup reads
 * up to TWO rows and login FAILS CLOSED on two — the password-recovery
 * resolution (password_reset.ts) refuses the same situation. ONE exception:
 * a collision with ROOT resolves to root ({@link announceRootUsernameCollision}).
 *
 * `relation` is read in the SAME select as `string`, deliberately: a SECOND
 * lookup for the flag could check one row's flag and verify another's hash.
 */
async function findUserByUsername(
	username: string,
): Promise<UsernameHolder | { ambiguous: number[] } | null> {
	// RCY-416: no stored username holds text jsonb cannot hold — no such user (the
	// unknown-user path: decoy, throttle, the ambiguous answer), never the probe's 500
	if (!isJsonbStorableText(username)) return null;
	const rows = (await sql.unsafe(
		`SELECT section_id, string, relation FROM matrix_users
		 WHERE section_tipo = $1
		   AND string->$2 @> $3::text::jsonb
		 ORDER BY section_id
		 LIMIT 2`,
		[USERS_SECTION_TIPO, USERNAME_COMPONENT, JSON.stringify([{ value: username }])],
	)) as {
		section_id: number;
		string: Record<string, { value?: unknown }[]> | null;
		relation: Record<string, { section_id?: unknown }[] | undefined> | null;
	}[];
	const row = rows[0];
	if (row === undefined) return null;
	if (rows.length > 1) {
		if (row.section_id !== ROOT_USER_SECTION_ID)
			return { ambiguous: rows.map((holder) => holder.section_id) };
		announceRootUsernameCollision(username, rows[1]?.section_id);
	}
	return {
		section_id: row.section_id,
		passwordHash: row.string?.[PASSWORD_COMPONENT]?.[0]?.value ?? null,
		activeAccount: readActiveAccountState(row.relation?.[ACTIVE_ACCOUNT_COMPONENT]),
	};
}

/**
 * ROOT'S NAME IS NEVER AMBIGUOUS (RCD-19 review). Since record_write §3l
 * (username_rule.ts) no engine write — the archive restore included
 * (archive/restore.ts) — can give another record root's username,
 * but a collision already at rest (PHP-era data, a hand edit in SQL) would,
 * fail-closed, lock root out with no in-engine recovery (the same reason root
 * is exempt from dd131). No door births root's record (non-positive
 * section_id) and none changes its password (§3j, root_password_guard.ts — the
 * archive restore refuses it too), so the name is root's:
 * root (first by ORDER BY section_id) answers, the other holder does not, and
 * the server says so. The other holder cannot use the name: login verifies
 * ROOT's hash. Every other collision still fails closed.
 */
function announceRootUsernameCollision(username: string, otherId: number | undefined): void {
	console.error(
		`auth: username '${username}' of the ROOT account (dd128/-1) is also held by dd128/${String(otherId)} — root keeps it and logs in; that record cannot log in by this name. Give it its own username.`,
	);
}

/**
 * Refuse a username MORE THAN ONE record holds (RCD-19): the same ambiguous
 * sentence at the same cost, counted against the throttle — and LOUD on the
 * server, naming the holders by id (the first two) so an operator can give
 * each its own name. Never the stored values.
 */
async function refuseAmbiguousUsername(
	holderIds: number[],
	attempt: { username: string; password: string; clientIp: string },
): Promise<{ user: null; refusal: LoginResult }> {
	await normalizeTiming(attempt.password);
	const holders = holderIds.map((id) => `dd128/${String(id)}`).join(', ');
	console.error(
		`auth: username '${attempt.username}' is held by more than one account (${holders}) and cannot log in — give each account its own username.`,
	);
	await logLoginActivity(
		'deny',
		'Username held by more than one account',
		attempt.username,
		attempt.clientIp,
	);
	return { user: null, refusal: { ok: false, message: LOGIN_FAILED_MESSAGE } };
}

/**
 * THE dd131 STATE OF ONE ACCOUNT, BY ID — for the surfaces that hold a user id rather
 * than a username, and that outlive a single request.
 *
 * `login()` reads this state on the way in, which is enough for a session-bearing door:
 * ending the account's sessions is what makes a deactivation take effect there. It is
 * NOT enough for a process that resolves an identity once and keeps serving under it —
 * the MCP stdio server is exactly that — because such a process holds no session for a
 * revocation to end. Those surfaces re-ask, per call, here.
 *
 * `'absent'` means no such dd128 record: a DELETED account, which every caller must
 * treat at least as strictly as `'inactive'`.
 */
export async function readAccountStateById(userId: number): Promise<ActiveAccountState | 'absent'> {
	const rows = (await sql.unsafe(
		`SELECT relation FROM matrix_users WHERE section_tipo = $1 AND section_id = $2 LIMIT 1`,
		[USERS_SECTION_TIPO, userId],
	)) as { relation: Record<string, { section_id?: unknown }[] | undefined> | null }[];
	const row = rows[0];
	if (row === undefined) return 'absent';
	return readActiveAccountState(row.relation?.[ACTIVE_ACCOUNT_COMPONENT]);
}

/**
 * The dd131 locator -> {missing|active|inactive}. KEPT UNION on section_id
 * (WC-2026-08-10-section-id-int-canonical): an unswept install stores the locator
 * target as the string '1'.
 */
function readActiveAccountState(
	activeItems: { section_id?: unknown }[] | undefined,
): ActiveAccountState {
	const first = Array.isArray(activeItems) ? activeItems[0] : undefined;
	if (first === undefined || first === null) return 'missing';
	return Number(first.section_id) === ACTIVE_ACCOUNT_YES_ID ? 'active' : 'inactive';
}

/**
 * MISSING dd131 IS TREATED AS ACTIVE, AND THAT IS A MEASURED DECISION — not laziness.
 *
 * The frozen PHP refused a missing datum too (class.login.php:1102-1104 —
 * `empty($active_account_data)` returns false), and copying it looks like the safe move. It is not: it is a
 * total lockout generator for every account this engine has created since the cutover.
 * The shipped `dd131` ontology node carries no `properties.dato_default`,
 * `record_defaults.ts` seeds only `dato_default`, the client radio has no preselect,
 * dd131 is not `mandatory`, and NOTHING in `src/` writes dd131 — so every user created
 * through the TS engine is born with the datum ABSENT. "Missing = inactive" would lock
 * out zero existing records and every future one, silently, with no message explaining
 * why. A login outage in a museum is not a smaller harm than a stale session.
 *
 * MEASURED 2026-08-28, three corpora, read-only: suite DB `dedalo_v7_mht_test` 1 dd128
 * record (root, dd131 = Yes); the shipped install seed exactly one user (root, dd131 =
 * Yes); the live install `dedalo_v7_mht` 24 records — 8 Yes, 16 No, **0 absent, 0
 * empty**; the pinned monedaiberica snapshot 75 records — 37 Yes, 38 No, **0 absent, 0
 * empty**. So the PRESENT-and-No half revokes 54 already-intended deactivations across
 * the two installs and locks out **zero accounts that can log in today** (none of those
 * 54 carries an Argon2 hash, and `auth.ts` already refuses a non-Argon2 hash). The
 * MISSING half would have locked out zero existing records — and every one created since.
 *
 * The safe order, of which this ships steps 1 and 4a (the rest are OPEN, and each is a
 * file outside this change's scope):
 *   1. refuse a PRESENT dd131 pointing anywhere but dd64/1  ← SHIPPED HERE
 *   2. give the shipped dd131 ontology node `properties.dato_default` = dd64/1, so a
 *      created user is born Active through the one chokepoint (record_defaults.ts) —
 *      covering every door at once  ← OPEN (install seed + ontology)
 *   3. a one-shot boot migration stamping dd131 = Yes on every dd128 record with
 *      section_id > 0 and no dd131 datum, logging the count and the usernames  ← OPEN
 *   4a. name every missing datum LOUDLY at login  ← SHIPPED HERE
 *   4b. only after 2 and 3, treat missing as inactive  ← OPEN, and it must not ship
 *       before them.
 * Recorded as `engineering/wire_contract/WC-2026-08-28-login-active-account.md`.
 */
function isRefusedForInactivity(state: ActiveAccountState): boolean {
	return state === 'inactive';
}

/**
 * Once-per-process census of dd128 records with no dd131 datum — the population step 3
 * above has to stamp, and the number step 4b would lock out. Fired the first time a
 * login meets a missing datum, so an install that has none never pays for the query.
 */
let missingActiveAccountCensusDone = false;
function warnMissingActiveAccountDatum(username: string, userId: number): void {
	console.error(
		`auth: user '${username}' (user_id=${String(userId)}) has NO dd131 'Active account' datum. Login is ALLOWED — treating a missing datum as inactive would lock out every account this engine has created (the shipped dd131 node has no dato_default). Stamp dd131 = Yes on this record; see engineering/wire_contract/WC-2026-08-28-login-active-account.md.`,
	);
	if (missingActiveAccountCensusDone) return;
	missingActiveAccountCensusDone = true;
	void (async () => {
		try {
			const rows = (await sql.unsafe(
				`SELECT count(*) AS absent FROM matrix_users
				 WHERE section_tipo = $1
				   AND section_id > 0
				   AND (NOT (relation ? $2) OR jsonb_array_length(coalesce(relation->$2, '[]'::jsonb)) = 0)`,
				[USERS_SECTION_TIPO, ACTIVE_ACCOUNT_COMPONENT],
			)) as { absent: number | string }[];
			console.error(
				`auth: ${String(rows[0]?.absent ?? '?')} user record(s) on this installation carry no dd131 'Active account' datum. They are not UN-deactivatable — an operator deactivates one by CREATING the datum as No, and the refusal then applies immediately like any other — but the flag cannot be flipped on a form field that renders empty, so in practice nobody discovers the control. Stamp them Yes and the deactivation path becomes a one-click flip.`,
			);
		} catch (error) {
			reportDegraded('auth', 'active_account_census_failed', error);
		}
	})();
}

/** The three login throttle dimensions (see `login`), named as the audit row names a lock. */
function loginBuckets(keys: { throttleKey: string; accountKey: string; sourceKey: string | null }) {
	return [
		{ name: 'account_and_source', key: keys.throttleKey, max: LOGIN_MAX_ATTEMPTS },
		{ name: 'account', key: keys.accountKey, max: LOGIN_ACCOUNT_MAX_ATTEMPTS },
		{ name: 'source', key: keys.sourceKey, max: LOGIN_SOURCE_MAX_ATTEMPTS },
	] as const;
}

/**
 * The audit row of a login a lock refused: ONE per bucket and lock, at its first refusal
 * (RDA-138) — a flood of refused retries writes no more (SEC7-066), and an administrator
 * reading Activity sees that a lock began and on what.
 */
async function logLoginLock(
	buckets: ReturnType<typeof loginBuckets>,
	username: string,
	clientIp: string,
): Promise<void> {
	const locked = claimLockNotices(buckets);
	if (locked.length === 0) return;
	await logLoginActivity(
		'deny',
		`Too many failed attempts (throttled): ${locked.join(', ')} locked`,
		username,
		clientIp,
	);
}

/**
 * Give a reserved login attempt back: the (username, source) and account buckets
 * unlock (PHP: a successful login clears them); the source-global bucket returns
 * the one slot this attempt took.
 */
function releaseLoginAttempt(
	throttleKey: string,
	accountKey: string,
	sourceKey: string | null,
): void {
	clearAttempts(throttleKey);
	clearAttempts(accountKey);
	releaseAttempt(sourceKey);
}

/**
 * Give back ONLY the slot this attempt reserved on the two ACCOUNT buckets (RCX-286
 * review): never `clearAttempts` — clearing on a request that delivered nothing let
 * any anonymous caller reset any account's lockout. The SOURCE slot is the caller's
 * to decide (a proven current password returns it). A held login (RCZ-102) never
 * reserves on any of them — refuseHeldLogin counts it on `login_held|<source>`.
 */
function returnAccountSlots(throttleKey: string, accountKey: string): void {
	releaseAttempt(throttleKey);
	releaseAttempt(accountKey);
}

/**
 * EVERY REFUSAL THAT PRECEDES THE PASSWORD VERIFY, in one place: the throttle
 * dimensions, the unknown account, a username more than one record holds (RCD-19),
 * and the legacy pre-Argon2 hash.
 *
 * Extracted from `login()` for readability and to keep that function under the
 * complexity ratchet, NOT to change it: the order, the ambiguous message, the activity
 * rows and — critically — the AUTHZ-03 timing normalization on both non-verifying paths
 * are byte-for-byte what they were. A caller must treat `user === null` as "return the
 * refusal verbatim"; there is no third outcome.
 */
async function resolveLoginCandidate(request: {
	username: string;
	password: string;
	clientIp: string;
	throttleKey: string;
	accountKey: string;
	sourceKey: string | null;
	/** Root's row, already read by the maintenance gate (absent: read here). */
	rootLookup?: UsernameLookup;
}): Promise<
	| { user: null; refusal: LoginResult; reserved: boolean }
	| {
			user: { section_id: number; passwordHash: string; activeAccount: ActiveAccountState };
			reserved: true;
	  }
> {
	const { username, password, clientIp, throttleKey, accountKey, sourceKey } = request;
	const refusal = {
		user: null,
		refusal: { ok: false, message: LOGIN_FAILED_MESSAGE },
		reserved: true,
	} as const;

	// RESERVE BEFORE VERIFY (RC deep RCX-132): the attempt is counted on all three
	// buckets in ONE synchronous step, before any await — a concurrent burst can no
	// longer pass the check en masse while the first verify is still running. Every
	// refusal below keeps it (it was a failed attempt); a successful login gives it
	// back (releaseLoginAttempt).
	const buckets = loginBuckets({ throttleKey, accountKey, sourceKey });
	if (!reserveAttempts(buckets)) {
		// Same ambiguous message: lockout must not confirm the account exists.
		await logLoginLock(buckets, username, clientIp);
		return { ...refusal, reserved: false };
	}

	const found = await loginLookup(username, request.rootLookup);
	if (found !== null && 'ambiguous' in found) {
		return {
			...(await refuseAmbiguousUsername(found.ambiguous, { username, password, clientIp })),
			reserved: true,
		};
	}
	const user = found;
	// ONE definition of none / argon2 / legacy (password_hash.ts) — the same the
	// /health count and the conversion door read.
	const stored = user === null ? 'none' : storedPasswordState(user.passwordHash);
	if (user === null || stored === 'none') {
		await normalizeTiming(password); // AUTHZ-03: match the existing-user Argon2id cost
		await logLoginActivity('deny', 'User does not exist', username, clientIp);
		return refusal;
	}

	if (!isArgon2Hash(user.passwordHash)) {
		// A v6 password value — refused (see module header). Deny loudly in the
		// server log, naming the fix; ambiguously on the wire.
		console.error(
			`auth: user '${username}' still has a legacy (pre-Argon2) password value and cannot log in — run \`${MIGRATE_PASSWORDS_COMMAND}\` against this database (docs/install/migrating_from_v6.md, "Migrate the passwords").`,
		);
		await normalizeTiming(password); // AUTHZ-03: no fast-path timing tell
		await logLoginActivity('deny', 'Legacy (pre-Argon2) password hash', username, clientIp);
		return refusal;
	}

	return { user: { ...user, passwordHash: user.passwordHash }, reserved: true };
}

/**
 * SHOUT about the two dd131 states that are ALLOWED but should not be silent.
 *
 * The users section has carried a component_radio_button 'Active account' since v5, and
 * the frozen PHP refused an inactive one at login in two places; the TS login consulted
 * NOTHING. The flag was honoured by exactly one non-test file — the password RECOVERY
 * path — so an operator could deactivate an account, watch recovery honour it, and the
 * account kept logging in. The refusal itself is one line in `login()`, AFTER the
 * password verify (deliberately: a deactivated account must not be distinguishable from
 * a wrong password by an unauthenticated prober, so it costs the same Argon2id verify
 * and returns the same ambiguous sentence). What is left here are the two states that
 * pass:
 *
 * ROOT (-1) IS EXEMPT, AND SO IS THE FROZEN PHP'S — this half is PARITY, not a
 * divergence. `login::active_account_check()` opens with
 * `if( (int)$section_id===-1 ){ return true; }`
 * (v7_php_frozen/master_dedalo/core/login/class.login.php:1086-1088, read 2026-08-28).
 * An earlier revision of this comment, and of the WC entry, claimed PHP had no root
 * carve-out. That was wrong, and wrong in the direction that makes an engine look bolder
 * than it is. The reason PHP had it is the reason to keep it: root is the install's
 * recovery identity, and if a single mis-click on root's radio could refuse root's
 * login, the recovery story for a museum is "restore a backup". Measured: root ships Yes
 * in the install seed and IS Yes at both installs read for this change. It is also
 * unreachable-by-escalation: no door writes root's dd131 — the record-lifecycle doors
 * refuse a non-positive section_id ahead of the admin bypass, and the ONE exception (an
 * account editing its OWN record) covers only the four self-editable components, of
 * which dd131 is not one.
 *
 * A MISSING datum is allowed and shouted — see `isRefusedForInactivity`.
 */
function announceActiveAccountState(
	sectionId: number,
	state: ActiveAccountState,
	username: string,
): void {
	if (sectionId === -1) {
		if (isRefusedForInactivity(state)) {
			console.error(
				"auth: the ROOT user record (dd128/-1) is marked dd131 'Active account' = No. Root is EXEMPT from the deactivation refusal on purpose — refusing it would lock this installation out of itself with no in-engine recovery. Fix the flag on the record.",
			);
		}
		return;
	}
	if (state === 'missing') warnMissingActiveAccountDatum(username, sectionId);
}

/**
 * The verify did not match: a wrong password, or a stored value Bun cannot read
 * (`refuseMalformedStoredHash`). Both answer the same ambiguous refusal.
 */
async function refuseUnverifiedPassword(
	check: Exclude<StoredPasswordCheck, { outcome: 'match' }>,
	sectionId: number,
	attempt: { username: string; password: string; clientIp: string },
): Promise<LoginResult> {
	if (check.outcome === 'malformed') {
		return refuseMalformedStoredHash(sectionId, check.code, attempt);
	}
	await logLoginActivity('deny', 'wrong password', attempt.username, attempt.clientIp);
	return { ok: false, message: LOGIN_FAILED_MESSAGE };
}

/**
 * A stored value that starts `$argon2` but is no hash Bun can read (owner ruling
 * LP-Q8, 2026-11-27; WC-2026-11-27-login-malformed-argon2-refused). It used to
 * make the verify THROW, and the login answered an internal error. Now it is a
 * WRONG PASSWORD to the caller — the same ambiguous sentence, counted against
 * the throttle, at the same cost (AUTHZ-03: the throw is instant, so the decoy
 * verify is spent here) — and LOUD on the server, naming the account by its
 * id and Bun's refusal code: never the stored value, never the error message.
 * `storedPasswordState` still calls such a value `argon2` (it is no v6 value),
 * so the legacy census and its panel do not list it: this line is how an
 * operator finds it.
 */
async function refuseMalformedStoredHash(
	sectionId: number,
	code: string,
	attempt: { username: string; password: string; clientIp: string },
): Promise<LoginResult> {
	await normalizeTiming(attempt.password);
	const fix =
		sectionId === -1 ? 'set a new root password (`bun run root:password`)' : 'reset its password';
	console.error(
		`auth: account dd128/${String(sectionId)} has a malformed Argon2 password value (${code}) and cannot log in — ${fix}.`,
	);
	await logLoginActivity(
		'deny',
		'Malformed stored password hash',
		attempt.username,
		attempt.clientIp,
	);
	return { ok: false, message: LOGIN_FAILED_MESSAGE };
}

/**
 * Authenticate and open a session. `clientIp` feeds the throttle key — the
 * HTTP layer passes the proxy-validated address.
 */
export async function login(
	username: string,
	password: string,
	clientIp: string,
): Promise<LoginResult> {
	// THREE throttle dimensions: per-(username, IP), account-global (IP-independent
	// — a spoofed X-Forwarded-For rotation cannot evade it) and SOURCE-GLOBAL
	// (username-independent). The third exists because the first two both start
	// from the username, so a caller ROTATING usernames minted a fresh bucket on
	// both at every request and the throttle bounded guessing but not VOLUME
	// (audit 2026-08-26 SEC-21). A lockout on ANY of them refuses, with the same
	// ambiguous message.
	const throttleKey = buildThrottleKey('login', username, clientIp);
	const accountKey = buildAccountThrottleKey('login', username);
	const sourceKey = sourceThrottleKey('login', clientIp); // null: no address (RCY-161)
	// THE REVOCATION EPOCH, read BEFORE the account (RCX-050): the session is minted
	// only if no revocation ran since (mintLoginSession).
	const epoch = currentRevocationEpoch();
	// MAINTENANCE (RCX-289 / RCX-286 / RCZ-102): decided BEFORE the verify AND
	// before any real-attempt bucket, for every caller but root — the answer says
	// nothing about the password (it was a second correct-credential oracle after
	// the verify), no login writes anything (the cost-upgrade rehash) while the
	// system is held, and a held refusal is counted on its OWN source bucket
	// (refuseHeldLogin), never on `login|<source>`: staff retrying through the hold
	// filled that bucket and locked root's own login — the one that lifts it — out
	// of a shared address, and everybody's logins after the lift.
	const gate = await maintenanceGate(await maintenanceModeOn(), { username, password, clientIp });
	if ('held' in gate) return gate.held;
	const candidate = await resolveLoginCandidate({
		username,
		password,
		clientIp,
		throttleKey,
		accountKey,
		sourceKey,
		rootLookup: gate.rootLookup,
	});
	if (candidate.user === null) return candidate.refusal;
	const user = candidate.user;

	const check = await verifyStoredPassword(password, user.passwordHash);
	if (check.outcome !== 'match') {
		return refuseUnverifiedPassword(check, user.section_id, { username, password, clientIp });
	}

	// ACTIVE ACCOUNT (SEC-07, P1-4; RCX-289). A correct password on an account
	// that may not log in is answered — AND COUNTED — exactly as a wrong one,
	// before any bucket is cleared: clearing first let a prober learn that a
	// guess was right from the next request's throttle state and timing.
	if (isDeactivatedNonRoot(user)) {
		await logLoginActivity('deny', 'Account is not active (dd131)', username, clientIp);
		return { ok: false, message: LOGIN_FAILED_MESSAGE };
	}
	releaseLoginAttempt(throttleKey, accountKey, sourceKey);
	announceActiveAccountState(user.section_id, user.activeAccount, username);

	return await openLoginSession({ user, username, password, clientIp, epoch });
}

/** A non-root account whose dd131 says it may not log in. */
function isDeactivatedNonRoot(user: {
	section_id: number;
	activeAccount: ActiveAccountState;
}): boolean {
	return user.section_id !== -1 && isRefusedForInactivity(user.activeAccount);
}

/** What the username lookup answers (findUserByUsername). */
type UsernameLookup = Awaited<ReturnType<typeof findUserByUsername>>;

/** The candidate's account: root's row the maintenance gate already read, else read now. */
async function loginLookup(
	username: string,
	rootLookup: UsernameLookup | undefined,
): Promise<UsernameLookup> {
	return rootLookup ?? (await findUserByUsername(username));
}

/**
 * THE MAINTENANCE GATE (RCZ-102), before any bucket. Off → nothing decided. On → the
 * username is read ONCE: a name that is not root's record (dd128/-1) is held
 * (refuseHeldLogin); root's row is handed to the candidate as its lookup, so the
 * decision and the account the login verifies are ONE read — no window in which
 * root's name could move to another account between a "root" answer and the login
 * (a non-root login past maintenance), and no late release of real slots to gate.
 * Root's name is never ambiguous (announceRootUsernameCollision): root answers.
 */
async function maintenanceGate(
	maintenance: boolean,
	attempt: { username: string; password: string; clientIp: string },
): Promise<{ held: LoginResult } | { rootLookup: UsernameLookup | undefined }> {
	if (!maintenance) return { rootLookup: undefined };
	const found = await findUserByUsername(attempt.username);
	if (found === null || 'ambiguous' in found || found.section_id !== ROOT_USER_SECTION_ID)
		return { held: await refuseHeldLogin(attempt) };
	return { rootLookup: found };
}

/**
 * The maintenance refusal (RCZ-102). It was no attempt at the password, so it
 * touches NONE of the three real-attempt buckets — the failures before it are not
 * erased (RCX-286 review) and none is added. It is counted on its own source
 * bucket, `login_held|<source>` (LOGIN_HELD_SOURCE_MAX_ATTEMPTS): below that
 * ceiling every refusal pays one decoy verify, existing account or not (no
 * existence tell); at it, none, so one address cannot queue unbounded 64 MiB
 * verifies on the shared pool ahead of root's own login (RCY-042). A caller with no
 * address (RCY-161) counts on the ONE shared LOGIN_HELD_NO_ADDRESS_KEY (owner ruling
 * 2026-12-18): a held bucket refuses nothing, so sharing it locks no real login out.
 */
async function refuseHeldLogin(attempt: {
	username: string;
	password: string;
	clientIp: string;
}): Promise<LoginResult> {
	// no address → the ONE shared held bucket (it refuses nothing, so sharing it locks no one)
	const heldKey = sourceThrottleKey('login_held', attempt.clientIp) ?? LOGIN_HELD_NO_ADDRESS_KEY;
	const bucket = { name: 'source', key: heldKey, max: LOGIN_HELD_SOURCE_MAX_ATTEMPTS } as const;
	// SEC7-065 / SEC7-066: a row per held denial while below the source ceiling, then ONE more
	// that says the rows stop here (RDA-138).
	if (reserveAttempts([bucket])) {
		await normalizeTiming(attempt.password);
		await logLoginActivity('deny', 'Server under maintenance', attempt.username, attempt.clientIp);
	} else if (claimLockNotices([bucket]).length > 0) {
		await logLoginActivity(
			'deny',
			'Server under maintenance (too many refused attempts from this source: further ones are not recorded)',
			attempt.username,
			attempt.clientIp,
		);
	}
	return { ok: false, held: true, message: MAINTENANCE_MESSAGE };
}

/** The sentence a held system answers every non-root login. */
const MAINTENANCE_MESSAGE = 'Server under maintenance. Please try again later.';

/** Is the system held in maintenance mode (TS-native server state)? */
async function maintenanceModeOn(): Promise<boolean> {
	const { getServerState } = await import('../resolve/server_state.ts');
	return getServerState().maintenance_mode === true;
}

/** A verified, allowed login about to become a session. */
interface VerifiedLogin {
	user: { section_id: number; passwordHash: string; activeAccount: ActiveAccountState };
	username: string;
	password: string;
	clientIp: string;
	/** The revocation epoch read before the account read. */
	epoch: number;
}

/**
 * Mint the session of a verified login, its media credential, and — once the
 * session exists — the cost-upgrade rehash.
 *
 * MEDIA ACCESS CONTROL, Rule A (PHP login::init_cookie_auth). Mints THIS SESSION's
 * media credential, lays its marker, and refreshes the generated web-server rules;
 * null when the mode is false (a TOTAL no-op). PER SESSION since 2026-08-24, so
 * ending the session unlinks it (security/session_media.ts). It lives HERE, beside
 * the session, so no future login door can ship without it; and BEFORE the session
 * deliberately: it throws on filesystem failure (CONVENTIONS §1), and a throw then
 * leaves no orphan session behind. A login refused at the mint (a revocation ran)
 * drops the marker it laid.
 *
 * GLOBAL-ADMIN SESSION STAMP: a descriptive snapshot (SEC-14 — no route reads it as
 * an authorization input), filled by resolvePrincipal, the ONE resolver of the grant.
 */
async function openLoginSession(login: VerifiedLogin): Promise<LoginResult> {
	const { user, username, password, clientIp } = login;
	const { dropAuthMarker, issueSessionMediaKey } = await import('../media/protection.ts');
	const mediaAuthCookieValue = issueSessionMediaKey();
	const sessionToken = await mintLoginSession(login, mediaAuthCookieValue);
	if (sessionToken === null) {
		if (mediaAuthCookieValue !== null) dropAuthMarker(mediaAuthCookieValue);
		await logLoginActivity('deny', 'Account revoked during login', username, clientIp);
		return { ok: false, message: LOGIN_FAILED_MESSAGE };
	}
	// MAINTENANCE TURNED ON DURING THE LOGIN (review fold of RCY-339, E7): the gate was
	// read before the verify; a flip since could not withhold a marker laid after its
	// reconcile. Judged again now the session exists: withheld, no media cookie.
	const mediaKey =
		mediaAuthCookieValue === null
			? null
			: await honouredMediaKeyAfterLogin(mediaAuthCookieValue, user.section_id);
	// AUTHZ-04 single-session policy (opt-in, DEDALO_SINGLE_SESSION): evict every
	// OTHER session of this user (endUserSessions, so their media markers go too).
	if (config.features.singleSession) endUserSessions(user.section_id, sessionToken);
	// COST UPGRADE (P2-7; owner ruling D4; RCX-286). The one moment the plaintext
	// exists is a successful verify. Started INSIDE the request (the ALS context is
	// captured at call time) and not awaited — a login must not wait on, or fail
	// because of, it. AFTER the session and the maintenance gate: a refused login
	// writes nothing; and conditional (rehashStoredPassword): it never rewrites a
	// hash that changed since the one this login verified.
	void rehashStoredPassword(user.section_id, user.passwordHash, password);
	await logLoginActivity('allow', 'correct user and password', username, clientIp, user.section_id);
	return {
		ok: true,
		message: 'ok',
		sessionToken,
		userId: user.section_id,
		...(mediaKey !== null ? { mediaAuthCookieValue: mediaKey } : {}),
	};
}

/** session_media.ts honouredAfterLaying (dynamic: session_media reaches back to auth). */
async function honouredMediaKeyAfterLogin(key: string, userId: number): Promise<string | null> {
	const { honouredAfterLaying } = await import('./session_media.ts');
	return honouredAfterLaying(key, userId);
}

/**
 * THE SESSION INSERT, BOUND TO THE ACCOUNT STATE THE LOGIN VERIFIED (RCX-050).
 *
 * The session is inserted only at the revocation epoch read before the account
 * read (session_store.ts createSessionAtEpoch — one statement). When a
 * revocation ran meanwhile (some account's deactivation, password change,
 * deletion, demotion — the epoch is global) the account is READ AGAIN at a
 * fresh epoch: the login stands only when it is the same account, its hash is
 * the one just verified and it may still log in. Else null: no session.
 */
async function mintLoginSession(
	login: VerifiedLogin,
	mediaKey: string | null,
): Promise<string | null> {
	const { user, username } = login;
	const insertAt = async (epoch: number): Promise<string | null> => {
		const { isGlobalAdmin } = await resolvePrincipal(user.section_id);
		return createSessionAtEpoch(epoch, {
			userId: user.section_id,
			username,
			isGlobalAdmin,
			mediaKey,
		});
	};
	const first = await insertAt(login.epoch);
	if (first !== null) return first;
	const epoch = currentRevocationEpoch();
	const again = await findUserByUsername(username);
	if (again === null || 'ambiguous' in again) return null;
	if (again.section_id !== user.section_id || again.passwordHash !== user.passwordHash) return null;
	if (isRefusedForInactivity(again.activeAccount) && again.section_id !== -1) return null;
	return await insertAt(epoch);
}

// ---------------------------------------------------------------------------
// THE CURRENT-PASSWORD PROOF (RCY-160, owner ruling E8 —
// WC-2026-12-13-recovery-email-current-password)
//
// A self-service change of a recovery credential (security/recovery_email_change.ts
// CURRENT_PASSWORD_PROOF_COMPONENTS) proves the account's password FIRST. It is the
// LOGIN's proof, so it may never be a cheaper oracle than the login door:
//   - the SAME three throttle buckets (per-(username, source), account-global,
//     source-global — the `login` namespace, keyed on the account's stored
//     username, which is the identity its login keys on), reserved BEFORE the
//     verify in one synchronous step; a locked bucket refuses without a verify;
//   - the SAME Argon2id verify (password_hash.ts verifyStoredPassword);
//   - the SAME cost whether or not a password is stored (AUTHZ-03: the decoy).
// A wrong proof KEEPS its slots (a counted failure, exactly as a wrong login); a
// right one gives back only the slots it took — it never clears failures before
// it, so a proof door cannot reset the login's lockout.
// ---------------------------------------------------------------------------

/** `match` — proven; `refused` — wrong, absent or unverifiable; `throttled` — not tried. */
export type CurrentPasswordVerdict = 'match' | 'refused' | 'throttled';

/** One account's login identity and stored dd133 value, read by id. */
interface AccountCredential {
	username: string;
	passwordHash: unknown;
}

/**
 * Read the account's username (its login throttle identity) and stored password.
 * An account with no username still gets ONE stable bucket of its own.
 */
async function readAccountCredential(userId: number): Promise<AccountCredential> {
	const rows = (await sql.unsafe(
		'SELECT string FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
		[USERS_SECTION_TIPO, userId],
	)) as { string: Record<string, { value?: unknown }[] | undefined> | null }[];
	const bag = rows[0]?.string ?? {};
	const username = bag[USERNAME_COMPONENT]?.[0]?.value;
	return {
		username: typeof username === 'string' && username !== '' ? username : `#user:${userId}`,
		passwordHash: bag[PASSWORD_COMPONENT]?.[0]?.value ?? null,
	};
}

/** Does `password` match the stored value? Costs one Argon2id verify on EVERY path. */
async function storedPasswordMatches(password: string, stored: unknown): Promise<boolean> {
	if (!isArgon2Hash(stored)) {
		await normalizeTiming(password); // AUTHZ-03: none / legacy costs what a verify costs
		return false;
	}
	const check = await verifyStoredPassword(password, stored);
	if (check.outcome === 'malformed') await normalizeTiming(password);
	return check.outcome === 'match';
}

/**
 * PROVE an account's current password — counted on the login's own buckets (see the
 * block above). Never logs nor stores `password`.
 */
export async function proveCurrentPassword(
	userId: number,
	password: string,
	clientIp: string,
): Promise<CurrentPasswordVerdict> {
	const account = await readAccountCredential(userId);
	const throttleKey = buildThrottleKey('login', account.username, clientIp);
	const accountKey = buildAccountThrottleKey('login', account.username);
	const sourceKey = sourceThrottleKey('login', clientIp);
	const buckets = loginBuckets({ throttleKey, accountKey, sourceKey });
	if (!reserveAttempts(buckets)) {
		await logLoginLock(buckets, account.username, clientIp);
		return 'throttled';
	}
	if (!(await storedPasswordMatches(password, account.passwordHash))) return 'refused';
	returnAccountSlots(throttleKey, accountKey);
	releaseAttempt(sourceKey);
	return 'match';
}
