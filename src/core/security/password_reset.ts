/**
 * PASSWORD RESET — self-service "forgot password" recovery (TS port of the
 * frozen-PHP core/password_reset/class.password_reset.php). Every refusal is a
 * registered `password_reset.*` code thrown for the dispatch converter
 * (ERRORS_SPEC §4); the client keys its recovery on that code / label_key —
 * client/dedalo/core/login/js/render_login.js reset handlers.
 *
 * Flow: an unauthenticated user requests a one-time 8-digit code from the login
 * screen; the code is emailed (core/mailer) to the address on the user record
 * (component_email dd134). The user posts the code back with a new password; on
 * a correct, unexpired code the password component (dd133) is rewritten through
 * the ONE write engine (saveComponentData → the component_password Argon2id
 * hashing gate).
 *
 * Security model (mirrors the PHP class; divergences recorded):
 * - The code is NEVER stored/logged in plain text — only its Argon2id digest,
 *   in the session sqlite store (session_store.ts password_resets; the TS
 *   analog of PHP's DEDALO_CACHE/dd_password_reset/*.json file store — storage
 *   is not wire-visible). The only secret is the emailed code; reset_id is an
 *   opaque, non-secret correlation token.
 * - Anti-enumeration: requestPasswordReset ALWAYS returns the same generic
 *   shape, and every no-op path spends one decoy Argon2id verify
 *   (auth.ts normalizeTiming, AUTHZ-03) — a DELIBERATE divergence from PHP's
 *   sleep(2), matching the posture login already uses.
 *   The CONFIRM step keeps the same silence: an id no code was issued for answers, counts and
 *   costs like a live one (verifyReservedCode, RDA-927).
 * - Brute-force resistance against the 1e8 code space: short TTL
 *   (DEDALO_PWRESET_CODE_TTL), a low per-code attempt cap
 *   (DEDALO_PWRESET_MAX_ATTEMPTS; the entry is deleted once reached), plus a
 *   per-(identifier|ip) request throttle and a per-(reset_id|ip) verify
 *   throttle reusing the login throttle store (window/lockout shared with the
 *   login keys — deliberate, same values PHP used).
 * - A successful reset does NOT establish a session; the user logs in normally.
 * - DIVERGENCE (hardening, wire-invisible): a successful reset goes through the ONE
 *   revocation seam (revocation.revokeAccountAccess — the user's tokens, their
 *   media markers AND every other pending recovery code) — PHP did not, which let a
 *   stolen session survive the very reset meant to revoke it.
 * - SEC-15 (2026-08-28): the account is RE-VALIDATED at confirm time (still exists,
 *   still dd131-active). The request-time filter alone let a code stay usable after
 *   the account was deactivated — i.e. after the operator's response to a compromise.
 *
 * Activity log (2026-12-10): dd42 has no 'PASSWORD RESET' code, so the rows ride
 * the existing ones (logResetActivity below):
 *   - every REQUEST → 'LOG IN', actor ANONYMOUS_USER_ID, `result:'reset_requested'`
 *     + its cause (code_issued / throttled_* / no_single_active_account …) and the
 *     identifier as typed — written off the response path, so it adds neither a
 *     response difference nor a timing one (anti-enumeration holds). A SOURCE lock
 *     writes ONE row, at its first refusal (`throttled_source`), and the requests it
 *     refuses after that none (SEC7-066, RDA-138): the bucket that bounds the rows
 *     is the one that is full;
 *   - a refused CONFIRM → 'LOG IN', actor ANONYMOUS_USER_ID, `result:'reset_denied'`
 *     + the refusal code (a code-guessing run is visible like failed logins); a
 *     THROTTLED confirm (`throttled: true`) is one row per lock too;
 *   - a successful CONFIRM → 'SAVE' on dd133, actor = the account (it reset its own
 *     password), like root_password_reset's operator row, with `notice` = what became of
 *     the "your password was changed" email (sent / no_address / failed — P2-20).
 * The sessions it ends are logged by the revocation seam (revocation.ts).
 * Never the code, never the new password.
 */

import { readNumber } from '../../config/readers.ts';
import { compareLocators, type Locator } from '../concepts/locator.ts';
import { isJsonbStorableText } from '../db/json_codec.ts';
import { sql } from '../db/postgres.ts';
import { DedaloError, isDedaloError } from '../errors/index.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { cleanEmail, isValidEmail, sendMail } from '../mailer/mailer.ts';
import { saveComponentData } from '../section/record/save_component.ts';
import { ARGON2_OPTIONS } from './argon2_params.ts';
import { LOGIN_ACTIVITY_TIPO, normalizeTiming } from './auth.ts';
import { isValidName } from './name_grammar.ts';
import { verifyStoredPassword } from './password_hash.ts';
import { passwordPolicyFailure } from './password_policy.ts';
import { revokeAccountAccess } from './revocation.ts';
import {
	buildThrottleKey,
	claimLockNotices,
	clearAttempts,
	consumePasswordReset,
	currentRevocationEpoch,
	deletePasswordReset,
	isThrottled,
	LOGIN_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	type PasswordResetEntry,
	releaseAttempt,
	reserveAttempts,
	reservePasswordResetAttempt,
	sourceThrottleKey,
	storePasswordReset,
} from './session_store.ts';

const USERS_SECTION_TIPO = 'dd128';
const USERNAME_COMPONENT = 'dd132';
const PASSWORD_COMPONENT = 'dd133';
const EMAIL_COMPONENT = 'dd134';
/** component_radio_button dd131; item[0] pointing at list entry 1 (Yes) means active. */
const ACTIVE_ACCOUNT_COMPONENT = 'dd131';

/**
 * Step 1's answer — ALWAYS this shape, whatever the identifier resolved to
 * (anti-enumeration). Both fields are top-level EXTENSION KEYS on the envelope:
 * the login screen reads `reset_id` to drive step 2 and `msg` as its fallback
 * notice.
 */
export interface RequestResetResponse {
	msg: string;
	reset_id: string;
}

/** Step 2's answer. A refusal is a THROWN `password_reset.*` code, never a body. */
export interface ConfirmResetResponse {
	msg: string;
}

/** Opaque, non-secret correlation token: 32 lowercase hex characters. */
function generateResetId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Cryptographically secure 8-digit numeric code, zero-padded. */
function generateCode(): string {
	const buffer = new Uint32Array(1);
	// Rejection sampling: accept only values below the largest multiple of 1e8,
	// so the modulo is unbiased across the full 8-digit space.
	const limit = Math.floor(0xffffffff / 1e8) * 1e8;
	let value: number;
	do {
		crypto.getRandomValues(buffer);
		value = buffer[0] as number;
	} while (value >= limit);
	return String(value % 1e8).padStart(8, '0');
}

function isValidResetId(resetId: string): boolean {
	return isValidName('hex32', resetId);
}

/** Recovery-code email body — free of any account identifier (PHP-verbatim). */
function buildEmailBody(code: string, ttlMinutes: number): string {
	return `Someone requested a password recovery for your Dédalo account.\n\nYour recovery code is: ${code}\n\nThis code expires in ${ttlMinutes} minutes and can only be used once.\n\nIf you did not request this, you can safely ignore this email; your password will not change.`;
}

/** "Password was changed" notice body (PHP-verbatim). */
function buildPasswordChangedBody(): string {
	return (
		'The password for your Dédalo account was just changed using the password recovery process.\n\n' +
		'If this was you, no further action is needed.\n\n' +
		'If you did NOT change your password, contact your Dédalo administrator immediately — someone may have access to your email account.'
	);
}

/** A matrix_users row as the resolution queries read it. */
interface UserRow {
	section_id: number;
	string: Record<string, { value?: unknown }[] | undefined> | null;
	relation: Record<string, { section_id?: unknown }[] | undefined> | null;
}

const USER_ROW_SELECT = `SELECT section_id, string, relation FROM matrix_users
	 WHERE section_tipo = $1
	   AND string->$2 @> $3::text::jsonb
	 ORDER BY section_id ASC`;

/** Active account = dd131 item[0] points at list entry 1 ('Yes'), compared
 * under the locator law (loose section_id: stored '1' matches 1). Root (-1) is
 * excluded upstream (ids > 0), so no root carve-out is needed here. */
function isActiveAccount(row: UserRow): boolean {
	const item = row.relation?.[ACTIVE_ACCOUNT_COMPONENT]?.[0];
	if (item === null || typeof item !== 'object') return false;
	return compareLocators(item as Locator, { section_id: 1 } as Locator, ['section_id']);
}

/** The validated email on the user record (dd134), or null. */
function userEmail(row: UserRow): string | null {
	const raw = row.string?.[EMAIL_COMPONENT]?.[0]?.value;
	if (typeof raw !== 'string') return null;
	const email = cleanEmail(raw);
	return email !== '' && isValidEmail(email) ? email : null;
}

/**
 * Is `identifier` its own ONE spelling (RCY-162)? The email lookup reads
 * `cleanEmail(identifier)`: it strips CR/LF/NUL anywhere and takes the address inside
 * a trailing `<…>`, so `a <v@x.org>`, `b <v@x.org>` and `v@x.o\0rg` all resolved to
 * one account while the throttle — keyed on the text as sent — gave each its own
 * bucket. A spelling the cleaner would change is refused instead (the generic
 * answer, no lookup): what the buckets key on IS what the lookup reads.
 */
function isCanonicalRecoveryIdentifier(identifier: string): boolean {
	return cleanEmail(identifier) === identifier;
}

/**
 * Resolve a username-or-email identifier to exactly ONE active user (id > 0)
 * with a valid email. Zero, multiple, inactive, or email-less matches all
 * return null so the caller treats them as an indistinguishable no-op.
 */
async function resolveSingleTarget(
	identifier: string,
): Promise<{ userId: number; email: string } | null> {
	// RCY-416: no stored username or address holds text jsonb cannot hold — no match
	// (the generic answer), never the probe's 500
	if (!isJsonbStorableText(identifier)) return null;
	// Username lookup (jsonb containment, parameterized — the auth.ts pattern,
	// but ALL matches so a duplicate-username situation is detected and refused).
	const byName = (await sql.unsafe(USER_ROW_SELECT, [
		USERS_SECTION_TIPO,
		USERNAME_COMPONENT,
		JSON.stringify([{ value: identifier }]),
	])) as UserRow[];

	// Email lookup, when the identifier is itself a valid address (PHP
	// get_users_with_email matches the lang-stamped item shape). The identifier is
	// already canonical (isCanonicalRecoveryIdentifier): no second spelling here.
	const byEmail = isValidEmail(identifier)
		? ((await sql.unsafe(USER_ROW_SELECT, [
				USERS_SECTION_TIPO,
				EMAIL_COMPONENT,
				JSON.stringify([{ value: identifier }]),
			])) as UserRow[])
		: [];

	// THE USERNAME WINS (RC deep RCX-291). dd134 is self-editable and carries no
	// uniqueness rule, so any user could set THEIR email to a colleague's and the
	// two holders made every email lookup ambiguous — silently disabling the
	// colleague's recovery (and, where usernames ARE addresses, every identifier
	// they could type). A username is unique at the write door (RCD-19): when it
	// names exactly one qualified account, that account is the target whatever
	// other records claim the same address. Only without a username match does
	// the email decide, and then only a single holder.
	const named = qualifiedTargets(byName);
	if (named.length === 1) return named[0] as { userId: number; email: string };
	const mailed = qualifiedTargets([...byName, ...byEmail]);
	if (mailed.length === 1) return mailed[0] as { userId: number; email: string };
	if (mailed.length > 1) {
		// Server-side only (never the wire): which accounts share it, by id.
		console.warn(
			`[password_reset] a recovery identifier matches ${mailed.length} accounts (${mailed.map((target) => `dd128/${target.userId}`).join(', ')}) — no code sent; give each account its own email.`,
		);
	}
	return null;
}

/** The distinct active (id > 0) accounts among `rows` that have a valid email. */
function qualifiedTargets(rows: readonly UserRow[]): { userId: number; email: string }[] {
	const targets = new Map<number, { userId: number; email: string }>();
	for (const row of rows) {
		if (row.section_id <= 0 || !isActiveAccount(row)) continue;
		const email = userEmail(row);
		if (email !== null) targets.set(row.section_id, { userId: row.section_id, email });
	}
	return [...targets.values()];
}

/** Long enough to name an account, and in its ONE canonical spelling (RCY-162). */
function isRecoverableIdentifier(trimmed: string): boolean {
	return trimmed.length >= 2 && isCanonicalRecoveryIdentifier(trimmed);
}

/** Fire-and-forget activity row for a password reset request (never on the response path). */
function answerResetRequest(
	trimmed: string,
	clientIp: string,
	response: RequestResetResponse,
	cause: string,
	userId?: number,
): RequestResetResponse {
	void logResetActivity('LOG IN', null, clientIp, {
		msg: 'Password reset requested',
		result: 'reset_requested',
		cause,
		username: trimmed,
		...(userId === undefined ? {} : { user_id: userId }),
	});
	return response;
}

/**
 * Step 1: resolve the identifier, store a one-time code (hash only) and email
 * it. ALWAYS returns the same generic response so the caller cannot tell
 * whether an account exists.
 */
export async function requestPasswordReset(
	identifier: string,
	clientIp: string,
): Promise<RequestResetResponse> {
	const trimmed = identifier.trim();

	// reset_id is generated up-front so the response shape is identical on every
	// path; it only becomes meaningful when an entry is actually stored below.
	const resetId = generateResetId();
	const response: RequestResetResponse = {
		msg: 'If an account matches, a recovery code has been sent to its email address.',
		reset_id: resetId,
	};
	// Every path answers through here: the same response, plus its activity row.
	const answer = (cause: string, userId?: number): RequestResetResponse =>
		answerResetRequest(trimmed, clientIp, response, cause, userId);

	// SOURCE FIRST (RC deep RCX-137): a source-global bucket, checked before any
	// identifier bucket and before any Argon2. Rotating the identifier minted a
	// fresh bucket per request, and every call — throttled ones too — spent a
	// 64 MiB decoy verify: a few sources could hold the shared Argon2 pool and
	// stall every login. A source-throttled call answers the generic shape WITHOUT
	// the decoy: the refusal depends on the source alone, so its speed says
	// nothing about any account.
	const source = {
		name: 'source',
		key: sourceThrottleKey('pwreset_req', clientIp),
		max: LOGIN_SOURCE_MAX_ATTEMPTS,
	} as const;
	if (!reserveAttempts([source])) {
		console.error('[password_reset] request throttled (source)');
		// one row per lock, not per refused request (SEC7-066, RDA-138)
		return claimLockNotices([source]).length > 0 ? answer('throttled_source') : response;
	}

	// Too short to be a real username or email → no-op. So is a spelling with no
	// ONE canonical form (RCY-162): every bucket below and the lookup read the same
	// string, or a display name / control character would mint a fresh "per-account"
	// bucket per spelling of one address — the OPS-06 inbox cap gone.
	if (!isRecoverableIdentifier(trimmed)) {
		await normalizeTiming(trimmed);
		return answer('identifier_too_short');
	}

	// Request throttle (per identifier + trusted IP). When locked we still
	// return the generic OK but skip resolution/sending entirely — and spend the
	// same decoy verify so a throttled identifier is not observably faster.
	// OPS-06 (2026-07-28 audit): an ACCOUNT-global bucket (identifier, all IPs) in
	// addition to the per-(identifier, IP) one, so an attacker rotating source IPs
	// cannot flood one user's inbox or grind reset codes. Each is reserved in one
	// synchronous step (reserveAttempts) — no burst passes a check before the
	// first record lands.
	if (
		!reserveAttempts([
			{ key: buildThrottleKey('pwreset_req_acct', trimmed, 'all'), max: LOGIN_MAX_ATTEMPTS },
		])
	) {
		console.error('[password_reset] request throttled (account)');
		await normalizeTiming(trimmed);
		return answer('throttled_account');
	}
	if (
		!reserveAttempts([
			{ key: buildThrottleKey('pwreset_req', trimmed, clientIp), max: LOGIN_MAX_ATTEMPTS },
		])
	) {
		console.error('[password_reset] request throttled');
		await normalizeTiming(trimmed);
		return answer('throttled');
	}

	const ttlSeconds = readNumber('DEDALO_PWRESET_CODE_TTL');
	const issued = await issueResetCode(resetId, trimmed, ttlSeconds);
	if ('cause' in issued) return answer(issued.cause, issued.userId);
	const { code, ...resolved } = issued;

	// OPS-05 (2026-07-28 audit): send the mail OFF the response path
	// (fire-and-forget). Awaiting the SMTP round-trip made the HIT path observably
	// slower than the MISS path (decoy verify only), a timing side channel that
	// enumerated valid identifiers even though the RESPONSE body is uniform.
	void sendMail({
		to: resolved.email,
		subject: 'Your Dédalo password recovery code',
		bodyText: buildEmailBody(code, Math.ceil(ttlSeconds / 60)),
	})
		.then((mailResult) => {
			if (!mailResult.ok) {
				// Logged, never surfaced (anti-enumeration). The mailer already logged
				// the transport detail; never log the code or the address value here.
				console.error('[password_reset] mailer failed:', mailResult.code ?? 'unknown');
			}
		})
		.catch((error) => reportDegraded('password_reset', 'mailer_threw', error));

	console.warn(`[password_reset] recovery code issued for user_id=${resolved.userId}`);

	return answer('code_issued', resolved.userId);
}

type IssuedReset = { userId: number; email: string; code: string };
type NotIssued = { cause: string; userId?: number };

/**
 * Resolve the account and store a code for it (only its Argon2id digest), BOUND to the
 * revocation epoch read before the account (RDA-169, as mintLoginSession). The hash is slow:
 * a recovery-email change, a new password or a deactivation that commits meanwhile revokes the
 * account's codes and would find none yet, and the code would then be stored and mailed to the
 * address just taken away. A moved epoch stores nothing: the account is read again, once —
 * the revocation may be anybody's — and after a second one no code is issued.
 */
async function issueResetCode(
	resetId: string,
	identifier: string,
	ttlSeconds: number,
): Promise<IssuedReset | NotIssued> {
	let userId = 0;
	for (let attempt = 0; attempt < 2; attempt++) {
		const epoch = currentRevocationEpoch();
		const target = await resolveSingleTarget(identifier);
		if (target === null) {
			// no account: the hash an issued code costs is spent on the decoy verify instead
			await normalizeTiming(identifier);
			return { cause: 'no_single_active_account' };
		}
		userId = target.userId;
		const code = generateCode();
		const stored = await persistResetEntry({ resetId, userId, code, ttlSeconds, epoch });
		if (stored === null) return { cause: 'storage_unavailable', userId };
		if (stored) return { ...target, code };
	}
	return { cause: 'account_revoked_meanwhile', userId };
}

/** Hash and persist the reset entry; false: a revocation ran since `epoch`; null: storage failure. */
async function persistResetEntry(entry: {
	resetId: string;
	userId: number;
	code: string;
	ttlSeconds: number;
	epoch: number;
}): Promise<boolean | null> {
	try {
		const hash = await Bun.password.hash(entry.code, ARGON2_OPTIONS);
		return storePasswordReset(entry.resetId, entry.userId, hash, entry.ttlSeconds, entry.epoch);
	} catch (error) {
		// Storage unavailable: behave as a no-op (never send a code the confirm
		// step could not verify).
		reportDegraded('password_reset', 'store_reset_failed', error);
		return null;
	}
}

/** Write the new password through the ONE write engine: saveComponentData
 * funnels component_password through the Argon2id hashing gate, holds the
 * S1-02 row lock and appends the TM audit row. The modification is attributed
 * to the user themself (PHP parity — they are resetting their own password). */
async function resetUserPassword(userId: number, plaintext: string): Promise<boolean> {
	const result = await saveResetPassword(userId, plaintext);
	if (result === null) return false;
	if (!result.ok) {
		console.error(`[password_reset] save failed for user_id=${userId}: ${result.message}`);
	}
	return result.ok;
}

async function saveResetPassword(
	userId: number,
	plaintext: string,
): Promise<{ ok: boolean; message: string } | null> {
	try {
		return await saveComponentData({
			componentTipo: PASSWORD_COMPONENT,
			sectionTipo: USERS_SECTION_TIPO,
			sectionId: userId,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', value: [{ id: 1, value: plaintext, lang: 'lg-nolan' }] }],
			userId,
		});
	} catch (error) {
		reportDegraded('password_reset', 'password_save_failed', error);
		return null;
	}
}

/** What became of the "your password was changed" notice — recorded in the SAVE row. */
type PasswordChangedNotice = 'sent' | 'no_address' | 'failed';

/**
 * The "your password was changed" notice, AFTER the reset completed (P2-20). It never
 * throws: the password is already changed, so a failure here (the account read, the mailer)
 * must not turn the confirm into a refusal — it used to, logging `reset_denied` for a reset
 * that had happened. Its outcome is the answer, and the audit row records it.
 */
async function sendPasswordChangedNotice(userId: number): Promise<PasswordChangedNotice> {
	return (await attemptPasswordChangedNotice(userId)) ?? 'failed';
}

/** One attempt at the notice: its outcome, or null when it threw (counted, logged). */
async function attemptPasswordChangedNotice(userId: number): Promise<PasswordChangedNotice | null> {
	try {
		const rows = (await sql.unsafe(
			`SELECT section_id, string, relation FROM matrix_users
			 WHERE section_tipo = $1 AND section_id = $2`,
			[USERS_SECTION_TIPO, userId],
		)) as UserRow[];
		const email = rows[0] === undefined ? null : userEmail(rows[0]);
		if (email === null) return 'no_address';
		const mailResult = await sendMail({
			to: email,
			subject: 'Your Dédalo password was changed',
			bodyText: buildPasswordChangedBody(),
		});
		if (mailResult.ok) return 'sent';
		reportDegraded('password_reset', 'changed_notice', mailResult.code ?? 'unknown');
		return 'failed';
	} catch (error) {
		reportDegraded('password_reset', 'changed_notice', error);
		return null;
	}
}

/**
 * Does this account still qualify for a reset? (SEC-15 — the confirm-time twin of the
 * request-time `resolveSingleTarget` filter.) A deleted record, or one deactivated since
 * the code was mailed, answers false. Root (-1) never qualifies: `resolveSingleTarget`
 * filters ids > 0, so a code for root can never have been issued, and this keeps that
 * true no matter how the row was reached.
 */
async function accountStillEligibleForReset(userId: number): Promise<boolean> {
	if (userId <= 0) return false;
	const rows = (await sql.unsafe(
		`SELECT section_id, string, relation FROM matrix_users
		 WHERE section_tipo = $1 AND section_id = $2`,
		[USERS_SECTION_TIPO, userId],
	)) as UserRow[];
	const row = rows[0];
	if (row === undefined) return false;
	return isActiveAccount(row);
}

// The two generic confirm refusals, as throws: the registry owns the sentence
// (the codes are operator-disclosure, so nothing per-attempt reaches the wire)
// and the client dispatches on `error.code` / `label_key`.
function invalidOrExpired(): never {
	throw new DedaloError('password_reset.invalid_or_expired');
}
/** `reason`: the code's own attempt cap, or a throttle bucket (audited once per lock). */
function tooManyAttempts(reason: 'code_burnt' | 'throttled'): never {
	throw new DedaloError('password_reset.too_many_attempts', { coordinates: { reason } });
}

/** Was this refusal a throttle bucket's? Its audit row is resetPasswordWithCode's, one per lock. */
function isThrottleRefusal(error: unknown): boolean {
	return isDedaloError(error) && error.coordinates?.reason === 'throttled';
}

/**
 * What a confirm checks BEFORE it spends an attempt: the id's shape and the new password
 * against the engine's ONE policy (password_policy.ts). Neither reads the store, so
 * `weak_password` says nothing about the id (SEC7-018).
 */
function assertConfirmable(resetId: string, newPassword: string): void {
	if (!isValidResetId(resetId)) invalidOrExpired();
	const brokenRule = passwordPolicyFailure(newPassword);
	if (brokenRule !== null) {
		throw new DedaloError('password_reset.weak_password', {
			coordinates: { rule: brokenRule },
		});
	}
}

/**
 * RESERVE, THEN VERIFY (RC deep RCX-132): every counter is taken in synchronous steps
 * before the Argon2 await, so a burst gets at most DEDALO_PWRESET_MAX_ATTEMPTS verifies
 * per issued code. A wrong code that spent the last attempt burns the entry.
 *
 * AN ID NOBODY WAS SENT A CODE FOR ANSWERS LIKE A LIVE ONE (RDA-927): step 1 hands every
 * caller a reset id, so any difference here says whether the identifier has an account.
 * The attempts are therefore counted per id in a bucket of their own, row or no row, and
 * that bucket ALONE picks the answer; the row's counter only burns the code. With no row
 * the decoy verify is spent instead of the real one.
 */
async function verifyReservedCode(resetId: string, code: string): Promise<PasswordResetEntry> {
	const maxAttempts = readNumber('DEDALO_PWRESET_MAX_ATTEMPTS');
	const idKey = attemptsKey(resetId);
	if (!reserveAttempts([{ key: idKey, max: maxAttempts }])) {
		deletePasswordReset(resetId);
		tooManyAttempts('code_burnt');
	}
	const entry = reservePasswordResetAttempt(resetId, maxAttempts);
	if (await matchesEntry(code, entry)) return entry as PasswordResetEntry;
	// a spent cap or an expired entry leaves nothing to verify
	if ((entry?.attempts ?? maxAttempts) >= maxAttempts) deletePasswordReset(resetId);
	if (isThrottled(idKey, maxAttempts)) tooManyAttempts('code_burnt');
	invalidOrExpired();
}

/** The attempts of ONE reset id, from every source, whether or not it names a stored code. */
function attemptsKey(resetId: string): string {
	return buildThrottleKey('pwreset_code', resetId, 'all');
}

/** One Argon2id verify either way: the stored digest, or the decoy when there is no entry. */
async function matchesEntry(code: string, entry: PasswordResetEntry | null): Promise<boolean> {
	if (entry !== null) return await codeMatches(code, entry.codeHash);
	await normalizeTiming(code);
	return false;
}

/** The code against its stored Argon2id digest (an empty digest never matches). */
async function codeMatches(code: string, codeHash: string): Promise<boolean> {
	if (codeHash === '') return false;
	return (await verifyStoredPassword(code.trim(), codeHash)).outcome === 'match';
}

/**
 * Step 2: verify the code against the stored hash and, on success, write the
 * new password. Every failure THROWS a generic `password_reset.*` code; the only
 * specific one is `weak_password` (the user's own input — it does not consume an
 * attempt).
 */
export async function confirmPasswordReset(
	resetId: string,
	code: string,
	newPassword: string,
	clientIp: string,
): Promise<ConfirmResetResponse> {
	let userId: number;
	try {
		userId = await resetPasswordWithCode(resetId, code, newPassword, clientIp);
	} catch (error) {
		// a throttled confirm wrote its one row per lock already (SEC7-066, RDA-138)
		if (!isThrottleRefusal(error)) {
			await logResetDenied(clientIp, isDedaloError(error) ? error.code : 'internal');
		}
		throw error;
	}
	// The reset is DONE: the notice cannot change that, only say whether the owner was told.
	const notice = await sendPasswordChangedNotice(userId);
	await logResetActivity('SAVE', userId, clientIp, {
		msg: 'Password reset with an emailed recovery code',
		action: 'password_reset',
		section_tipo: USERS_SECTION_TIPO,
		section_id: userId,
		notice,
	});
	return { msg: 'Your password has been updated. You can now log in.' };
}

/** A refused confirm's activity row. */
async function logResetDenied(
	clientIp: string,
	cause: string,
	extra: Record<string, unknown> = {},
): Promise<void> {
	await logResetActivity('LOG IN', null, clientIp, {
		msg: 'Password reset refused',
		result: 'reset_denied',
		cause,
		...extra,
	});
}

/** The confirm itself; answers the account whose password it rewrote, or throws. */
async function resetPasswordWithCode(
	resetId: string,
	code: string,
	newPassword: string,
	clientIp: string,
): Promise<number> {
	// SEC7-018: throttle BEFORE assertConfirmable so confirm probes cannot bypass
	// source/id rate limits.
	const throttleKey = buildThrottleKey('pwreset_verify', resetId, clientIp);
	const sourceKey = sourceThrottleKey('pwreset_verify', clientIp);
	const buckets = [
		{ name: 'source', key: sourceKey, max: LOGIN_SOURCE_MAX_ATTEMPTS },
		{ name: 'code_and_source', key: throttleKey, max: LOGIN_MAX_ATTEMPTS },
	] as const;
	if (!reserveAttempts(buckets)) {
		const locked = claimLockNotices(buckets);
		if (locked.length > 0) {
			await logResetDenied(clientIp, 'password_reset.too_many_attempts', {
				throttled: true,
				locked: locked.join(', '),
			});
		}
		tooManyAttempts('throttled');
	}
	assertConfirmable(resetId, newPassword);
	const entry = await verifyReservedCode(resetId, code);
	// The ONE request that consumes the row writes; a match whose entry another
	// request burnt meanwhile (the cap, a revocation) writes nothing.
	if (!consumePasswordReset(resetId)) invalidOrExpired();

	// SEC-15 — RE-VALIDATE THE ACCOUNT AT CONFIRM TIME. `resolveSingleTarget` checked
	// existence and dd131 when the code was REQUESTED; nothing re-checked them here, so
	// the standard operator response to a compromise ("deactivate the account") did not
	// invalidate a code already in flight. The seam now deletes pending rows on those
	// transitions, and this is the belt for the window in between (and for a row an
	// out-of-process transition could not reach).
	if (!(await accountStillEligibleForReset(entry.userId))) {
		console.warn(
			`[password_reset] refused a code for user_id=${entry.userId}: the account no longer exists or is no longer active.`,
		);
		invalidOrExpired();
	}

	// Correct code: write the new password and burn the code.
	const saved = await resetUserPassword(entry.userId, newPassword);
	clearAttempts(throttleKey);
	clearAttempts(attemptsKey(resetId));
	releaseAttempt(sourceKey);

	if (!saved) {
		throw new DedaloError('password_reset.failed', { coordinates: { user_id: entry.userId } });
	}

	console.warn(`[password_reset] password reset completed for user_id=${entry.userId}`);

	// HARDENING (divergence from PHP, wire-invisible): revoke every existing
	// session of this user — a reset must also cut off whoever holds a stolen
	// token, or the recovery flow cannot recover a compromised account.
	//
	// Through the ONE revocation seam (P1-4), not `endUserSessions` directly: it ends
	// the sessions, unlinks each one's MEDIA marker AND drops every OTHER pending
	// recovery code for the account. Until 2026-08-24 this call left one credential
	// standing — the media auth cookie, which was install-global and therefore
	// unrevokable, so an attacker locked out of the account kept reading the whole media
	// tree for ~48 hours; until 2026-08-28 it left a second, a competing reset code.
	//
	// `keepActingSession: false` because a reset is UNAUTHENTICATED: there is no acting
	// session to protect, and the whole point is that whoever holds a stolen token loses
	// it. (The seam has usually already fired from the dd133 save above; this is
	// idempotent and covers the case where that write reported ok:false.)
	revokeAccountAccess(entry.userId, 'password reset', { keepActingSession: false });

	// The owner's notice is sent by the caller, AFTER this returns: a failure inside this
	// function is a refusal, and the notice's never is (P2-20).
	return entry.userId;
}

/**
 * One password-reset activity row (see the module header). WHERE: dd133 for the
 * password write; the login tipo for request/refusal rows, beside the failed logins.
 */
async function logResetActivity(
	what: 'LOG IN' | 'SAVE',
	userId: number | null,
	clientIp: string,
	data: Record<string, unknown>,
): Promise<void> {
	const { logActivity, hostFromClientIp, ANONYMOUS_USER_ID } = await import(
		'../api/handlers/activity_log.ts'
	);
	await logActivity({
		what,
		tipo: what === 'SAVE' ? PASSWORD_COMPONENT : LOGIN_ACTIVITY_TIPO,
		userId: userId ?? ANONYMOUS_USER_ID,
		host: hostFromClientIp(clientIp),
		data,
	});
}
