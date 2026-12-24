/**
 * THE REVOCATION SEAM — ending an account's access, once, after a COMMIT.
 *
 * Three stores hold a live credential for one account, and until 2026-08-28 they were
 * revoked separately, or not at all:
 *
 *   1. the SESSIONS table — the token the browser replays;
 *   2. the MEDIA MARKER set — a zero-byte file the WEB SERVER stat()s. No engine
 *      process is in the media byte path, so unlinking that marker is the ONLY thing
 *      that can take the `dedalo_media_auth` cookie away; a session ended without its
 *      marker leaves the cookie reading the entire digitised archive;
 *   3. the PENDING RECOVERY CODES — a code in flight rewrites the password on
 *      possession of a mailbox alone, so it outlived every transition meant to stop it.
 *
 * This module owns all three, and it is DELIBERATELY NOT `session_media.ts`: that
 * module is the session↔marker projection (a mechanism), while this one is the
 * authorization event (a policy). Splitting them is also what keeps the import graph
 * acyclic — `permissions.ts` may statically import THIS, and this may lazily reach back
 * into `permissions.ts` for the cache clears, with no static cycle.
 *
 * ── THE LANE (2026-08-28, reviewer must-fix 1) ────────────────────────────────
 *
 * A revocation is DESTRUCTIVE and NON-IDEMPOTENT-IN-INTENT: it deletes session rows,
 * unlinks filesystem markers and burns recovery codes. It therefore rides
 * `registerCommitAction` (postgres.ts) — the COMMIT-ONLY lane — and never
 * `deferPostTransaction`, whose documented contract is idempotent cache invalidation
 * and which replays on ROLLBACK too. The first shape of this seam hung off the cache
 * clear and inherited its lane: a save that ROLLED BACK still logged every session of
 * the account out, so an admin whose password edit FAILED had destroyed the target's
 * sessions anyway, and the audit trail said an edit happened that did not. The observer
 * cascade moved to `registerCommitAction` for exactly this reason (W12).
 *
 * When no transaction is ambient, `registerCommitAction` returns false and the caller
 * owns the action — it runs inline, which is correct: the write already landed and
 * there is nothing left to roll back.
 *
 * ── THE ORDER (reviewer must-fix 2) ───────────────────────────────────────────
 *
 * Every deletion path is MARKER FIRST, ROW SECOND, and that order is enforced one level
 * down, inside `session_store.ts`, so no caller can get it wrong. Reversing it matters
 * because the two stores fail in opposite directions: delete-then-unlink means a crash
 * in between leaves NO session row and a LIVE marker — and the web server never consults
 * the session store, so that cookie keeps read access to the whole digitised archive,
 * permanently, with nothing left to name it. Unlink-then-delete means a crash leaves a
 * session that still works, which the next request, the next logout or the periodic
 * sweep ends properly.
 *
 * ── WHAT IS ALREADY IN FLIGHT (reviewer must-fix 8) ───────────────────────────
 *
 * A request that is already PAST the dispatch boundary COMPLETES WITH THE AUTHORITY IT
 * RESOLVED THERE. This is ACCEPTED, deliberately: the principal and the session flags
 * are read once per request (request_context.ts) so one request cannot see two different
 * answers to "who is this" halfway through a save; re-checking mid-request would mean a
 * transaction that authorized a write at statement 3 and refused it at statement 7,
 * leaving a half-written record. The window is ONE REQUEST long — the next request
 * presents a token whose row is gone and is refused at the door, and the media cookie is
 * already dead because its marker was unlinked before the row — and a response of that
 * request cannot mint a new one: the lazy re-key claims the key only on a row that still
 * exists (session_media.ts claimMissingSessionMediaKey, RCY-164).
 *
 * A LOGIN IN FLIGHT IS NOT THAT CASE (RCX-050): the row it creates is NEW, so "the next
 * request's row is gone" did not hold for it — it outlived the revocation for the whole
 * session TTL. Closed at the INSERT: this seam bumps the session store's revocation epoch
 * before it deletes, and a login mints only at the epoch it read before its account read
 * (session_store.ts createSessionAtEpoch; auth.ts mintLoginSession re-reads the account
 * and retries once on a moved epoch).
 *
 * A BACKGROUND JOB IS STOPPED (RDA-915, owner ruling 2026-12-24). It carries the Principal
 * it was launched with for its whole life, so a bulk change of a revoked account went on
 * with its authority. The revocation now stops EVERY queued or running job of the account
 * through the jobs' own cooperative cancel: the job manager (media/jobs.ts stopJobsOfUser —
 * tools, importers, transcodes, exports, maintenance), the publication queue
 * (diffusion_bridge/account_runs.ts) and what a tool runs in a service of its own, the agent
 * turns of the site builder (tools/account_work.ts → ToolServerModule.onAccountRevoked). A person's OWN password change does the same, although
 * their acting session is kept, and a job that itself writes its owner's account stops too.
 * What a job committed stays; it ends at its next checkpoint, not mid-write. A job running
 * in ANOTHER process sharing the processes dir stops at that process's next beat (a minute).
 * One thing is left (engineering/PRODUCTION.md §14): a request already past the boundary
 * that submits its job AFTER the stop.
 *
 * Gates: test/unit/account_revocation_native.test.ts (transitions × survivals, the lane,
 * the order), test/unit/revocation_activity_native.test.ts (one leg per job family), test/unit/dd128_write_census_tripwire.test.ts (the REACH census: every
 * record-write door either reaches this seam or carries an enumerated PENDING row).
 */

import { deferPostTransaction, registerCommitAction } from '../db/postgres.ts';
import { cancelAccountRuns } from '../diffusion_bridge/account_runs.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { emit } from '../log/emit.ts';
import { mediaJobs } from '../media/jobs.ts';
import { stopAccountToolWork } from '../tools/account_work.ts';
import { currentPrincipal, currentRequestContext, currentSession } from './request_context.ts';
import { accountRevocationSuppressedBy } from './revocation_scope.ts';
import { endUserSessionsDetail } from './session_media.ts';
import { bumpRevocationEpoch, deleteUserPasswordResets } from './session_store.ts';

/** dd128 — the users section. Named here so this module imports no ontology layer. */
export const USERS_SECTION_TIPO = 'dd128';
/** dd234 — the profiles section, whose dd774 grants feed the permission caches. */
export const PROFILES_SECTION_TIPO = 'dd234';

/**
 * The dd128 components whose write is an IDENTITY or AUTHORITY transition. Exported so
 * every gate derives its transition matrix from the code instead of restating it (a new
 * trigger cannot be added without a row).
 *
 *  dd131 Active account   — the operator's only non-destructive revocation.
 *  dd132 Username         — the session row carries the username; a rename is a new
 *                           identity, and the old sessions still speak the old one.
 *  dd133 Password         — "this account is compromised, change its password" is the
 *                           standard operator reflex, and it revoked NOTHING.
 *  dd134 Recovery email   — where the password-recovery code is mailed: whoever holds
 *                           it holds the password (RCY-160, owner ruling E8 2026-12-11
 *                           — WC-2026-12-13-recovery-email-current-password). A change
 *                           ends the account's other sessions and drops its pending
 *                           recovery codes like a password change; the self-service
 *                           change also proves the current password, and the PREVIOUS
 *                           address is told after COMMIT — both owned by
 *                           security/recovery_email_change.ts, not by this seam.
 *  dd244 Security admin   — the AUTHORITY transition. Since 2026-09-03 no route reads
 *                           the session row's login-time `is_global_admin` stamp any
 *                           more (the two that did — the thesaurus dump download and
 *                           /api/v1/counters — resolve the Principal per request
 *                           through security/session_gate.ts, SEC-14), so a demotion
 *                           reaches every surface on the next request WITHOUT this
 *                           row. It stays a transition on principle: losing global
 *                           administration is the S-6 revocation event, and ending
 *                           the session is the belt for the ONE request already in
 *                           flight with the old authority (see the header) and for
 *                           anything a future reader might snapshot again.
 *
 * DELIBERATELY NOT HERE — dd1725 (profile), dd515 (developer flag) and dd170
 * (projects). Those are re-resolved per request through `resolvePrincipal` /
 * `getPermissionsTable`, whose caches the same reaction drops, so the change takes
 * effect on the next request without logging the person out mid-edit. Ending
 * sessions for those three would be a mass logout every time an administrator
 * adjusts a project assignment — a real harm bought for no revocation.
 *
 * VALUE-BLIND, on purpose: the seam is reached with the coordinates of the write, never
 * its value. So ANY dd131 write revokes, including a flip back to Yes. A redundant
 * revocation costs a re-login; a missed one leaves a live attacker.
 */
export const ACCOUNT_TRANSITION_COMPONENTS: ReadonlySet<string> = new Set([
	'dd131',
	'dd132',
	'dd133',
	'dd134',
	'dd244',
]);

/** What one revocation actually took away — logged, and asserted by the gate. */
export interface AccountRevocation {
	userId: number;
	/** Sessions deleted (the kept acting session is not counted). */
	sessions: number;
	/** Pending password-reset rows deleted. */
	resets: number;
	/**
	 * Background jobs of the account told to stop (RDA-915): settles once every job family
	 * has answered, and never rejects — a family that threw sets `failed`.
	 */
	jobs: Promise<number>;
	/** The token hash kept alive, when the actor revoked their own account. */
	keptTokenHash: string | null;
	/**
	 * The revocation THREW part-way (logged): `sessions`/`resets` are then NOT "none
	 * were open" — the account's access may still be live. The write doors only log it
	 * (best-effort, below); a door whose whole job is the revocation (the operator CLI,
	 * root_password_reset.ts) must surface it.
	 */
	failed: boolean;
	/**
	 * Settles when the Activity 'LOG OUT' row of this revocation is written, or when it is
	 * known that nothing was taken and there is none (auditRevocation). Absent when the
	 * caller writes its own row (`callerAudits`) or no account was addressed. Awaitable by a
	 * gate; the seam itself never waits on it.
	 */
	activity?: Promise<void>;
}

/** Options of revokeAccountAccess. */
export interface RevokeOptions {
	keepActingSession?: boolean;
	keepTokenHash?: string | null;
	/** The acting user (default: the request scope's principal, when any). */
	by?: number | null;
	/** The caller writes its own Activity row for this revocation (root_password_reset). */
	callerAudits?: boolean;
}

/**
 * END AN ACCOUNT'S ACCESS — the ONE function every account transition reaches.
 *
 * Deactivate, delete, a password change through ANY door and a global-admin demotion all
 * arrive here. It is BEST-EFFORT and never throws: it runs after the write it reacts to
 * is already durable, and a failure to revoke must be shouted in the log rather than
 * turned into a rolled-back edit the operator will simply repeat.
 *
 * SELF PASSWORD CHANGE — THE RULE. The ACTING session survives its own account's
 * transition; every OTHER session of that account dies. Killing the session a curator is
 * using to change their own password is hostile and teaches people not to change
 * passwords; leaving the other sessions alive is precisely the compromise case, because
 * "someone else is logged in as me" is why the password is being changed. The acting
 * session is identified by the request scope's own token hash and only when it belongs
 * to the account being revoked, so an ADMIN changing someone else's password keeps
 * nothing — every session of the target dies, which is the operator reflex the audit
 * found revoking nothing at all.
 *
 * `keepTokenHash` — when given (`null` included) it WINS over the request scope: the
 * commit-lane scheduler resolves the acting session while the scope is live and hands
 * the answer down, because by the time the commit queue drains the scope may be gone.
 */
export function revokeAccountAccess(
	userId: number,
	reason: string,
	options: RevokeOptions = {},
): AccountRevocation {
	const outcome: AccountRevocation = {
		userId,
		sessions: 0,
		resets: 0,
		jobs: NO_JOBS,
		keptTokenHash: null,
		failed: false,
	};
	// A non-integer id addresses no account. The seam is reached from write doors
	// that receive `Number(request.sectionId)`, and the temporal / search-preset
	// doors carry client sentinels that coerce to NaN — a NaN would go straight into
	// a sqlite bind. Refuse it here rather than at every call site.
	if (!Number.isInteger(userId)) return outcome;
	if (accountRevocationSuppressedBy() !== undefined) return outcome;
	if (executeAccountRevocation(userId, reason, options, outcome) === null) {
		outcome.failed = true;
	}
	// AFTER the credentials, and whatever became of them: a session store that failed is
	// no reason to let the account's jobs go on.
	outcome.jobs = stopAccountJobs(userId, reason, outcome);
	if (options.callerAudits !== true) scheduleRevocationAudit(reason, outcome, options);
	return outcome;
}

/** The answer of a revocation that addressed no account. */
const NO_JOBS: Promise<number> = Promise.resolve(0);

/**
 * Stop every background job of the account, one family after the other; the families are
 * the stores a job can live in. The job manager answers in this same step; a publication
 * run is cancelled in the database; a tool's own service is asked last, over its transport.
 */
async function stopAccountJobs(
	userId: number,
	reason: string,
	outcome: AccountRevocation,
): Promise<number> {
	let stopped = 0;
	for (const stop of [
		() => mediaJobs.stopJobsOfUser(userId),
		() => cancelAccountRuns(userId),
		() => stopAccountToolWork(userId),
	]) {
		const count = await stopJobFamily(userId, stop);
		if (count === null) outcome.failed = true;
		stopped += count ?? 0;
	}
	if (stopped > 0) {
		emit({
			severity: 'warn',
			subsystem: 'revocation',
			event: 'account_jobs_stopped',
			fields: { user_id: userId, jobs: stopped, reason },
		});
	}
	return stopped;
}

/** How many jobs one store stopped; null when it could not be asked (reported). */
async function stopJobFamily(
	userId: number,
	stop: () => number | Promise<number>,
): Promise<number | null> {
	try {
		return await stop();
	} catch (error) {
		reportDegraded('revocation', 'account_jobs_stop_failed', error, { user_id: userId });
		return null;
	}
}

function executeAccountRevocation(
	userId: number,
	reason: string,
	options: RevokeOptions,
	outcome: AccountRevocation,
): true | null {
	try {
		const keepTokenHash = resolveKeptTokenHash(userId, options);
		// EPOCH FIRST (RCX-050): a login that read this account before now mints no
		// session after this point (session_store.ts createSessionAtEpoch).
		bumpRevocationEpoch();
		// MARKER FIRST, ROW SECOND — the order is owned by session_media/session_store.
		outcome.sessions = endUserSessionsDetail(userId, keepTokenHash);
		outcome.keptTokenHash = keepTokenHash ?? null;
		outcome.resets = deleteUserPasswordResets(userId);
		reportRevocation(reason, outcome);
		return true;
	} catch (error) {
		reportDegraded('revocation', 'account_revoke_failed', error);
		return null;
	}
}

/** The acting user: the explicit `by`, else the request scope's principal (null: none). */
function revocationActor(options: RevokeOptions): number | null {
	if (options.by !== undefined) return options.by;
	return currentPrincipal()?.userId ?? null;
}

/**
 * Schedule the revocation's Activity row (auditRevocation) — only when something was
 * taken or the revocation failed, so an ordinary user edit writes nothing.
 */
function scheduleRevocationAudit(
	reason: string,
	outcome: AccountRevocation,
	options: RevokeOptions,
): void {
	// Who and from where are read NOW, while the request scope is live.
	const by = revocationActor(options);
	const clientIp = currentRequestContext()?.clientIp;
	// Every caller is post-commit today; were a transaction ever ambient, the row
	// waits for its COMMIT (the seam's own lane) rather than joining it.
	const write = (): void => {
		outcome.activity = auditRevocation(reason, outcome, by, clientIp);
	};
	if (!registerCommitAction(write)) write();
}

/**
 * THE REVOCATION'S ACTIVITY ROW — 'LOG OUT' (dd42 code 2) on the login tipo, WHO = the
 * account that lost its access (it WAS logged out), `by` = who caused it (null: no
 * request scope — a reset, a job, the CLI). Counts only: never a token, never a code.
 * Written only when something was taken or the revocation failed, so an ordinary user
 * edit writes nothing. Never awaited by the seam.
 */
async function auditRevocation(
	reason: string,
	outcome: AccountRevocation,
	by: number | null,
	clientIp: string | undefined,
): Promise<void> {
	const jobs = await outcome.jobs;
	if (outcome.sessions + outcome.resets + jobs === 0 && !outcome.failed) return;
	const { logActivity, hostFromClientIp } = await import('../api/handlers/activity_log.ts');
	const { LOGIN_ACTIVITY_TIPO } = await import('./auth.ts');
	await logActivity({
		what: 'LOG OUT',
		tipo: LOGIN_ACTIVITY_TIPO,
		userId: outcome.userId,
		host: hostFromClientIp(clientIp),
		data: {
			msg: outcome.failed ? 'Access revocation FAILED' : 'Access revoked',
			cause: 'revocation',
			reason,
			user_id: outcome.userId,
			by,
			sessions_ended: outcome.sessions,
			resets_dropped: outcome.resets,
			jobs_stopped: jobs,
			acting_session_kept: outcome.keptTokenHash !== null,
			failed: outcome.failed,
		},
	});
}

/**
 * WHICH SESSION, IF ANY, SURVIVES — the self-password-change rule in one place.
 *
 * An explicit `keepTokenHash` (`null` included) WINS: the commit-lane scheduler resolves
 * the acting session while the request scope is live and hands the answer down, because
 * by the time the commit queue drains the scope may be gone. Otherwise the acting
 * session is read from the request scope, and kept ONLY when it belongs to the account
 * being revoked — `currentSession()` is undefined outside a request scope (a CLI, timer
 * work) and null inside a job-manager job (its pinned context carries no session,
 * media/jobs.ts JobRunScope — a background import included), and then nothing is kept,
 * which is the safe answer.
 */
function resolveKeptTokenHash(userId: number, options: RevokeOptions): string | undefined {
	if (options.keepTokenHash !== undefined) return options.keepTokenHash ?? undefined;
	if (options.keepActingSession === false) return undefined;
	return actingSessionHashFor(userId);
}

/**
 * The CURRENT request's session token hash, but only when that session belongs to
 * `userId` — the one place "is the actor the account being revoked?" is decided.
 *
 * Undefined outside a request scope (a CLI, timer work), inside a background job (its
 * pinned context's session is null) and for anybody else's account: an ADMIN changing someone else's password keeps nothing.
 */
function actingSessionHashFor(userId: number): string | undefined {
	const acting = currentSession();
	if (acting === null || acting === undefined) return undefined;
	return acting.userId === userId ? acting.tokenHash : undefined;
}

/**
 * Say what was still live. An operator revoking a compromised account must be able to
 * SEE it — never the token, never the code, counts only. Silent when there was nothing
 * to take, so an ordinary edit does not fill the log.
 */
function reportRevocation(reason: string, outcome: AccountRevocation): void {
	if (outcome.sessions === 0 && outcome.resets === 0) return;
	const kept = outcome.keptTokenHash === null ? '' : ', the acting session kept';
	console.warn(
		`[revocation] ${reason}: user_id=${String(outcome.userId)} — ${String(outcome.sessions)} session(s) ended, ${String(outcome.resets)} pending recovery code(s) dropped${kept}.`,
	);
}

/**
 * The RECORD-level twin: a deleted (or emptied) user record ends that account's access.
 *
 * A no-op for any other section, so the delete doors call it unconditionally rather than
 * each re-deciding what a users section is. Deleting a user dropped the security caches
 * and left the session row and its media marker untouched: the token still resolved, and
 * the re-resolved Principal was NOT zero-access.
 */
export function revokeDeletedAccountAccess(
	sectionTipo: string,
	sectionId: number,
	reason: string,
): AccountRevocation | null {
	if (sectionTipo !== USERS_SECTION_TIPO) return null;
	if (!Number.isInteger(sectionId)) return null;
	// A deleted account has no acting session to protect: the record is gone.
	return revokeAccountAccess(sectionId, reason, { keepActingSession: false });
}

/**
 * THE RECORD-DELETE REACTION (RCY-044 / RCX-143) — the record-level twin of
 * reactToRecordComponentWrite, on the same two lanes, called by the delete
 * ENGINES (section/record/delete_record.ts deleteSectionRecord /
 * deleteSectionData) from INSIDE the transaction that removes or empties the
 * record:
 *
 *   - lane 1, the security caches (users / profiles section only): replays on
 *     ROLLBACK too (over-invalidation costs a rebuild);
 *   - lane 2, the deleted account's revocation (users section only): on the
 *     COMMIT of THAT record's delete — never later, never for a rolled-back one.
 *
 * It used to run once, in the delete DOOR, after its whole target loop: a throw
 * at target K (a deadlock, a timeout, any refusal) left targets 1..K-1 deleted
 * and committed with every session, media marker and recovery code alive, and
 * every engine caller outside the door (the TLD cascade, the hierarchy tool, a
 * dataframe cascade wipe) revoked nothing at all. Hanging it on the engine's own
 * transaction makes it per record and door-independent by construction; inside
 * an ambient outer transaction it follows THAT commit, as every commit action does.
 */
export async function reactToRecordDelete(
	sectionTipo: string,
	sectionId: number,
	reason: string,
): Promise<void> {
	if (sectionTipo !== USERS_SECTION_TIPO && sectionTipo !== PROFILES_SECTION_TIPO) return;
	// Dynamic ON PURPOSE — permissions.ts statically imports this module (see
	// reactToRecordComponentWrite); awaited here so the queued action is synchronous.
	const { invalidateSecurityCachesForSection } = await import('./permissions.ts');
	const clearCaches = (): void => invalidateSecurityCachesForSection(sectionTipo);
	if (!deferPostTransaction(clearCaches)) clearCaches();
	if (sectionTipo !== USERS_SECTION_TIPO) return;
	const revoke = (): void => {
		revokeDeletedAccountAccess(sectionTipo, sectionId, reason);
	};
	if (!registerCommitAction(revoke)) revoke();
}

/**
 * THE WRITE-DOOR REACTION — cache invalidation AND revocation, on their OWN lanes.
 *
 * Called from the record-write chokepoint (`section_record/record_write.ts`, beside
 * `fireSaveEvent`) with the coordinates of the keys a write just persisted. Everything
 * about which components matter is decided HERE, so a door only has to say what it
 * wrote — which is the point: `persistRecordKeys` called NO invalidation at all, so
 * every account transition written through it (both time-machine restore doors,
 * tool_propagate_component_data, translation, the observer mirror) revoked nothing AND
 * left the security caches stale.
 *
 * TWO LANES, NOT ONE, and that is the whole point of this function:
 *
 *   - the permission-CACHE clears ride `deferPostTransaction`. They are idempotent and
 *     must replay on ROLLBACK too: over-invalidation costs a rebuild, a skipped
 *     invalidation serves a stale grant for the process lifetime (S1-14).
 *   - the REVOCATION rides `registerCommitAction`. It is destructive, it must run once,
 *     and it must not run at all if the write rolled back.
 *
 * The two used to be one call on the cache lane. That is reviewer must-fix 1.
 */
export async function reactToRecordComponentWrite(
	sectionTipo: string,
	sectionId: number,
	componentTipos: readonly string[],
	door: string,
): Promise<void> {
	if (sectionTipo !== USERS_SECTION_TIPO && sectionTipo !== PROFILES_SECTION_TIPO) return;
	if (componentTipos.length === 0) return;
	// De-duplicate: a multi-key write (the audit stamps ride along) can name the same
	// component twice, and a revocation logged twice reads like two events.
	const tipos = [...new Set(componentTipos)];

	// --- lane 1: the security caches (idempotent, replays on ROLLBACK too) ---
	// The import is awaited HERE, not inside the queued action: `deferPostTransaction`
	// requires a SYNCHRONOUS action, and a floating async continuation queued into it
	// would clear the cache at an unspecified moment after the transaction settled.
	// Dynamic ON PURPOSE — `permissions.ts` statically imports THIS module (the second
	// reach, for the locator-removal door), so a static edge back would close an import
	// cycle (import_scc_tripwire); a dynamic edge is lazy and cannot throw at
	// module-evaluation time.
	try {
		// `clearSecurityCachesForWrite`, NOT `invalidatePermissionsForWrite`: the latter
		// also schedules a revocation, and this action rides the lane that REPLAYS ON
		// ROLLBACK. The revocation is scheduled separately, below, on the commit lane.
		const { clearSecurityCachesForWrite } = await import('./permissions.ts');
		const clearCaches = (): void => {
			for (const tipo of tipos) clearSecurityCachesForWrite(sectionTipo, tipo, sectionId);
		};
		if (!deferPostTransaction(clearCaches)) clearCaches();
	} catch (error) {
		reportDegraded('revocation', 'security_cache_invalidation_failed', error);
	}

	// --- lane 2: the revocation (destructive, COMMIT-ONLY) ---
	scheduleAccountTransitionRevocation(sectionTipo, sectionId, tipos, door);
}

/**
 * The components of this write that ARE account transitions — empty when the write is
 * not one, and empty when the seam is suppressed.
 *
 * The non-integer guard belongs here rather than at four call sites: the seam is reached
 * from write doors that receive `Number(request.sectionId)`, and the temporal /
 * search-preset doors carry client sentinels that coerce to NaN, which would go straight
 * into a sqlite bind.
 */
function accountTransitionTriggers(
	sectionTipo: string,
	sectionId: number,
	componentTipos: readonly string[],
): string[] {
	if (sectionTipo !== USERS_SECTION_TIPO) return [];
	if (!Number.isInteger(sectionId)) return [];
	if (accountRevocationSuppressedBy() !== undefined) return [];
	return componentTipos.filter((tipo) => ACCOUNT_TRANSITION_COMPONENTS.has(tipo));
}

/**
 * Queue the revocation for an account transition on the COMMIT-ONLY lane.
 *
 * The suppression scope and the acting session are read HERE, at schedule time, rather
 * than inside the queued action: both are AsyncLocalStorage reads, and the commit queue
 * drains in `withTransaction`'s finally, OUTSIDE the transaction context. Capturing them
 * at the call site is what makes the answer identical whether the seam runs inline (no
 * ambient transaction) or one tick later on the commit lane.
 */
export function scheduleAccountTransitionRevocation(
	sectionTipo: string,
	sectionId: number,
	componentTipos: readonly string[],
	door: string,
): void {
	const triggers = accountTransitionTriggers(sectionTipo, sectionId, componentTipos);
	if (triggers.length === 0) return;
	// Resolved HERE, while the request scope is live — the same helper the inline path
	// uses, so the two agree by construction rather than by two copies of the rule.
	const keepTokenHash: string | null = actingSessionHashFor(sectionId) ?? null;
	const by = currentPrincipal()?.userId ?? null;
	const reason = `${sectionTipo}/${triggers.join('+')} write (${door})`;
	const revoke = (): void => {
		revokeAccountAccess(sectionId, reason, { keepTokenHash, by });
	};
	if (!registerCommitAction(revoke)) revoke();
}
