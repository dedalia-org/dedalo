/**
 * PRECONDITION CLASSES — one table for every maintenance door (update audit
 * 2026-10-29, design §3.4, Phase 2.8; U-15, U-42).
 *
 * The least reversible operations had the weakest gates: a move_* transform or
 * a hierarchy reset ran for any global admin, any time, with no backup, beside a
 * code update. Every door now DECLARES its class here, and the widget
 * dispatcher (area_maintenance/widgets/registry.ts) enforces it before the
 * handler runs — an unclassified door is refused (fail closed), and
 * update_door_precondition_class_tripwire keeps the table equal to the live
 * registry and proves each `destructive_shared` door refuses before it acts.
 *
 *   destructive_shared  irreversible on shared or stored data (design §3.4: the
 *                       ontology replace, move_*, the hierarchy reset, the data
 *                       rung, a code restore) — the SUPERUSER, MAINTENANCE mode,
 *                       a fresh proven database backup (waivable with
 *                       `waive_backup: true`, logged with the user), no update
 *                       run in flight, and the UPDATE_RUN lock held while it
 *                       runs (run/lock.ts — a code update cannot start beside it)
 *   update_run          the door STARTS an update run (run/start.ts), whose own
 *                       preflight / backup / lock are these same rules — the
 *                       SUPERUSER is checked here, at the door, before the run
 *                       fetches a manifest, takes the lock or writes a journal
 *   release_build       publishes code to EVERY consumer of this code master (U-25:
 *                       an archive built from any ref is served integrity-verified)
 *                       — the SUPERUSER only; no maintenance (the live tree is
 *                       untouched). Signing is out by owner decision D-10.
 *   superuser_state     a system-wide switch every user meets (owner ruling D5,
 *                       RC deep RCX-138: maintenance mode, the banner) — the
 *                       SUPERUSER only; no maintenance or backup (it is how
 *                       maintenance is entered and left)
 *   reversible_admin    writes that can be undone or rebuilt (re-registering the
 *                       release's tools, derived assets, settings, dry runs) —
 *                       the dispatcher's maintenance gate (security/permissions.ts
 *                       canAccessMaintenanceArea: the superuser, or a global admin
 *                       or developer granted dd88 at level 2 — T2-O15-2)
 *   read                no write — the same maintenance gate
 *
 * `superuser: true` on a reversible_admin / read door: that door is ALSO the
 * superuser's, refused HERE (enterDoor) before its handler runs (RC deep
 * RCX-295/296) — so the per-door rule table the manual renders from this table
 * (door_class_table.ts → docs/core/areas/area_maintenance.md) is the rule the
 * dispatcher enforces, never a claim beside it.
 *
 * A door that submits a BACKGROUND JOB (`job: true`) cannot keep a lock the
 * request releases on return: the dispatcher checks the rules at submission,
 * and the job body holds the lock itself (`holdUpdateRunLock`) for its whole
 * life. `dryRun` names the option that turns a destructive door into its
 * read-only rehearsal (reversible_admin).
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import { getServerState } from '../resolve/server_state.ts';
import { type Principal, SUPERUSER_ID } from '../security/permissions.ts';
import { IMAGE_UPDATE_OUTSTANDING, requestOutstanding } from './image_update_channel.ts';
import { requireFreshBackup } from './preconditions.ts';
import {
	type BootedTree,
	type RunDoorBlock,
	readableInFlightRun,
	runDoorBlock,
	thisTree,
	updateRunsRoot,
} from './run/journal.ts';
import { tryAcquireUpdateRunLock, type UpdateRunLock } from './run/lock.ts';

export type DoorClass =
	| 'destructive_shared'
	| 'update_run'
	| 'release_build'
	| 'superuser_state'
	| 'reversible_admin'
	| 'read';

export interface DoorDeclaration {
	class: DoorClass;
	/**
	 * destructive_shared: the handler submits a background job that holds the
	 * lock itself — always (`true`), or when the named option is `true`.
	 */
	job?: true | string;
	/**
	 * destructive_shared: the option that makes it a dry run (then
	 * reversible_admin), and what its absence means — the handler's own reading.
	 */
	dryRun?: { option: string; absentMeansDry: boolean };
	/** Why this class, where it is not obvious. */
	reason?: string;
	/** reversible_admin / read: the superuser only, enforced by enterDoor (RCX-295). */
	superuser?: true;
	/**
	 * destructive_shared: the door IS the human remedy for a terminal run's open
	 * order (an ordered code rollback, an unclosed database restore), so those two
	 * blocks do not refuse it — every other destructive door is refused by them
	 * (RCZ-040). Only `update_code.restore_code` (the documented remedy) declares it.
	 */
	remedy?: true;
	/**
	 * reversible_admin / read: the door is a maintenance admin's, but its handler
	 * refuses some requests to anyone but the superuser — the condition, in words
	 * the rendered table prints (RCY-399: a handler-level root rule is never
	 * invisible to the table). The census in maintenance_door_doc_table_native
	 * admits a conditional identity check only in a door that declares this.
	 */
	superuserWhen?: string;
}

const D: DoorDeclaration = { class: 'destructive_shared' };
const DJ: DoorDeclaration = { class: 'destructive_shared', job: true };
const A: DoorDeclaration = { class: 'reversible_admin' };
const R: DoorDeclaration = { class: 'read' };
/** reversible_admin / read doors that are the superuser's (publication hosts: E10). */
const AS: DoorDeclaration = { ...A, superuser: true };
const RS: DoorDeclaration = { ...R, superuser: true };
const MOVE_DRY_RUN = { option: 'dry_run', absentMeansDry: true };

/** `<widget_id>.<action>` → its class. The tripwire keeps it equal to the live registry. */
export const DOOR_CLASSES: Readonly<Record<string, DoorDeclaration>> = Object.freeze({
	// --- destructive_shared (design §3.4) ---
	// move_common.ts: `dry_run !== false` is a dry run
	'move_locator.move_locator': { ...DJ, dryRun: MOVE_DRY_RUN },
	'move_tld.move_tld': { ...DJ, dryRun: MOVE_DRY_RUN },
	'move_to_table.move_to_table': { ...DJ, dryRun: MOVE_DRY_RUN },
	'move_to_portal.move_to_portal': { ...DJ, dryRun: MOVE_DRY_RUN },
	'move_lang.move_lang': { ...DJ, dryRun: MOVE_DRY_RUN },
	'update_data_version.update_data_version': { ...D, job: 'background_running' },
	'add_hierarchy.reset_hierarchies': D,
	'update_code.restore_code': {
		...DJ,
		reason: 'a code restore swaps the tree (D-2: across a data model a human decides)',
		remedy: true,
	},
	'build_database_version.restore_dd_ontology_recovery_from_file': {
		...D,
		reason:
			'recreates the shared table dd_ontology_recovery from a file (dd_ontology is not touched)',
	},
	// --- update_run: the door starts an update run ---
	'update_code.update_code': { class: 'update_run' },
	'update_ontology.update_ontology': { class: 'update_run' },
	'update_code.request_image_update': {
		class: 'update_run',
		reason: 'files the request the host image updater runs (its own backup and swap)',
	},
	'update_code.cancel_image_update_request': {
		class: 'update_run',
		reason: 'withdraws that request',
	},
	// --- release_build (U-25) ---
	'serve_code.build_version_from_git_master': {
		class: 'release_build',
		reason: 'the archive is served to every consumer as integrity-verified (code servers only)',
	},
	// --- reversible_admin ---
	'update_code.delete_restore_point': {
		...AS,
		reason:
			'superuser-gated in code_restore.ts; never touches the live tree (no maintenance, by design)',
	},
	'register_tools.register_tools': {
		...A,
		reason: 're-registering the release’s own tools (design §3.4)',
	},
	'add_hierarchy.install_hierarchies': {
		...A,
		reason: 'additive: activates a hierarchy, replaces nothing',
	},
	'publication_hosts.apply_rules': AS,
	'publication_hosts.rollback_api': AS,
	'publication_hosts.set_host_fields': AS,
	'publication_hosts.remove_host': AS,
	'publication_hosts.push_apis': AS,
	'publication_hosts.reconcile_media_copy': AS,
	'publication_hosts.propose_draft': AS,
	'publication_hosts.save_draft': AS,
	'publication_hosts.remove_draft': AS,
	'publication_hosts.build_kit': AS,
	'publication_hosts.pair_package': AS,
	'dataframe_control.run_fix': A,
	'menu_skip_tipos.save_menu_skip_tipos': A,
	'counters_status.modify_counter': A,
	'counters_status.repair_all_counters': A,
	'counters_status.reconcile_media_counters': A,
	'media_control.rebuild_media_index': { ...A, reason: 'a derived index, rebuildable' },
	'media_control.set_media_access_mode': {
		class: 'superuser_state',
		reason:
			'opens or closes every media file to the web server, for every user; root-only (RCY-399)',
	},
	'diffusion_server_control.cancel_process': A,
	'diffusion_server_control.requeue_job': A,
	'diffusion_server_control.purge_jobs': A,
	'diffusion_server_control.set_scheduler': A,
	'diffusion_server_control.retry_pending_deletions': A,
	'make_backup.make_psql_backup': {
		...AS,
		reason:
			'a FORCED full pg_dump of the live database with no deadline on the 2-slot maintenance lane: queued without limit by any admin it starved the superuser’s update/backup jobs and filled the backup volume (RCY-226)',
	},
	'check_config.set_maintenance_mode': {
		class: 'superuser_state',
		reason:
			'the switch the destructive class requires; root-only (D5); not turned off under a run or a destructive operation (refuseLiftedUnderWork)',
	},
	'check_config.set_notification': {
		class: 'superuser_state',
		reason: 'the site-wide banner every user sees; root-only (D5)',
	},
	'runtime_info.clear_cache_files': A,
	'runtime_info.clear_session_files': A,
	'unit_test.create_test_record': A,
	'unit_test.long_process_stream': A,
	'config_areas.save_config_areas': A,
	'database_info.analyze_db': A,
	'database_info.analyze_statistics': A,
	'database_info.consolidate_tables': A,
	'database_info.rebuild_user_stats': A,
	'database_info.optimize_tables': A,
	'database_info.rebuild_db_functions': {
		...A,
		reason: 'derived assets from the declared definitions',
	},
	'database_info.rebuild_db_constraints': {
		...A,
		reason: 'derived assets from the declared definitions',
	},
	'database_info.rebuild_db_indexes': {
		...A,
		reason: 'derived assets from the declared definitions',
	},
	'database_info.recreate_db_assets': {
		...A,
		reason: 'derived assets from the declared definitions',
	},
	'database_info.backfill_search_stores': { ...A, reason: 'derived stores, rebuildable' },
	'reconcile_status.run_reconcile': {
		...A,
		superuserWhen:
			'it APPLIES a reconcile whose definition declares `applyRootOnly` (e.g. media_copy)',
	},
	'legacy_passwords.migrate': {
		...AS,
		reason:
			'superuser-only (SEC7-059): v6 AES decryption key oracle and Argon2id migration door; throttled and single-flight',
	},
	'tool_stores.set_aside': {
		...AS,
		reason:
			'superuser-only: it takes a store another installation claimed (moved inside the store, never deleted); only who runs the host knows that installation is gone',
	},
	'build_database_version.build_install_version': {
		...AS,
		reason:
			'superuser-only (SEC7-058): compiles and can overwrite the checkout install seed/manifest on the reserved operator slot',
	},
	'build_database_version.build_recovery_version_file': {
		...AS,
		reason:
			'the offline repair’s safety net; the replaced file is kept as a generation and a degraded slice is refused (RCX-296)',
	},
	'export_hierarchy.sync_hierarchy_active_status': A,
	'export_hierarchy.export_hierarchy': A,
	'export_hierarchy.export_hierarchy_json': A,
	// --- read ---
	'publication_hosts.probe': RS,
	'publication_hosts.probe_public': RS,
	'publication_hosts.propose_probe': RS,
	'publication_hosts.download_kit': RS,
	'update_code.get_code_update_info': {
		...RS,
		reason:
			'asks a configured code master with the stored access code; lists what the superuser may install',
	},
	'update_ontology.get_ontology_update_info': {
		...RS,
		reason:
			'asks a configured ontology master with the stored access code; lists what the superuser may import',
	},
	'dataframe_control.get_value': R,
	'dataframe_control.run_check': R,
	'counters_status.get_value': R,
	'media_control.get_value': R,
	'diffusion_server_control.get_value': R,
	'error_reports.get_reports': R,
	'make_backup.get_dedalo_backup_files': R,
	'database_info.relation_integrity_report': R,
	'build_database_version.seed_preflight': R,
	// engine_denied doors refuse themselves (support.ts engineDenied): nothing runs
	'update_ontology.export_to_translate': { ...R, reason: 'engine_denied' },
	'update_ontology.rebuild_lang_files': { ...R, reason: 'engine_denied' },
});

/** The class a request to `what` runs under: a dry run of a destructive door is a rehearsal. */
export function doorClassOf(what: string, options: Record<string, unknown>): DoorClass | null {
	const declared = DOOR_CLASSES[what];
	if (declared === undefined) return null;
	return isRehearsal(declared, options) ? 'reversible_admin' : declared.class;
}

function isRehearsal(declared: DoorDeclaration, options: Record<string, unknown>): boolean {
	if (declared.dryRun === undefined) return false;
	// the handler's own reading, exactly: `!== false` when absence means dry, else `=== true`
	const value = options[declared.dryRun.option];
	return declared.dryRun.absentMeansDry ? value !== false : value === true;
}

/** Whether this request's handler hands the work to a background job (which holds the lock). */
export function submitsJob(what: string, options: Record<string, unknown>): boolean {
	const job = DOOR_CLASSES[what]?.job;
	return job === true || (typeof job === 'string' && options[job] === true);
}

function refused(rule: string, message: string): DedaloError {
	return new DedaloError('update.refused', {
		message: `door refused (${rule}): ${message}`,
		publicMessage: message,
		coordinates: { rule },
	});
}

/** The seams a gate replaces (production: the real reads). */
export interface DoorDeps {
	runsRoot: string;
	requireBackup: () => Promise<void>;
	acquire: () => Promise<UpdateRunLock | null>;
	/**
	 * An image update request is pending or claimed (image_update_channel requestOutstanding).
	 * REQUIRED: a seam that left it out would read the installation's own channel.
	 */
	imageRequestOutstanding: () => boolean;
	/** The tree the door runs on (an open rollback order against it refuses); default: this process's. */
	booted?: BootedTree;
}

function productionDeps(): DoorDeps {
	return {
		runsRoot: updateRunsRoot(),
		requireBackup: () => requireFreshBackup(),
		acquire: tryAcquireUpdateRunLock,
		imageRequestOutstanding: () => requestOutstanding(),
		booted: thisTree(),
	};
}

/**
 * No IMAGE update may be outstanding beside a destructive door (RCY-076 class, the image
 * side): between the panel's request and the host's outcome the host updater swaps the
 * container, which kills whatever the door started half-way. Pending (not yet claimed) or
 * claimed, valid or not — the channel's own reading (`requestOutstanding`).
 */
function refuseWhileImageRequestOutstanding(outstanding: () => boolean): void {
	if (outstanding())
		throw refused(IMAGE_UPDATE_OUTSTANDING.rule, IMAGE_UPDATE_OUTSTANDING.sentence);
}

/**
 * THE RUN DOOR'S OWN ANSWER (journal.ts runDoorBlock — RCY-078 class, RCZ-040):
 * no update run in flight (an unreadable journal counts), and no TERMINAL run
 * whose order is still open — an unclosed database restore (D-2), or a code
 * rollback ordered against the tree this door runs on (ROLLED_BACK_CODE). A data
 * rung, a move or a reset on an ordered-out tree crosses the database while the
 * sentinel still says `pending`, and the rollback then puts the previous code
 * over a crossed database. The ONE door that is the remedy for those orders
 * (`remedy: true` — restore_code) is refused only by a run in flight or a torn
 * journal. The refusal's `rule` is the block's reason.
 */
async function refuseOnRunDoorBlock(
	what: string,
	root: string,
	booted: BootedTree = thisTree(),
): Promise<void> {
	const block = await runDoorBlock(root, booted);
	if (block === null) return;
	if (DOOR_CLASSES[what]?.remedy === true && TERMINAL_ORDERS.has(block.reason)) return;
	throw refused(block.reason, runBlockSentence(block));
}

/** The run-door blocks that are an open order of a TERMINAL run (a human closes them). */
const TERMINAL_ORDERS: ReadonlySet<RunDoorBlock['reason']> = new Set([
	'restore_pending',
	'rollback_ordered',
]);

/** The operator sentence of a run-door block, on a destructive door. */
function runBlockSentence(block: RunDoorBlock): string {
	if (block.reason === 'restore_pending') {
		return `Update run ${block.run_id} needs a database restore: restore it, then close the run (bun run update abort <note>) first`;
	}
	if (block.reason === 'rollback_ordered') {
		return `Update run ${block.run_id} ordered this code version out (ROLLED_BACK_CODE): let the previous version come back (or restore it), or close the run on purpose (bun run update abort <note>), first`;
	}
	if (block.reason === 'run_in_flight') {
		return 'An update run is in flight — let it end (or end it with bun run update abort) first';
	}
	return 'An update run journal cannot be read: a human must look at it (bun run update status) first';
}

/** The backup, or the operator's waiver — logged with the user, never silent. */
async function backupOrWaiver(
	what: string,
	principal: Principal,
	options: Record<string, unknown>,
	deps: DoorDeps,
): Promise<void> {
	if (options.waive_backup !== true) return deps.requireBackup();
	console.warn(`[door] ${what}: database backup WAIVED by user ${principal.userId}`);
}

/**
 * The destructive_shared rules (superuser, maintenance, no run in flight, no
 * image update outstanding, backup or waiver), then the lock — held until the returned release is
 * called. A job door gets the lock probed and released at once: its job holds
 * it (holdUpdateRunLock).
 */
export async function enterDestructiveDoor(
	what: string,
	principal: Principal,
	options: Record<string, unknown>,
	deps: DoorDeps = productionDeps(),
): Promise<() => Promise<void>> {
	const lock = await lockedDestructiveRules(what, principal, options, deps);
	if (submitsJob(what, options)) {
		await lock.release();
		return async () => {};
	}
	return () => lock.release();
}

/**
 * EVERY destructive_shared rule, then the lock, then the rules that can move
 * while the caller waited re-asserted UNDER it — returned held. ONE sequence for
 * the door (enterDestructiveDoor) and for a job's start (holdUpdateRunLock): a
 * job that waited in the 2-slot maintenance lane meets the very rules the door
 * met at submission (RCZ-144 — maintenance lifted, a backup gone stale, a run or
 * an order written while it queued), never a shorter list.
 */
async function lockedDestructiveRules(
	what: string,
	principal: Principal,
	options: Record<string, unknown>,
	deps: DoorDeps,
): Promise<UpdateRunLock> {
	requireSuperuser(principal, what);
	requireMaintenance(what);
	await refuseOnRunDoorBlock(what, deps.runsRoot, deps.booted);
	refuseWhileImageRequestOutstanding(deps.imageRequestOutstanding);
	await backupOrWaiver(what, principal, options, deps);
	const lock = await deps.acquire();
	if (lock === null) {
		throw refused(
			'run_locked',
			`${what}: an update or another destructive operation holds the update lock`,
		);
	}
	// UNDER the lock, again (review F4/F5): the backup proof above can take minutes, and an
	// image request (underRunDoor), a run written in that window, or maintenance lifted would
	// otherwise let a door start beside a container swap or on a live install. The early checks
	// stay as fast refusals.
	await underLockOrRelease(lock, async () => {
		requireMaintenance(what);
		await refuseOnRunDoorBlock(what, deps.runsRoot, deps.booted);
		refuseWhileImageRequestOutstanding(deps.imageRequestOutstanding);
	});
	return lock;
}

/** Run `checks` holding `lock`; a refusal releases the lock before it propagates. */
async function underLockOrRelease(lock: UpdateRunLock, checks: () => Promise<void>): Promise<void> {
	try {
		await checks();
	} catch (error) {
		await lock.release();
		throw error;
	}
}

/**
 * The superuser only (destructive_shared, update_run, release_build — U-25,
 * superuser_state — D5, and
 * an update run refused at its door, before any outbound fetch, lock or journal).
 * The refusal names the DOOR: the gate proves it came from here, not from a
 * handler's own check.
 */
function requireSuperuser(principal: Principal, what: string): () => Promise<void> {
	if (principal.userId !== SUPERUSER_ID) {
		throw new DedaloError('perm.superuser_required', {
			coordinates: { user: principal.userId, door: what },
		});
	}
	return async () => {};
}

/** Maintenance mode is on (destructive_shared), the refusal naming the door. */
function requireMaintenance(what: string): void {
	if (getServerState().maintenance_mode !== true) {
		throw new DedaloError('maintenance.mode_required', { coordinates: { door: what } });
	}
}

/** The classes that are the superuser's alone, and the doors that declare `superuser: true`. */
const SUPERUSER_CLASSES: ReadonlySet<DoorClass> = new Set([
	'release_build',
	'update_run',
	'superuser_state',
]);

/** Whether `what`, run under `declared`, is the superuser's alone (destructive_shared checks its own). */
function superuserOnly(what: string, declared: DoorClass): boolean {
	return SUPERUSER_CLASSES.has(declared) || DOOR_CLASSES[what]?.superuser === true;
}

/** Whether the door `what` is DECLARED the superuser's (its class, or `superuser: true`). */
export function doorIsSuperusers(what: string): boolean {
	const declared = DOOR_CLASSES[what];
	if (declared === undefined) return false;
	return declared.class === 'destructive_shared' || superuserOnly(what, declared.class);
}

/**
 * Whether `principal` passes the door's SUPERUSER rule — the CAPABILITY a panel projects to
 * hide a control its user would only be refused by (P3-11). A projection, never the
 * enforcement: enterDoor (and the handler) still refuse; the other preconditions of a
 * destructive door (maintenance mode, the backup) are not judged here.
 */
export function passesDoorSuperuserRule(what: string, principal: Principal): boolean {
	return !doorIsSuperusers(what) || principal.userId === SUPERUSER_ID;
}

/**
 * The `capabilities` of one widget's panel: each of its SUPERUSER doors → whether
 * `principal` passes that rule. A door that is not listed has no superuser rule. For a door
 * with a dry run the answer is about the REAL run (the rehearsal is any maintenance admin's).
 * A projection of the table above, never the enforcement.
 */
export function doorCapabilities(widgetId: string, principal: Principal): Record<string, boolean> {
	const prefix = `${widgetId}.`;
	return Object.fromEntries(
		Object.keys(DOOR_CLASSES)
			.filter((door) => door.startsWith(prefix) && doorIsSuperusers(door))
			.map((door) => [door.slice(prefix.length), passesDoorSuperuserRule(door, principal)]),
	);
}

/**
 * A HANDLER's own superuser rule — defence in depth behind enterDoor, and the
 * ONE form a maintenance handler may write it in (RCY-399). It refuses with the
 * door's own code, and it throws `internal.invariant` when the door is not
 * DECLARED the superuser's here: a root check inside a handler can then never
 * sit on a door the rendered table (door_class_table.ts) calls "a maintenance
 * admin". Gate: maintenance_door_doc_table_native (census of handler identity
 * checks + every literal call's door refuses a non-superuser at enterDoor).
 */
export function requireDoorSuperuser(what: string, principal: Principal): void {
	if (!doorIsSuperusers(what)) {
		throw new DedaloError('internal.invariant', {
			message: `maintenance handler ${what} requires the superuser, but its door is not declared the superuser's (src/core/update/door_class.ts)`,
		});
	}
	requireSuperuser(principal, what);
}

/**
 * Enforce `what`'s class for one request. Returns the release to call when the
 * handler ends. An unclassified door is refused (the tripwire keeps that from
 * shipping).
 */
export async function enterDoor(
	what: string,
	principal: Principal,
	options: Record<string, unknown>,
	deps?: DoorDeps,
): Promise<() => Promise<void>> {
	const declared = doorClassOf(what, options);
	if (declared === null) {
		throw new DedaloError('internal.invariant', {
			message: `maintenance door ${what} declares no precondition class (src/core/update/door_class.ts)`,
		});
	}
	if (superuserOnly(what, declared)) {
		const release = requireSuperuser(principal, what);
		return liftsMaintenance(what, options) ? holdForLift(deps) : release;
	}
	if (declared !== 'destructive_shared') return async () => {};
	return enterDestructiveDoor(what, principal, options, deps);
}

/** The door that turns maintenance mode on and off. */
const MAINTENANCE_SWITCH = 'check_config.set_maintenance_mode';

const liftsMaintenance = (what: string, options: Record<string, unknown>): boolean =>
	what === MAINTENANCE_SWITCH && options.value === false;

/**
 * Maintenance mode cannot be LIFTED under the work that requires it (RDA-379): an update run
 * in flight — between its processes too, so its journal answers —, a destructive
 * operation holding the update lock, or an image update the host was asked for (RDA-1197:
 * it writes no journal and holds no lock, and the host dumps the database minutes before it
 * swaps the container; asked under the lock, which the request is written under). Editors would save into a database being rewritten, and
 * a restore from the run's backup would then lose what they saved. A finished run's open
 * order does not hold the switch: the operator may re-open the installation. Turning it ON
 * is never refused.
 *
 * Answers the lock's RELEASE, for the door to call once the switch is written (RDA-1543): given
 * back earlier, a queued destructive job could take it, find maintenance still on, and then
 * rewrite the database of an open installation.
 */
async function holdForLift(deps: DoorDeps = productionDeps()): Promise<() => Promise<void>> {
	await refuseLiftUnderRun(deps);
	const lock = await deps.acquire();
	if (lock === null) {
		throw refused(
			'run_locked',
			'An update or another operation that rewrites the database is running and needs maintenance mode: let it end first',
		);
	}
	await underLockOrRelease(lock, async () => {
		await refuseLiftUnderRun(deps);
		refuseWhileImageRequestOutstanding(deps.imageRequestOutstanding);
	});
	return () => lock.release();
}

/** The lift refused while a run is in flight; asked before the lock (a fast refusal) and under it. */
async function refuseLiftUnderRun(deps: DoorDeps): Promise<void> {
	const run = await readableInFlightRun(deps.runsRoot);
	if (run === null) return;
	throw refused(
		'run_in_flight',
		`Update run ${run.journal.run_id} is in flight and needs maintenance mode: let it end (or end it with bun run update abort) first`,
	);
}

/** Who submitted a destructive job, and the request it submitted (its `waive_backup`). */
export interface DestructiveJob {
	principal: Principal;
	options: Record<string, unknown>;
}

/**
 * A destructive door's BACKGROUND JOB holds the UPDATE_RUN lock for its whole
 * life (the request that submitted it already returned). At its START it meets
 * every rule the door met at submission (lockedDestructiveRules — RCZ-144): the
 * superuser, maintenance mode, the run door's answer (a run in flight, an open
 * rollback order or restore — RCZ-040), no image update, the backup or its
 * waiver, then the lock — refused before it touches anything. `what` is the
 * door key (`<widget>.<action>`) the job was submitted through: a key that is
 * not a destructive JOB door is an invariant break, never a silent pass.
 */
export async function holdUpdateRunLock<T>(
	what: string,
	job: DestructiveJob,
	body: () => Promise<T>,
	deps: DoorDeps = productionDeps(),
): Promise<T> {
	const declared = DOOR_CLASSES[what];
	if (declared?.class !== 'destructive_shared' || declared.job === undefined) {
		throw new DedaloError('internal.invariant', {
			message: `holdUpdateRunLock: ${what} is not a destructive job door (src/core/update/door_class.ts)`,
		});
	}
	const lock = await lockedDestructiveRules(what, job.principal, job.options, deps);
	try {
		return await body();
	} finally {
		await lock.release();
	}
}

/**
 * An OPERATOR SCRIPT's apply (scripts/migrate_section_id_locators.ts) holds the UPDATE_RUN
 * lock for its whole run, as a destructive job does, and meets the same run-door answer
 * (a run in flight, an open rollback order or restore — RCZ-040) and image-update fence,
 * before the lock and again under it. It is not a request: the shell that runs it is the
 * authority (no principal), and the script proves its own backup or waiver first (U-49).
 * Nothing here is waived that the script met before RCZ-040 (lock + in-flight run + image).
 */
export async function holdUpdateRunLockForScript<T>(
	what: string,
	body: () => Promise<T>,
	seams: Partial<
		Pick<DoorDeps, 'acquire' | 'runsRoot' | 'imageRequestOutstanding' | 'booted'>
	> = {},
): Promise<T> {
	const deps = { ...productionDeps(), ...seams };
	const fence = async (): Promise<void> => {
		await refuseOnRunDoorBlock(what, deps.runsRoot, deps.booted);
		refuseWhileImageRequestOutstanding(deps.imageRequestOutstanding);
	};
	await fence();
	const lock = await deps.acquire();
	if (lock === null) {
		throw refused(
			'run_locked',
			`${what}: an update or another destructive operation holds the update lock`,
		);
	}
	await underLockOrRelease(lock, fence);
	try {
		return await body();
	} finally {
		await lock.release();
	}
}
