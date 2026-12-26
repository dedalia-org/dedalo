/**
 * EVERY MAINTENANCE DOOR DECLARES ITS PRECONDITION CLASS, AND THE DESTRUCTIVE
 * ONES REFUSE BEFORE THEY ACT (update audit 2026-10-29, design §3.4, Phase 2.8;
 * U-15, U-42) — src/core/update/door_class.ts, enforced by the widget
 * dispatcher (area_maintenance/widgets/registry.ts).
 *
 *  1. TOTALITY: the class table equals every registrable door (ALL_WIDGET_MODULES,
 *     the conditional ones included) — a new door
 *     without a class is red here (and refused at runtime), a stale entry too.
 *  2. OUTCOME through the real dispatcher: every destructive_shared door (as an
 *     execute, not a dry run) refuses a global admin who is not the superuser,
 *     and refuses the superuser outside maintenance mode — the refusal NAMES THE
 *     DOOR (coordinates.door), so it provably came from the dispatcher's gate and
 *     not from a handler's own check; an update_run door refuses a non-superuser
 *     there too, before the run fetches, locks or journals anything.
 *     A dry run of a move_* door is NOT refused for want of maintenance.
 *  3. The destructive rules' remaining legs through seams: an update run in
 *     flight, the backup (or its logged waiver), the lock held while the door
 *     runs and released after, a job door's lock left to its job.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ALL_WIDGET_MODULES,
	dispatchWidgetRequest,
} from '../../src/core/area_maintenance/widgets/registry.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import * as permissions from '../../src/core/security/permissions.ts';
import { type Principal, SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import {
	DOOR_CLASSES,
	doorClassOf,
	enterDestructiveDoor,
	enterDoor,
	holdUpdateRunLock,
	holdUpdateRunLockForScript,
} from '../../src/core/update/door_class.ts';
import {
	INFLIGHT_FILE,
	REQUEST_FILE,
	requestOutstanding,
} from '../../src/core/update/image_update_channel.ts';
import {
	createRunJournal,
	finishPhase,
	type RunJournal,
	startPhase,
	thisTree,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';

// A non-superuser global admin who PASSES the maintenance rule (T2-O15-2), so the
// door's own superuser rule is what refuses. DB-FREE (this is a hermetic tripwire):
// the rule's answer for THIS principal is seamed below — the rule itself (dd88 at
// level 2, every persona × door) is gated by maintenance_access_agreement_native.
const ADMIN = { userId: 4242, isGlobalAdmin: true, isDeveloper: false } as Principal;
const SUPERUSER = { userId: SUPERUSER_ID, isGlobalAdmin: true, isDeveloper: true } as Principal;

const roots: string[] = [];
let maintenanceBefore = false;
const realMaintenanceRule = permissions.canAccessMaintenanceArea;
const maintenanceRule = spyOn(permissions, 'canAccessMaintenanceArea');
beforeAll(() => {
	maintenanceBefore = getServerState().maintenance_mode === true;
	// ADMIN passes; every other principal gets the REAL rule (the superuser's
	// answer is DB-free: it never reaches the grant lookup).
	maintenanceRule.mockImplementation((principal) =>
		principal.userId === ADMIN.userId ? Promise.resolve(true) : realMaintenanceRule(principal),
	);
});
afterAll(() => {
	maintenanceRule.mockRestore();
	setServerState({ maintenance_mode: maintenanceBefore });
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Every door ANY install can expose (serve_code / error_reports register only where they act). */
function liveDoors(): string[] {
	return ALL_WIDGET_MODULES.flatMap((module) =>
		Object.keys(module.apiActions ?? {}).map((action) => `${module.spec.id}.${action}`),
	).sort();
}

/** The refusal's code AND the door it names — proof it came from the dispatcher's gate, not a handler's own check. */
async function refusalOf(promise: Promise<unknown>): Promise<string | null> {
	try {
		await promise;
	} catch (error) {
		if (!isDedaloError(error)) return String(error);
		return `${error.code} @ ${String(error.coordinates?.door ?? '(no door)')}`;
	}
	return null;
}

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
	try {
		await promise;
	} catch (error) {
		return isDedaloError(error) ? error.code : String(error);
	}
	return null;
}

const destructive = Object.entries(DOOR_CLASSES)
	.filter(([, declared]) => declared.class === 'destructive_shared')
	.map(([what]) => what);

/** The request that makes a door an EXECUTE (a move_* door is a dry run unless told). */
const executeOf = (what: string) =>
	DOOR_CLASSES[what]?.dryRun === undefined
		? {}
		: { [DOOR_CLASSES[what]?.dryRun?.option as string]: false };

describe('1. totality', () => {
	test('the class table equals the live registry, both ways', () => {
		expect(Object.keys(DOOR_CLASSES).sort()).toEqual(liveDoors());
	});

	test('the design’s destructive doors are destructive_shared (§3.4)', () => {
		expect(destructive.length).toBeGreaterThanOrEqual(8);
		for (const what of [
			'move_tld.move_tld',
			'add_hierarchy.reset_hierarchies',
			'update_data_version.update_data_version',
			'update_code.restore_code',
		]) {
			expect(DOOR_CLASSES[what]?.class).toBe('destructive_shared');
		}
		for (const what of ['update_code.update_code', 'update_ontology.update_ontology']) {
			expect(DOOR_CLASSES[what]?.class).toBe('update_run');
		}
	});

	test('a release build is the superuser’s alone (U-25), in or out of maintenance', async () => {
		expect(DOOR_CLASSES['serve_code.build_version_from_git_master']?.class).toBe('release_build');
		expect(await codeOf(enterDoor('serve_code.build_version_from_git_master', ADMIN, {}))).toBe(
			'perm.superuser_required',
		);
		setServerState({ maintenance_mode: false });
		const release = await enterDoor('serve_code.build_version_from_git_master', SUPERUSER, {});
		await release();
	});

	test('a system-wide switch (superuser_state — D5, RCX-138) is the superuser’s alone, through the real dispatcher', async () => {
		const switches = Object.entries(DOOR_CLASSES)
			.filter(([, declared]) => declared.class === 'superuser_state')
			.map(([what]) => what)
			.sort();
		expect(switches).toEqual([
			'check_config.set_maintenance_mode',
			'check_config.set_notification',
			// RCY-399: opens/closes every media file to the web server — its handler was
			// root-only while the table said "a maintenance admin"
			'media_control.set_media_access_mode',
		]);
		const before = getServerState();
		const VALUES: Record<string, unknown> = {
			set_maintenance_mode: !before.maintenance_mode,
			set_notification: 'zz banner',
			set_media_access_mode: 'off',
		};
		for (const what of switches) {
			const [model, action] = what.split('.') as [string, string];
			const value = VALUES[action];
			expect(await refusalOf(dispatchWidgetRequest(ADMIN, { model, action }, { value }))).toBe(
				`perm.superuser_required @ ${what}`,
			);
			expect(getServerState()).toEqual(before); // refused before the switch moved
		}
	});

	test('a door that starts an update run refuses a non-superuser AT THE DOOR — before any manifest fetch, lock or journal', async () => {
		const runDoors = Object.entries(DOOR_CLASSES)
			.filter(([, declared]) => declared.class === 'update_run')
			.map(([what]) => what);
		expect(runDoors.length).toBeGreaterThanOrEqual(2);
		for (const what of runDoors) {
			const [model, action] = what.split('.') as [string, string];
			expect(await refusalOf(dispatchWidgetRequest(ADMIN, { model, action }, {}))).toBe(
				`perm.superuser_required @ ${what}`,
			);
		}
	});

	test('a full forced dump (no deadline, the shared maintenance lane) is the superuser’s: an admin is refused at the door and NO job is queued (RCY-226)', async () => {
		const { mediaJobs } = await import('../../src/core/media/jobs.ts');
		const before = mediaJobs.laneDepths().maintenance;
		for (let attempt = 0; attempt < 3; attempt++) {
			expect(
				await refusalOf(
					dispatchWidgetRequest(ADMIN, { model: 'make_backup', action: 'make_psql_backup' }, {}),
				),
			).toBe('perm.superuser_required @ make_backup.make_psql_backup');
		}
		expect(mediaJobs.laneDepths().maintenance).toEqual(before);
	});

	test('an unclassified door is refused at runtime', async () => {
		expect(await codeOf(enterDoor('nowhere.nothing', SUPERUSER, {}))).toBe('internal.invariant');
	});
});

describe('2. destructive doors refuse before they act — through the real dispatcher', () => {
	test.each(destructive)(
		'%s: a non-superuser admin is refused; the superuser outside maintenance is refused',
		async (what) => {
			const [model, action] = what.split('.') as [string, string];
			setServerState({ maintenance_mode: false });
			expect(
				await refusalOf(dispatchWidgetRequest(ADMIN, { model, action }, executeOf(what))),
			).toBe(`perm.superuser_required @ ${what}`);
			expect(
				await refusalOf(dispatchWidgetRequest(SUPERUSER, { model, action }, executeOf(what))),
			).toBe(`maintenance.mode_required @ ${what}`);
		},
	);

	test('a dry run of a move_* door is a rehearsal (reversible_admin): no maintenance demanded', () => {
		expect(doorClassOf('move_tld.move_tld', {})).toBe('reversible_admin');
		expect(doorClassOf('move_tld.move_tld', { dry_run: true })).toBe('reversible_admin');
		expect(doorClassOf('move_tld.move_tld', { dry_run: false })).toBe('destructive_shared');
	});
});

describe('3. the remaining legs, through seams', () => {
	const lockSpy = () => {
		const state = { held: false, released: 0 };
		const acquire = async () => {
			if (state.held) return null;
			state.held = true;
			return {
				release: async () => {
					state.held = false;
					state.released++;
				},
			};
		};
		return { state, acquire };
	};
	/** No image update outstanding — stated, never read from the installation's channel (review F10). */
	const NO_IMAGE = () => false;
	const scratchRoot = () => {
		const root = mkdtempSync(join(tmpdir(), 'dedalo_door_class_'));
		roots.push(root);
		return root;
	};
	/** A real destructive JOB door, and the superuser's submission of it. */
	const JOB_DOOR = 'move_tld.move_tld';
	const SUPER_JOB = { principal: SUPERUSER, options: { dry_run: false } };
	/** A job's seams: a scratch runs root, a proven backup, no image request. */
	const jobDeps = (
		runsRoot: string,
		acquire: () => Promise<{ release: () => Promise<void> } | null>,
	) => ({
		runsRoot,
		requireBackup: async () => {},
		acquire,
		imageRequestOutstanding: NO_IMAGE,
	});

	test('an update run in flight refuses; the backup is required unless waived (and the waiver is logged)', async () => {
		setServerState({ maintenance_mode: true });
		const root = scratchRoot();
		await writeRunJournal(
			root,
			createRunJournal({
				from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
				to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
				plan: [],
			}),
		);
		const lock = lockSpy();
		const ok = async () => {};
		expect(
			await codeOf(
				enterDestructiveDoor(
					'add_hierarchy.reset_hierarchies',
					SUPERUSER,
					{},
					{
						runsRoot: root,
						requireBackup: ok,
						acquire: lock.acquire,
						imageRequestOutstanding: NO_IMAGE,
					},
				),
			),
		).toBe('update.refused');
		const clean = scratchRoot();
		const noBackup = async () => {
			throw new Error('planted: no backup');
		};
		expect(
			await codeOf(
				enterDestructiveDoor(
					'add_hierarchy.reset_hierarchies',
					SUPERUSER,
					{},
					{
						runsRoot: clean,
						requireBackup: noBackup,
						acquire: lock.acquire,
						imageRequestOutstanding: NO_IMAGE,
					},
				),
			),
		).toBe('Error: planted: no backup');
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		const release = await enterDestructiveDoor(
			'add_hierarchy.reset_hierarchies',
			SUPERUSER,
			{ waive_backup: true },
			{
				runsRoot: clean,
				requireBackup: noBackup,
				acquire: lock.acquire,
				imageRequestOutstanding: NO_IMAGE,
			},
		);
		expect(warn.mock.calls.flat().join(' ')).toContain(`WAIVED by user ${SUPERUSER_ID}`);
		warn.mockRestore();
		await release();
	});

	test('RDA-379: maintenance mode is not turned OFF under a run in flight or a destructive operation; ON always is', async () => {
		const SWITCH = 'check_config.set_maintenance_mode';
		const lock = lockSpy();
		const at = (runsRoot: string, acquire: typeof lock.acquire = lock.acquire) => ({
			runsRoot,
			requireBackup: async () => {},
			acquire,
			imageRequestOutstanding: NO_IMAGE,
		});
		const endpoint = { release: '7.0.0', data: '7.0.0', model: '7.0.0' };
		const planned = createRunJournal({ from: endpoint, to: endpoint, plan: [] });
		const running = scratchRoot();
		await writeRunJournal(running, transition(planned, 'PREFLIGHT_OK'));
		// a torn journal beside it hides nothing
		writeFileSync(join(running, '20991030T000000Z_torn.json'), '{"format":1,"run_');
		expect(await codeOf(enterDoor(SWITCH, SUPERUSER, { value: false }, at(running)))).toBe(
			'update.refused',
		);
		await (await enterDoor(SWITCH, SUPERUSER, { value: true }, at(running)))();
		// the lock held by another operation
		expect(
			await codeOf(
				enterDoor(
					SWITCH,
					SUPERUSER,
					{ value: false },
					at(scratchRoot(), async () => null),
				),
			),
		).toBe('update.refused');
		// CONTROL: a finished run, a free lock — the switch turns, and the lock is given back
		const finished = scratchRoot();
		await writeRunJournal(finished, transition(planned, 'REFUSED'));
		for (let turn = 0; turn < 2; turn++)
			await (await enterDoor(SWITCH, SUPERUSER, { value: false }, at(finished)))();
	});

	test('RDA-1543: the lock is held until the switch is written — no destructive door starts in between', async () => {
		setServerState({ maintenance_mode: true });
		const lock = lockSpy();
		const deps = {
			runsRoot: scratchRoot(),
			requireBackup: async () => {},
			acquire: lock.acquire,
			imageRequestOutstanding: NO_IMAGE,
		};
		const destructiveDoor = () => enterDoor('add_hierarchy.reset_hierarchies', SUPERUSER, {}, deps);
		const SWITCH = 'check_config.set_maintenance_mode';
		const release = await enterDoor(SWITCH, SUPERUSER, { value: false }, deps);
		const refusal: unknown = await destructiveDoor().catch((error: unknown) => error);
		expect(refusal).toMatchObject({ code: 'update.refused', coordinates: { rule: 'run_locked' } });
		// what runAtDoor does: the handler writes the switch, then the door is released
		setServerState({ maintenance_mode: false });
		await release();
		expect(await codeOf(destructiveDoor())).toBe('maintenance.mode_required');
		// a run journaled between the fast check and the lock is seen under it
		const planned = createRunJournal({
			from: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
			plan: [],
		});
		const acquire = async () => {
			await writeRunJournal(deps.runsRoot, transition(planned, 'PREFLIGHT_OK'));
			return lock.acquire();
		};
		expect(
			await enterDoor(SWITCH, SUPERUSER, { value: false }, { ...deps, acquire }).catch(
				(error: unknown) => error,
			),
		).toMatchObject({ coordinates: { rule: 'run_in_flight' } });
		expect(lock.state.held).toBe(false);
	});

	test('RDA-1197: maintenance mode is not turned OFF while an image update is requested or claimed; ON always is, and a closed request gives the switch back', async () => {
		const SWITCH = 'check_config.set_maintenance_mode';
		const channel = scratchRoot();
		const lock = lockSpy();
		const deps = {
			runsRoot: scratchRoot(),
			requireBackup: async () => {},
			acquire: lock.acquire,
			imageRequestOutstanding: () => requestOutstanding(channel),
		};
		const turn = (value: boolean) => enterDoor(SWITCH, SUPERUSER, { value }, deps);
		for (const file of [REQUEST_FILE, INFLIGHT_FILE]) {
			writeFileSync(join(channel, file), '{}');
			const refusal: unknown = await turn(false).catch((error: unknown) => error);
			expect(refusal, file).toMatchObject({
				code: 'update.refused',
				coordinates: { rule: 'image_update_outstanding' },
			});
			expect(lock.state.held, file).toBe(false);
			await (await turn(true))();
			rmSync(join(channel, file));
			await (await turn(false))();
		}
	});

	test('the lock: held while a door runs, refused to a second door, released after; a job door leaves it to its job', async () => {
		setServerState({ maintenance_mode: true });
		const root = scratchRoot();
		const lock = lockSpy();
		const deps = {
			runsRoot: root,
			requireBackup: async () => {},
			acquire: lock.acquire,
			imageRequestOutstanding: NO_IMAGE,
		};
		const release = await enterDestructiveDoor(
			'add_hierarchy.reset_hierarchies',
			SUPERUSER,
			{},
			deps,
		);
		expect(lock.state.held).toBe(true);
		expect(
			await codeOf(enterDestructiveDoor('add_hierarchy.reset_hierarchies', SUPERUSER, {}, deps)),
		).toBe('update.refused');
		await release();
		expect(lock.state.held).toBe(false);
		await enterDestructiveDoor('move_tld.move_tld', SUPERUSER, { dry_run: false }, deps);
		expect(lock.state.held).toBe(false);
		await enterDestructiveDoor(
			'update_data_version.update_data_version',
			SUPERUSER,
			{ background_running: true },
			deps,
		);
		expect(lock.state.held).toBe(false);
		const syncRung = await enterDestructiveDoor(
			'update_data_version.update_data_version',
			SUPERUSER,
			{},
			deps,
		);
		expect(lock.state.held).toBe(true);
		await syncRung();
	});

	test('a job holds the lock for its life and is refused while another holds it', async () => {
		const lock = lockSpy();
		const root = scratchRoot();
		let inside = false;
		setServerState({ maintenance_mode: true });
		const deps = jobDeps(root, lock.acquire);
		await holdUpdateRunLock(
			JOB_DOOR,
			SUPER_JOB,
			async () => {
				inside = lock.state.held;
				expect(await codeOf(holdUpdateRunLock(JOB_DOOR, SUPER_JOB, async () => {}, deps))).toBe(
					'update.refused',
				);
			},
			deps,
		);
		expect(inside).toBe(true);
		expect(lock.state.held).toBe(false);
	});

	// RCY-076 class, the IMAGE side (group B → C8): between the panel's image request and the
	// host's outcome the host swaps the container — a destructive door started then dies
	// half-way. The channel dir is REAL (planted files, the channel's own reader).
	test('an outstanding IMAGE update (pending or claimed) refuses a destructive door and a queued job; clean dir = control', async () => {
		setServerState({ maintenance_mode: true });
		for (const file of [REQUEST_FILE, INFLIGHT_FILE]) {
			const channel = scratchRoot();
			writeFileSync(join(channel, file), '{}');
			const outstanding = () => requestOutstanding(channel);
			const lock = lockSpy();
			let backupAsked = false;
			const refusal = await enterDestructiveDoor(
				'add_hierarchy.reset_hierarchies',
				SUPERUSER,
				{},
				{
					runsRoot: scratchRoot(),
					requireBackup: async () => {
						backupAsked = true;
					},
					acquire: lock.acquire,
					imageRequestOutstanding: outstanding,
				},
			).catch((error: unknown) => error);
			expect(isDedaloError(refusal) && refusal.coordinates?.rule, file).toBe(
				'image_update_outstanding',
			);
			expect(lock.state.held).toBe(false);
			expect(backupAsked).toBe(false);
			let ran = false;
			const jobRefusal = await holdUpdateRunLock(
				JOB_DOOR,
				SUPER_JOB,
				async () => {
					ran = true;
				},
				{ ...jobDeps(scratchRoot(), lock.acquire), imageRequestOutstanding: outstanding },
			).catch((error: unknown) => error);
			expect(isDedaloError(jobRefusal) && jobRefusal.coordinates?.rule, file).toBe(
				'image_update_outstanding',
			);
			expect(ran).toBe(false);
			expect(lock.state.held).toBe(false);
		}
		// control: an empty channel lets both through
		const empty = scratchRoot();
		const lock = lockSpy();
		const release = await enterDestructiveDoor(
			'add_hierarchy.reset_hierarchies',
			SUPERUSER,
			{},
			{
				runsRoot: scratchRoot(),
				requireBackup: async () => {},
				acquire: lock.acquire,
				imageRequestOutstanding: () => requestOutstanding(empty),
			},
		);
		await release();
		let ran = false;
		await holdUpdateRunLock(
			JOB_DOOR,
			SUPER_JOB,
			async () => {
				ran = true;
			},
			{
				...jobDeps(scratchRoot(), lock.acquire),
				imageRequestOutstanding: () => requestOutstanding(empty),
			},
		);
		expect(ran).toBe(true);
	});

	// Review F4/F5: the backup proof can take minutes; an image request written while the
	// door waited (underRunDoor takes the still-free lock) must refuse the SYNC door once it
	// holds the lock — the request lands INSIDE `acquire`, after every early check passed.
	test('an image request written while a SYNC destructive door waited refuses it UNDER the lock; the lock is released', async () => {
		setServerState({ maintenance_mode: true });
		const channel = scratchRoot();
		const lock = lockSpy();
		let backupAsked = false;
		const refusal = await enterDestructiveDoor(
			'add_hierarchy.reset_hierarchies',
			SUPERUSER,
			{},
			{
				runsRoot: scratchRoot(),
				requireBackup: async () => {
					backupAsked = true;
				},
				acquire: async () => {
					writeFileSync(join(channel, REQUEST_FILE), '{}');
					return lock.acquire();
				},
				imageRequestOutstanding: () => requestOutstanding(channel),
			},
		).catch((error: unknown) => error);
		expect(backupAsked).toBe(true);
		expect(isDedaloError(refusal) && refusal.coordinates?.rule).toBe('image_update_outstanding');
		expect(lock.state.held).toBe(false);
		expect(lock.state.released).toBe(1);
	});

	// Review R3-0/R3-1: the twin for a RUN — a run journal written while the SYNC door waited
	// (a run started in the backup window) refuses it under the lock, not only an image request.
	test('a run journal written while a SYNC destructive door waited refuses it UNDER the lock; the lock is released', async () => {
		setServerState({ maintenance_mode: true });
		const root = scratchRoot();
		const lock = lockSpy();
		let backupAsked = false;
		const refusal = await enterDestructiveDoor(
			'add_hierarchy.reset_hierarchies',
			SUPERUSER,
			{},
			{
				runsRoot: root,
				requireBackup: async () => {
					backupAsked = true;
				},
				acquire: async () => {
					await writeRunJournal(
						root,
						createRunJournal({
							from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
							to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
							plan: [],
						}),
					);
					return lock.acquire();
				},
				imageRequestOutstanding: NO_IMAGE,
			},
		).catch((error: unknown) => error);
		expect(backupAsked).toBe(true);
		expect(isDedaloError(refusal) && refusal.coordinates?.rule).toBe('run_in_flight');
		expect(lock.state.held).toBe(false);
		expect(lock.state.released).toBe(1);
	});

	test('#9: a job that gets the FREE lock in a run’s restart window is still refused by the journal; the lock is released', async () => {
		const lock = lockSpy();
		const root = scratchRoot();
		await writeRunJournal(
			root,
			createRunJournal({
				from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
				to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
				plan: [],
			}),
		);
		setServerState({ maintenance_mode: true });
		let ran = false;
		const refusal = await holdUpdateRunLock(
			JOB_DOOR,
			SUPER_JOB,
			async () => {
				ran = true;
			},
			jobDeps(root, lock.acquire),
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.coordinates?.rule).toBe('run_in_flight');
		expect(ran).toBe(false);
		expect(lock.state.held).toBe(false);
	});
});

/**
 * RCZ-040 (RCY-078 class on the destructive doors): an open order of a TERMINAL run —
 * a code rollback ordered against THIS tree, an unclosed database restore — refuses
 * every data-moving destructive door, at the door AND at its job's start; restore_code
 * (the human remedy, `remedy: true`) stays open. RCZ-144: a job meets at its START the
 * rules the door met at submission — maintenance lifted while it queued, a backup no
 * longer proven — and refuses before its body runs.
 */
describe('4. terminal-run orders and a queued job’s start (RCZ-040, RCZ-144)', () => {
	const NO_IMAGE = () => false;
	const scratchRoot = () => {
		const root = mkdtempSync(join(tmpdir(), 'dedalo_door_class_'));
		roots.push(root);
		return root;
	};
	const freeLock = () => {
		const state = { held: false };
		const acquire = async () => {
			if (state.held) return null;
			state.held = true;
			return {
				release: async () => {
					state.held = false;
				},
			};
		};
		return { state, acquire };
	};
	const deps = (runsRoot: string, requireBackup: () => Promise<void> = async () => {}) => ({
		runsRoot,
		requireBackup,
		acquire: freeLock().acquire,
		imageRequestOutstanding: NO_IMAGE,
	});

	/** A run that swapped code onto THIS tree, then ended ROLLED_BACK_CODE, unclosed. */
	function orderedOut(): RunJournal {
		const tree = thisTree();
		let journal = createRunJournal({
			from: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
			to: {
				release: tree.release,
				data: '7.0.0',
				model: '7.0.0',
				...(tree.digest === null ? {} : { digest: tree.digest }),
			},
			plan: [{ release: tree.release, step: { kind: 'code' } }],
		});
		journal = transition(transition(journal, 'PREFLIGHT_OK'), 'BACKED_UP');
		journal = finishPhase(startPhase(journal), 'ok', {});
		return transition(journal, 'ROLLED_BACK_CODE', 'planted');
	}
	/** A run that ended NEEDS_DB_RESTORE, no human closed it. */
	function restorePending(): RunJournal {
		let journal = createRunJournal({
			from: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			plan: [
				{ release: '7.0.1', step: { kind: 'ontology' } },
				{ release: '7.0.1', step: { kind: 'code' } },
				{ release: '7.0.1', step: { kind: 'schema' } },
			],
		});
		journal = transition(transition(journal, 'PREFLIGHT_OK'), 'BACKED_UP');
		for (let at = 0; at < 2; at++) journal = finishPhase(startPhase(journal), 'ok', {});
		return transition(journal, 'NEEDS_DB_RESTORE', 'planted');
	}

	const ruleOf = (error: unknown) =>
		isDedaloError(error) ? `${error.code}/${String(error.coordinates?.rule ?? '')}` : String(error);

	const dataMoving = destructive.filter((what) => DOOR_CLASSES[what]?.remedy !== true);

	// review of RCZ-040 (#9): the exemption is PINNED — the data-moving set is derived from the
	// very flag under test, so a second `remedy: true` would silently shrink it
	test('only restore_code declares the remedy; the data-moving set is exactly what it was', () => {
		const remedies = Object.keys(DOOR_CLASSES).filter(
			(what) => DOOR_CLASSES[what]?.remedy === true,
		);
		expect(remedies).toEqual(['update_code.restore_code']);
		expect(dataMoving).toHaveLength(8);
	});

	test.each([
		['rollback_ordered', orderedOut],
		['restore_pending', restorePending],
	] as const)(
		'%s: every data-moving destructive door refuses at the door and at its job’s start; restore_code stays open',
		async (rule, plant) => {
			setServerState({ maintenance_mode: true });
			const root = scratchRoot();
			await writeRunJournal(root, plant());
			expect(dataMoving).toHaveLength(8);
			for (const what of dataMoving) {
				const refusal = await enterDestructiveDoor(
					what,
					SUPERUSER,
					executeOf(what),
					deps(root),
				).catch((error: unknown) => error);
				expect(ruleOf(refusal), what).toBe(`update.refused/${rule}`);
				if (DOOR_CLASSES[what]?.job === undefined) continue;
				let ran = false;
				const jobRefusal = await holdUpdateRunLock(
					what,
					{ principal: SUPERUSER, options: executeOf(what) },
					async () => {
						ran = true;
					},
					deps(root),
				).catch((error: unknown) => error);
				expect(ruleOf(jobRefusal), what).toBe(`update.refused/${rule}`);
				expect(ran, what).toBe(false);
			}
			// the remedy: restore_code passes both
			const release = await enterDestructiveDoor(
				'update_code.restore_code',
				SUPERUSER,
				{},
				deps(root),
			);
			await release();
			let restored = false;
			await holdUpdateRunLock(
				'update_code.restore_code',
				{ principal: SUPERUSER, options: {} },
				async () => {
					restored = true;
				},
				deps(root),
			);
			expect(restored).toBe(true);
		},
	);

	/**
	 * Review pass 2 of the Z8 range (#7 #9): the OPERATOR SCRIPT door
	 * (holdUpdateRunLockForScript — migrate_section_id_locators --apply) meets the same
	 * run-door answer, before the lock AND under it: an order planted while the lock is
	 * being taken is caught by the re-check, the body never runs, the lock is released.
	 */
	test.each([
		['rollback_ordered', orderedOut],
		['restore_pending', restorePending],
	] as const)(
		'%s: the operator script door refuses before the lock and again under it',
		async (rule, plant) => {
			const SCRIPT = 'migrate_section_id_locators';
			// 1. before the lock: refused, the lock never asked for, the body never run
			const planted = scratchRoot();
			await writeRunJournal(planted, plant());
			let acquired = 0;
			let ran = false;
			const before = await holdUpdateRunLockForScript(
				SCRIPT,
				async () => {
					ran = true;
				},
				{
					runsRoot: planted,
					imageRequestOutstanding: NO_IMAGE,
					acquire: async () => {
						acquired++;
						return { release: async () => {} };
					},
				},
			).catch((error: unknown) => error);
			expect(ruleOf(before)).toBe(`update.refused/${rule}`);
			expect(acquired).toBe(0);
			expect(ran).toBe(false);
			// 2. under the lock: the order lands WHILE the lock is taken — the re-check refuses
			const racing = scratchRoot();
			const lock = freeLock();
			const under = await holdUpdateRunLockForScript(
				SCRIPT,
				async () => {
					ran = true;
				},
				{
					runsRoot: racing,
					imageRequestOutstanding: NO_IMAGE,
					acquire: async () => {
						await writeRunJournal(racing, plant());
						return lock.acquire();
					},
				},
			).catch((error: unknown) => error);
			expect(ruleOf(under)).toBe(`update.refused/${rule}`);
			expect(ran).toBe(false);
			expect(lock.state.held).toBe(false);
			// control: an empty runs root runs the body and releases the lock
			const clean = freeLock();
			await holdUpdateRunLockForScript(
				SCRIPT,
				async () => {
					ran = true;
				},
				{ runsRoot: scratchRoot(), imageRequestOutstanding: NO_IMAGE, acquire: clean.acquire },
			);
			expect(ran).toBe(true);
			expect(clean.state.held).toBe(false);
		},
	);

	test('control: an ordered rollback against ANOTHER tree does not refuse (the previous tree, put back)', async () => {
		setServerState({ maintenance_mode: true });
		const root = scratchRoot();
		await writeRunJournal(root, orderedOut());
		const release = await enterDestructiveDoor(
			'add_hierarchy.reset_hierarchies',
			SUPERUSER,
			{},
			{
				...deps(root),
				booted: { release: '0.0.1-previous', digest: 'sha256:previous' },
			},
		);
		await release();
	});

	test('RCZ-144: a queued job whose maintenance window closed refuses at its start; its body never runs', async () => {
		const root = scratchRoot();
		setServerState({ maintenance_mode: true });
		// submission passes (the door releases the lock to its job)
		await enterDestructiveDoor('move_tld.move_tld', SUPERUSER, { dry_run: false }, deps(root));
		setServerState({ maintenance_mode: false }); // lifted while the job queued
		let ran = false;
		const refusal = await holdUpdateRunLock(
			'move_tld.move_tld',
			{ principal: SUPERUSER, options: { dry_run: false } },
			async () => {
				ran = true;
			},
			deps(root),
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.code).toBe('maintenance.mode_required');
		expect(ran).toBe(false);
	});

	test('RCZ-144: maintenance lifted WHILE the job waited for the lock refuses it UNDER the lock; the lock is released', async () => {
		const root = scratchRoot();
		setServerState({ maintenance_mode: true });
		const lock = freeLock();
		let ran = false;
		const refusal = await holdUpdateRunLock(
			'update_data_version.update_data_version',
			{ principal: SUPERUSER, options: { background_running: true } },
			async () => {
				ran = true;
			},
			{
				...deps(root),
				acquire: async () => {
					setServerState({ maintenance_mode: false });
					return lock.acquire();
				},
			},
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.code).toBe('maintenance.mode_required');
		expect(ran).toBe(false);
		expect(lock.state.held).toBe(false);
	});

	test('RCZ-144: a job re-proves the backup at its start (a backup gone stale refuses), unless the submission waived it', async () => {
		const root = scratchRoot();
		setServerState({ maintenance_mode: true });
		const stale = async () => {
			throw new Error('planted: backup no longer fresh');
		};
		let ran = false;
		const refusal = await holdUpdateRunLock(
			'update_code.restore_code',
			{ principal: SUPERUSER, options: {} },
			async () => {
				ran = true;
			},
			deps(root, stale),
		).catch((error: unknown) => error);
		expect(String(refusal)).toContain('planted: backup no longer fresh');
		expect(ran).toBe(false);
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		await holdUpdateRunLock(
			'update_code.restore_code',
			{ principal: SUPERUSER, options: { waive_backup: true } },
			async () => {
				ran = true;
			},
			deps(root, stale),
		);
		warn.mockRestore();
		expect(ran).toBe(true);
	});

	test('a job of a non-superuser, or under a key that is not a destructive job door, never runs', async () => {
		setServerState({ maintenance_mode: true });
		const root = scratchRoot();
		let ran = false;
		const body = async () => {
			ran = true;
		};
		expect(
			await codeOf(
				holdUpdateRunLock('move_tld.move_tld', { principal: ADMIN, options: {} }, body, deps(root)),
			),
		).toBe('perm.superuser_required');
		for (const what of [
			'move_tld',
			'add_hierarchy.reset_hierarchies',
			'check_config.set_notification',
		]) {
			expect(
				await codeOf(
					holdUpdateRunLock(what, { principal: SUPERUSER, options: {} }, body, deps(root)),
				),
				what,
			).toBe('internal.invariant');
		}
		expect(ran).toBe(false);
	});
});
