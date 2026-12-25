/**
 * THE /health BODY — pure, so the contract it carries can be gated without
 * booting a server (server.ts owns the status code and the DB probe).
 *
 * WHY IT IS ITS OWN MODULE (2026-08-24). This payload is not only a liveness
 * ping: it is the ONLY thing the code-update panel can still read across the
 * restart it just triggered — the job-frame stream dies with the process by
 * design. The panel's "updated vs rolled back" verdict is computed from these
 * bytes, so they are a client contract, and a client contract with no gate is
 * how `version` came to be the verdict for an install where the version cannot
 * change (the dev channel). `install_digest` is the token that does move.
 *
 * Leaf module: no config, no DB, no fs (type-only imports).
 */

import type { CacheChannelState } from '../db/postgres.ts';
import type {
	BootSchemaStateName,
	DataVersionState,
	UpdateRunFacts,
} from '../update/boot_state.ts';
import type { ReleaseKind } from '../update/release_identity.ts';

export interface HealthPayload {
	result: 'ok' | 'error';
	entity: string;
	/**
	 * The running engine's RELEASE IDENTITY (release_identity.ts): `X.Y.Z` for an
	 * exact stable tag, `X.Y.Z-(alpha|beta|rc).N` for an exact prerelease tag,
	 * `X.Y.Z.dev` for anything untagged (WC-2026-10-15-release-identity-from-tag).
	 * Opaque to a reader that orders: the data triple is never parsed out of it.
	 */
	version: string;
	/**
	 * Which of the three kinds `version` is — so a reader never infers it from
	 * the string's shape. OPTIONAL on the wire: a server predating the release
	 * identity omits it, and a mid-restart poll may still be talking to one.
	 */
	release_kind?: ReleaseKind;
	db: 'ok' | 'down';
	/**
	 * sha256 of the archive this tree was installed from (install_stamp.ts), or
	 * null on a dev checkout / an install predating stamps. ALWAYS present: a
	 * client that cannot tell "no digest" from "key absent" would read a missing
	 * key as a changed one. It names a public archive published next to its own
	 * `.sha256` sidecar, so it discloses nothing the release URL does not.
	 */
	install_digest: string | null;
	request_id: string;
	/** Dev-mode-only, opaque; present only when a fingerprint was computed. */
	test_database?: string | null;
	/**
	 * This boot's migration run (update audit 2026-10-29, U-01): `failed` turns
	 * the probe red — a tree whose schema did not land is not healthy, and a red
	 * probe is what keeps a pending code update from passing as a success.
	 * `skipped`: no run in this process (smoke boot). `waiting`: the HOLDING
	 * listener answers — the boot could not read its database's data version, so
	 * it serves only /health until the boot is done (the read, the migrations it
	 * then runs, the rest of the boot) — red, not needs_human (the process goes on
	 * by itself once the database answers), with `no_rollback`. Optional on the
	 * wire: a server predating it omits the key.
	 */
	boot_schema?: BootSchemaStateName;
	/**
	 * Installed data version vs this code's (U-04). `pending`: an "Update data"
	 * is due — reported, not red (it is the normal state between a code update
	 * and its data update). `ahead`: older code over a newer database — red.
	 * `unreachable`: a database of an older major no rung of this engine's
	 * catalog starts from (a v6 database) — red (T2 D08-b).
	 */
	data_version?: DataVersionState;
	/**
	 * Present only when `boot_schema` is `failed`: whether the failed run had
	 * already moved the schema (null = unknown, treated as moved). false → the
	 * update stays pending and the watchdog rolls the code back; true/null → the
	 * update is `needs_restore` and waits for a human (a database restore).
	 */
	boot_schema_moved?: boolean | null;
	/**
	 * The update run in flight, or the last one this process ended (update audit
	 * 2026-10-29, design §3.5). A run applying schema/data is NOT red for it —
	 * `boot_schema` is `skipped` and `data_version` `pending` while it works.
	 * Red in one case: the run ordered its code ROLLED BACK (rollback.ts allowed
	 * it) and this process still runs the target tree — the red probe is what
	 * makes the supervisor's watchdog put the previous tree back.
	 */
	update_run?: UpdateRunFacts;
	/**
	 * Things an operator should act on that do NOT make the probe red. Two:
	 * `cache_notices_undelivered` — this process does not hear the changes other
	 * processes make (db/cache_channel.ts: a pooler in transaction mode, a lost
	 * connection), so its caches can be stale until a restart; and
	 * `legacy_password_accounts` — some accounts still hold a v6 password value
	 * and cannot log in until `bun run dedalo:migrate-passwords` ran (T2 D08-a).
	 * A closed list of names, never a number: the probe answers anyone, and the
	 * count is the boot log's. Absent when there is nothing to say.
	 */
	notices?: HealthNotice[];
	/**
	 * Present (always `true`) only when the probe is red on a fact NO RESTART CAN
	 * CHANGE (RCX-069): the boot migration failed, or the data version is `ahead`
	 * or `unreachable`. A restart re-reads the same database; the supervisor's
	 * watchdog reads THIS key (deploy/dedalo-ts-watchdog.sh) and never loops a
	 * restart on it — one decision, here, instead of a second list of states in
	 * the script. An ordered code rollback is red but not this: the watchdog acts on it.
	 */
	needs_human?: true;
	/**
	 * Present (always `true`) only while the boot HOLDS (`boot_schema: waiting`,
	 * RCY-079 + S3-48): it has not read its data version, so nothing has judged this
	 * code tree — and a migration run an outage cut may already have moved the
	 * schema without recording it. A code rollback now could put older code on that
	 * schema, the one direction a rollback must never go; a restart is harmless (it
	 * re-reads the configuration and holds again). The supervisor's watchdog reads
	 * THIS key (deploy/dedalo-ts-watchdog.sh) and never starts a rollback on it.
	 *
	 * Also while `data_version` is `ahead` (RDA-059): a code restore the operator
	 * confirmed over a newer database boots exactly so, and confirms nothing — its
	 * sentinel stays pending, and undoing it is the human's decision, never the
	 * watchdog's. Not `unreachable`: that tree moved nothing in a database it cannot
	 * read, so the previous code still fits it. Nor when the run itself ordered the rollback.
	 */
	no_rollback?: true;
}

/** The closed vocabulary of {@link HealthPayload.notices}. */
export type HealthNotice = 'legacy_password_accounts' | 'cache_notices_undelivered';

/** Red on a fact a restart re-reads unchanged ({@link HealthPayload.needs_human}). */
export function restartCannotHeal(
	bootSchema: BootSchemaStateName | undefined,
	dataVersion: DataVersionState | null | undefined,
): boolean {
	return (
		bootSchema === 'failed' ||
		dataVersion?.state === 'ahead' ||
		dataVersion?.state === 'unreachable'
	);
}

/** Whether the boot facts make the probe red (see the field comments above). */
function bootFactsRed(
	bootSchema: BootSchemaStateName | undefined,
	dataVersion: DataVersionState | null | undefined,
	rollbackOrdered: boolean,
): boolean {
	return restartCannotHeal(bootSchema, dataVersion) || bootSchema === 'waiting' || rollbackOrdered;
}

/** Green: the database answers and no boot fact is red. */
function isHealthy(options: {
	dbOk: boolean;
	version?: string;
	bootSchema?: BootSchemaStateName;
	dataVersion?: DataVersionState | null;
	updateRun?: UpdateRunFacts | null;
}): boolean {
	const ordered = rollbackOrdered(options.updateRun);
	return options.dbOk && !bootFactsRed(options.bootSchema, options.dataVersion, ordered);
}

/** The run ordered a code rollback and this process still runs the tree it installed. */
function rollbackOrdered(run: UpdateRunFacts | null | undefined): boolean {
	return run?.state === 'ROLLED_BACK_CODE' && run.on_target;
}

export function buildHealthPayload(options: {
	dbOk: boolean;
	entity: string;
	version?: string;
	releaseKind?: ReleaseKind;
	installDigest: string | null;
	requestId: string;
	testDatabase?: string | null;
	bootSchema?: BootSchemaStateName;
	bootSchemaMoved?: boolean | null;
	dataVersion?: DataVersionState | null;
	updateRun?: UpdateRunFacts | null;
	/** Accounts on a non-Argon2 stored password (boot_state.ts); null/undefined = not counted. */
	legacyPasswordAccounts?: number | null;
	/** db/cache_channel.ts cacheChannelState; undefined = not asked. */
	cacheChannel?: CacheChannelState;
}): HealthPayload {
	const healthy = isHealthy(options);
	const notices = healthNotices(options.legacyPasswordAccounts, options.cacheChannel);
	return {
		result: healthy ? 'ok' : 'error',
		entity: options.entity,
		version: options.version ?? '',
		...optional('release_kind', options.releaseKind),
		db: options.dbOk ? 'ok' : 'down',
		install_digest: options.installDigest,
		request_id: options.requestId,
		...optional('test_database', options.testDatabase),
		...optional('boot_schema', options.bootSchema),
		...optional('boot_schema_moved', options.bootSchemaMoved),
		...optional('data_version', options.dataVersion ?? undefined),
		...optional('update_run', options.updateRun ?? undefined),
		...optional('notices', notices),
		...needsHumanFlag(options.bootSchema, options.dataVersion),
		...noRollbackFlag(options),
	};
}

/** RCX-069: `needs_human: true` when a restart cannot heal the boot; else the key is omitted. */
function needsHumanFlag(
	bootSchema: BootSchemaStateName | undefined,
	dataVersion: DataVersionState | null | undefined,
): { needs_human?: true } {
	return restartCannotHeal(bootSchema, dataVersion) ? { needs_human: true } : {};
}

/** `no_rollback: true` while the boot holds (RCY-079 + S3-48) or stands on a newer database (RDA-059). */
function noRollbackFlag(facts: {
	bootSchema?: BootSchemaStateName;
	dataVersion?: DataVersionState | null;
	updateRun?: UpdateRunFacts | null;
}): { no_rollback?: true } {
	const overNewerDatabase =
		facts.dataVersion?.state === 'ahead' && !rollbackOrdered(facts.updateRun);
	return facts.bootSchema === 'waiting' || overNewerDatabase ? { no_rollback: true } : {};
}

/** The notices to serve, or undefined when there is nothing to say (the key is then omitted). */
function healthNotices(
	legacyPasswordAccounts: number | null | undefined,
	cacheChannel: CacheChannelState | undefined,
): HealthNotice[] | undefined {
	const notices: HealthNotice[] = [];
	if ((legacyPasswordAccounts ?? 0) > 0) notices.push('legacy_password_accounts');
	if (cacheChannel === 'undelivered') notices.push('cache_notices_undelivered');
	return notices.length === 0 ? undefined : notices;
}

/**
 * THE WIRE VIEW of the payload: /health answers anyone (supervisors, load
 * balancers, the panel's post-restart poll — no session), so the update facts
 * are cut to what those readers act on (update audit 2026-10-29 review, #17):
 * `update_run` → its `state` (the panel's run_progress), whether it is
 * `terminal` and the `phase` executing now (RCX-040: a poller keeps following a
 * run the SERVER says is not over, however long a phase takes), `data_version`
 * → its `state` (the watchdog's `ahead`). The run id, its target release, owns_boot /
 * on_target and the installed/code version pair are not an anonymous caller's
 * business; `bun run update status` shows them to the operator. The verdict
 * (`result`) is computed from the FULL facts before the cut.
 */
export type HealthWireView = Omit<HealthPayload, 'update_run' | 'data_version'> & {
	update_run?: Pick<UpdateRunFacts, 'state' | 'terminal'> & {
		phase?: UpdateRunFacts['phase'] & {};
	};
	data_version?: Pick<DataVersionState, 'state'>;
};

export function anonymousHealthView(payload: HealthPayload): HealthWireView {
	const { update_run: run, data_version: data, ...rest } = payload;
	return {
		...rest,
		...(run === undefined ? {} : { update_run: runWireView(run) }),
		...(data === undefined ? {} : { data_version: { state: data.state } }),
	};
}

/** The anonymous slice of the run facts: state, terminal, the running phase (omitted between phases). */
function runWireView(run: UpdateRunFacts): NonNullable<HealthWireView['update_run']> {
	return {
		state: run.state,
		terminal: run.terminal,
		...(run.phase === null ? {} : { phase: { kind: run.phase.kind, started: run.phase.started } }),
	};
}

/** `{ [key]: value }`, or nothing when the value is absent — an optional wire key is omitted, never null-filled. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
	return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}
