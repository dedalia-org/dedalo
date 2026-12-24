/**
 * THE OPERATOR DOOR FOR ROOT'S PASSWORD AND SESSIONS (S07-Q6 + TODO-076 — owner
 * ruling 2026-11-27, WC-2026-11-27-root-account-operator).
 *
 * Root's password (dd133 of the root user record dd128/-1) is not written by the
 * application: the record-write chokepoint refuses it for every principal
 * (root_password_guard.ts), and root's own form shows it read-only (S07-Q1). It is
 * changed HERE, from the server's shell — `bun run root:password`
 * (scripts/root_password.ts). SHELL ACCESS IS THE AUTHORITY: whoever can run a
 * command as the installation's account can already read its database
 * credentials, so the door asks for no other proof.
 *
 * What a reset does, in order:
 *   1. the policy + Argon2id hash shared with the installer's first set
 *      (install/root_pw.ts hashRootPassword) — a refused password touches nothing;
 *   2. under root's row lock, the stored value replaced (the same write shape as
 *      the v6 → v7 conversion door, legacy_password_migration.ts writeHash). NO
 *      "only over an empty password" gate and no seal check: that gate is what
 *      makes the installer's setter unusable on a live install;
 *   3. after COMMIT, every open root session ended with its media marker, any
 *      pending recovery code dropped and every background job of root stopped — the
 *      server's within a minute (revocation.ts revokeAccountAccess — the one
 *      revocation seam);
 *   4. one activity row — a SAVE of the password component on root's record
 *      (WHERE dd133, data.section_tipo dd128 / section_id -1: the shape of any
 *      component save): who ran it (`cli`, the OS account), the action, how many
 *      sessions ended — NEVER the plaintext, the hash or the stored item.
 *
 * `endRootSessions` is step 3 + its own activity row (a LOG OUT, WHERE dd229 —
 * the logout's own, cause `operator`), writing nothing to matrix_users: the
 * follow-up of a manual fallback change made with SQL when the engine could not
 * run.
 *
 * The session store is the sqlite file under the private dir (mode 0600): run the
 * command as the installation's account. A revocation that FAILS (a store this
 * account cannot open throws at import, before anything is written; a busy store
 * or any other runtime error throws inside revokeAccountAccess, which only logs it)
 * is surfaced, never read as "no root session was open": the activity row says
 * `revocation_failed: true`, then the door THROWS `install.step_failed` — the CLI
 * exits non-zero. A reset's new password is already durable at that point; the
 * message says to re-run `--end-sessions`.
 *
 * Gate: test/unit/root_password_cli_native.test.ts.
 */

import { readMatrixKeyForUpdate, updateMatrixKeysData } from '../db/matrix_write.ts';
import { withTransaction } from '../db/postgres.ts';
import { refuseInstall } from '../install/refuse.ts';
import { hashRootPassword } from '../install/root_pw.ts';
import { type AccountRevocation, revokeAccountAccess } from './revocation.ts';

const USERS_TABLE = 'matrix_users';
const USERS_SECTION_TIPO = 'dd128';
const ROOT_SECTION_ID = -1;
const PASSWORD_COMPONENT = 'dd133';

/** The `action` of a reset's activity row — how a reader finds them. */
export const ROOT_PASSWORD_RESET_ACTION = 'root_password.reset';
/** The `action` of an end-sessions-only run's activity row. */
export const ROOT_SESSIONS_END_ACTION = 'root_sessions.end';

/** Who ran it: the command line has no session, so it is root, from host `cli`. */
export interface RootOperatorActor {
	userId: number;
	host: string;
	via: 'cli';
	/** The OS account that typed the command (absent where the OS will not name it). */
	osUser?: string;
}

export interface RootOperatorOutcome {
	/** Root sessions ended (each with its media marker). */
	sessionsEnded: number;
}

/**
 * Reset root's password to `password` and end every open root session.
 * Throws (typed, nothing written) on a password the policy refuses or a missing
 * root record.
 */
export async function resetRootPassword(
	password: string,
	actor: RootOperatorActor,
): Promise<RootOperatorOutcome> {
	const hash = await hashRootPassword(password);
	await writeRootHash(hash);
	const revocation = revokeAccountAccess(ROOT_SECTION_ID, 'root_password_reset', {
		callerAudits: true,
	});
	await recordOperatorRun(actor, 'SAVE', PASSWORD_COMPONENT, {
		msg: 'Root password reset by the operator command line',
		action: ROOT_PASSWORD_RESET_ACTION,
		section_tipo: USERS_SECTION_TIPO,
		section_id: ROOT_SECTION_ID,
		...(await revocationFacts(revocation)),
	});
	refuseFailedRevocation(revocation, 'Root password reset, but');
	return { sessionsEnded: revocation.sessions };
}

/** End every open root session (and its media marker). Writes no record. */
export async function endRootSessions(actor: RootOperatorActor): Promise<RootOperatorOutcome> {
	const revocation = revokeAccountAccess(ROOT_SECTION_ID, 'root_sessions_end', {
		callerAudits: true,
	});
	const { LOGIN_ACTIVITY_TIPO } = await import('./auth.ts');
	await recordOperatorRun(actor, 'LOG OUT', LOGIN_ACTIVITY_TIPO, {
		msg: 'Root sessions ended by the operator command line',
		action: ROOT_SESSIONS_END_ACTION,
		cause: 'operator',
		mode: 'operator',
		...(await revocationFacts(revocation)),
	});
	refuseFailedRevocation(revocation, '');
	return { sessionsEnded: revocation.sessions };
}

/** The activity facts of step 3: the counts, and — only when it threw — that it FAILED. */
async function revocationFacts(revocation: AccountRevocation): Promise<{
	sessions_ended: number;
	jobs_stopped: number;
	revocation_failed?: true;
}> {
	// Awaited BEFORE `failed` is read: a job family that throws sets it.
	const jobs = await revocation.jobs;
	const facts = { sessions_ended: revocation.sessions, jobs_stopped: jobs };
	return revocation.failed ? { ...facts, revocation_failed: true } : facts;
}

/**
 * Step 3 failed: refuse loudly (the CLI exits non-zero). revokeAccountAccess never
 * throws — its zero would otherwise read as "no root session was open".
 */
function refuseFailedRevocation(revocation: AccountRevocation, prefix: string): void {
	if (!revocation.failed) return;
	const lead = prefix === '' ? 'Ending' : `${prefix} ending`;
	refuseInstall(
		'install.step_failed',
		`${lead} root's sessions and jobs FAILED (see the [revocation] line above) — some may still be live. Re-run \`bun run root:password --end-sessions\` as the installation's account.`,
	);
}

/** Step 2: the hash under root's row lock. A missing root record is refused, nothing written. */
async function writeRootHash(hash: string): Promise<void> {
	await withTransaction(async () => {
		const stored = await readMatrixKeyForUpdate(
			USERS_TABLE,
			USERS_SECTION_TIPO,
			ROOT_SECTION_ID,
			'string',
			PASSWORD_COMPONENT,
		);
		if (stored === null) {
			refuseInstall(
				'install.state_conflict',
				'Root user not found — this database holds no root record',
			);
		}
		const written = await updateMatrixKeysData(USERS_TABLE, USERS_SECTION_TIPO, ROOT_SECTION_ID, [
			{
				column: 'string',
				key: PASSWORD_COMPONENT,
				value: [{ id: 1, value: hash, lang: 'lg-nolan' }],
			},
		]);
		if (written !== 1) {
			refuseInstall('install.state_conflict', 'Root user not found — nothing was written');
		}
	});
}

/** Step 4: the run's activity row — facts only, never a credential. Best-effort (logActivity). */
async function recordOperatorRun(
	actor: RootOperatorActor,
	what: 'SAVE' | 'LOG OUT',
	tipo: string,
	facts: { msg: string; action: string; sessions_ended: number; [key: string]: unknown },
): Promise<void> {
	const { logActivity } = await import('../api/handlers/activity_log.ts');
	await logActivity({
		what,
		tipo,
		userId: actor.userId,
		host: actor.host,
		data: {
			...facts,
			via: actor.via,
			...(actor.osUser === undefined ? {} : { os_user: actor.osUser }),
		},
	});
}
