/**
 * THE RECOVERY EMAIL IS AN ACCOUNT CREDENTIAL (RCY-160, owner ruling E8 2026-12-11 —
 * WC-2026-12-13-recovery-email-current-password).
 *
 * dd134, the user record's email, is where the password-recovery code is mailed
 * (password_reset.ts). Whoever controls it controls the password. Until 2026-12-13 it
 * was an ordinary self-editable field: an attacker holding ANY live session of user U
 * saved dd128/U dd134 = attacker@x through the ordinary save door — no session ended,
 * no mail went out — then asked for a recovery code with U's username, confirmed it,
 * and the reset ended every session of U and mailed the "password changed" notice to
 * the ATTACKER. The ruling: a dd134 change needs the current password and is an
 * account transition. Three parts, each at ONE place:
 *
 *   0. THE RANK — `assertTargetNotOutranking`: a credential or authority key of ANOTHER
 *      account that outranks the writer is refused (RCZ-023; the rule is
 *      permissions.ts targetOutranksWriter, which also answers the level 1).
 *   1. THE PROOF — `assertCurrentPasswordProven`: a SELF-SERVICE write (the actor's
 *      own dd128 record, permissions.ts isActorsOwnUserRecord — root's own record
 *      included) of a key in CURRENT_PASSWORD_PROOF_COMPONENTS is refused unless the
 *      request proved the account's password (current_password_proof.ts; the login's
 *      own verify and throttle, auth.ts proveCurrentPassword). Refusals:
 *      `auth.current_password_required` (absent or wrong) and
 *      `auth.current_password_throttled` (a login bucket is locked: no verify ran).
 *      A writer of ANOTHER account's dd134 proves nothing — they are not that account's
 *      holder; their authority was judged by the write door AND by part 0 (an account
 *      that outranks them is refused).
 *   2. THE TRANSITION — dd134 is in revocation.ts ACCOUNT_TRANSITION_COMPONENTS: the
 *      account's other sessions end (the acting one is kept when it is the account's
 *      own) and its pending recovery codes are dropped, on the COMMIT-only lane —
 *      the existing seam, nothing built here.
 *   3. THE NOTICE — the PREVIOUS address is told, after COMMIT (`registerCommitAction`;
 *      inline when no transaction is ambient, the write having already landed), that
 *      the recovery address changed. The body names no address. Fail-soft and logged
 *      (by user id, never the address), as the password-changed notice is. Skipped
 *      when there was no valid previous address, or when the stored value after COMMIT
 *      is still the previous one (a same-value write).
 *
 * WHERE. Asked by the record-write chokepoint (section_record/record_write.ts §3m), so
 * every door that writes the key — the human save, a tool, the Time Machine's restore
 * doors, an importer — meets it with no rule to remember: the key entries and the
 * atomic append judge the keys they name, the whole-record write the keys whose stored
 * value differs (under its row lock, the live value as the previous one). A BIRTH
 * (create / duplicate / undelete) has no previous address and is no self-service
 * change (an account's own record exists while it is logged in): not asked.
 *
 * NOT HERE, on purpose: dd133 (the password) has the same gap — a self change proves
 * nothing — but the ruling names dd134 only; the set is explicit so adding dd133 is a
 * one-entry owner decision, not a mechanism.
 *
 * Gate: test/unit/recovery_email_change_native.test.ts.
 */

import { readMatrixRecord } from '../db/matrix.ts';
import { registerCommitAction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { cleanEmail, isValidEmail, sendMail } from '../mailer/mailer.ts';
import type { CurrentPasswordVerdict } from './auth.ts';
import { isActorsOwnUserRecord, targetOutranksWriter } from './permissions.ts';
import { currentRequestContext, type RequestContext } from './request_context.ts';

const USERS_SECTION_TIPO = 'dd128';
/** dd134 — component_email of the users section: the password-recovery address. */
export const RECOVERY_EMAIL_COMPONENT = 'dd134';

/**
 * The dd128 components whose SELF-SERVICE change needs the current password. Explicit:
 * dd133 (password) is an open owner question (see the header), not an omission.
 */
export const CURRENT_PASSWORD_PROOF_COMPONENTS: ReadonlySet<string> = new Set([
	RECOVERY_EMAIL_COMPONENT,
]);

/** The coordinates of one user-record write. */
export interface UserRecordTarget {
	table: string;
	sectionTipo: string;
	sectionId: number;
}

/** What the chokepoint runs once the write has landed (it schedules the notice). */
export type AfterCredentialWrite = () => Promise<void>;

/**
 * THE ONE ENTRY record_write asks, BEFORE the write: refuse an unproven self change,
 * and capture the previous recovery address. Answers the after-write action, or null
 * when the write changes no recovery address. `live` — the whole-record write's live
 * columns (read under its row lock); absent, the stored value is read here.
 */
export async function judgeAccountCredentialWrite(
	target: UserRecordTarget,
	changedKeys: readonly string[],
	door: string,
	live?: Record<string, unknown>,
): Promise<AfterCredentialWrite | null> {
	if (target.sectionTipo !== USERS_SECTION_TIPO) return null;
	await assertTargetNotOutranking(target, changedKeys, door);
	await assertCurrentPasswordProven(target, changedKeys, door);
	if (!changedKeys.includes(RECOVERY_EMAIL_COMPONENT)) return null;
	const previous =
		live === undefined ? await readRecoveryEmail(target) : recoveryEmailOf(live.string);
	return () => scheduleRecoveryEmailNotice(target, previous);
}

/**
 * PART 0 — THE RANK GUARD at the chokepoint (RCZ-023; the rule and its set live in
 * permissions.ts targetOutranksWriter). The level already answers 1 for a record-
 * addressed door; this is the same rule for the doors that ask no pair (the whole-
 * record write, an importer, a restore). A principal-less write (the engine's own
 * maintenance) is not a writer of rank and is not asked.
 */
async function assertTargetNotOutranking(
	target: UserRecordTarget,
	changedKeys: readonly string[],
	door: string,
): Promise<void> {
	const principal = currentRequestContext()?.principal;
	if (principal === undefined) return;
	for (const tipo of changedKeys) {
		if (!(await targetOutranksWriter(principal, target.sectionTipo, tipo, target.sectionId)))
			continue;
		throw new DedaloError('perm.denied', {
			message: `${door}: (${target.sectionTipo}, ${tipo}) of an account that outranks the writer is read-only`,
			coordinates: { door, section_tipo: target.sectionTipo, tipo, section_id: target.sectionId },
		});
	}
}

/**
 * PART 1 — the proof. Only a self-service write of a gated key is asked; the request
 * scope supplies the principal, the client address (the throttle's source) and the
 * proof the dispatch door took out of the RQO.
 */
async function assertCurrentPasswordProven(
	target: UserRecordTarget,
	changedKeys: readonly string[],
	door: string,
): Promise<void> {
	const gated = changedKeys.filter((tipo) => CURRENT_PASSWORD_PROOF_COMPONENTS.has(tipo));
	if (gated.length === 0) return;
	const holder = selfServiceHolder(target);
	if (holder === null) return;
	const verdict = await proofVerdict(holder);
	if (verdict !== 'match') refuseUnproven(target, gated, door, verdict);
}

/** The request scope of a SELF-SERVICE write (the actor writes their own record), or null. */
function selfServiceHolder(target: UserRecordTarget): RequestContext | null {
	const context = currentRequestContext();
	const principal = context?.principal;
	if (context === undefined || principal === undefined) return null;
	return isActorsOwnUserRecord(principal, target.sectionTipo, target.sectionId) ? context : null;
}

/** The request's proof against the actor's own account; no proof is a refusal. */
async function proofVerdict(holder: RequestContext): Promise<CurrentPasswordVerdict> {
	const proof = holder.currentPasswordProof;
	const userId = holder.principal?.userId;
	if (proof === undefined || userId === undefined) return 'refused';
	return proof.verify(userId, holder.clientIp);
}

/**
 * The typed refusal of an unproven self change. Its coordinates (record, key, door —
 * never the secret) reach the log through the caller's converter (dispatch logError).
 */
function refuseUnproven(
	target: UserRecordTarget,
	gated: readonly string[],
	door: string,
	verdict: Exclude<CurrentPasswordVerdict, 'match'>,
): never {
	throw new DedaloError(
		verdict === 'throttled' ? 'auth.current_password_throttled' : 'auth.current_password_required',
		{
			coordinates: {
				section_tipo: target.sectionTipo,
				section_id: target.sectionId,
				component_tipo: gated.join(','),
				door,
			},
		},
	);
}

/** The valid recovery address in a `string` column bag, or null. */
function recoveryEmailOf(stringColumn: unknown): string | null {
	const raw = firstItemValue(stringColumn);
	if (typeof raw !== 'string') return null;
	const email = cleanEmail(raw);
	return email !== '' && isValidEmail(email) ? email : null;
}

/** The first dd134 item's `value` in a `string` column bag (undefined when absent). */
function firstItemValue(stringColumn: unknown): unknown {
	if (stringColumn === null || typeof stringColumn !== 'object') return undefined;
	const items = (stringColumn as Record<string, unknown>)[RECOVERY_EMAIL_COMPONENT];
	return Array.isArray(items) ? (items[0] as { value?: unknown } | undefined)?.value : undefined;
}

/** The record's stored recovery address (in the ambient transaction, when one is open). */
async function readRecoveryEmail(target: UserRecordTarget): Promise<string | null> {
	const record = await readMatrixRecord(target.table, target.sectionTipo, target.sectionId);
	return recoveryEmailOf((record?.columns as Record<string, unknown> | undefined)?.string);
}

/** PART 3 — queue the notice on the COMMIT-only lane (inline: the write already landed). */
async function scheduleRecoveryEmailNotice(
	target: UserRecordTarget,
	previous: string | null,
): Promise<void> {
	if (previous === null) return;
	const send = (): Promise<void> => sendRecoveryEmailChangedNotice(target, previous);
	if (!registerCommitAction(send)) await send();
}

/** "Recovery email changed" notice body — names no address. */
function buildRecoveryEmailChangedBody(): string {
	return (
		'The recovery email address of your Dédalo account was just changed. Password recovery codes are now sent to the new address, and this address no longer receives them.\n\n' +
		'If this was you, no further action is needed.\n\n' +
		'If you did NOT change it, contact your Dédalo administrator immediately — someone may have access to your account.'
	);
}

/**
 * Tell the PREVIOUS address. Best-effort: a failure is logged by user id and swallowed
 * (the change itself is committed and must not be reported as failed).
 */
async function sendRecoveryEmailChangedNotice(
	target: UserRecordTarget,
	previous: string,
): Promise<void> {
	const user = `user_id=${String(target.sectionId)}`;
	try {
		const current = await readRecoveryEmail(target);
		if (current?.toLowerCase() === previous.toLowerCase()) return;
		const result = await sendMail({
			to: previous,
			subject: 'Your Dédalo recovery email was changed',
			bodyText: buildRecoveryEmailChangedBody(),
		});
		if (!result.ok) {
			console.error(
				`[recovery_email] change notice for ${user} failed: ${result.code ?? 'unknown'}`,
			);
		}
	} catch (error) {
		reportDegraded('recovery_email', 'change_notice_threw', error);
	}
}
