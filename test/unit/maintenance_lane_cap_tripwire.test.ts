/**
 * MAINTENANCE LANE — the operator's reserved slot and the per-user cap (RCZ-142,
 * owner ruling 2026-12-18).
 *
 * THE DEFECT CLASS. The maintenance lane is a 2-slot FIFO shared by every tool's
 * background job (CSV / MARC21 / Zotero import, propagate_component_data,
 * update_cache, the acquisition previews) and by the superuser's own doors (code
 * update and restore, data version update, ontology update, backup, release build).
 * A cataloguer queueing twenty imports put root's code update behind all of them for
 * hours. Closed at the FRAMEWORK, twice:
 *
 *  (a) RESERVED OPERATOR SLOT (media/jobs.ts RESERVED_OPERATOR_SLOTS): a job whose
 *      door declares `operatorSlot` AND whose owner is the superuser takes a slot on
 *      top of the budget that no other job can take, and waits ahead of every other
 *      waiter. Legs 1–2.
 *  (b) PER-USER CAP (tools/background.ts admitMaintenanceLane): a non-superuser may
 *      hold at most DEDALO_JOB_LANE_MAINTENANCE_PER_USER live maintenance jobs; the
 *      next is refused in the same synchronous step, nothing queued. Leg 3.
 *
 * And what keeps them true as the tree grows (legs 4–6): every tool action declared
 * on the maintenance lane is covered by the cap (DRIVEN, per action, through the
 * real loaded module); no tool submits to the job manager by any door but
 * scheduleBackground; and `operatorSlot` is declared by the operator doors only.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sourceRootsOf } from '../../scripts/lib/production_corpus.ts';
import { config } from '../../src/config/config.ts';
import { ok, toDedaloError, toErrorBody } from '../../src/core/errors/convert.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import {
	type JobLane,
	type JobRecord,
	type JobWorker,
	MediaJobManager,
	mediaJobs,
} from '../../src/core/media/jobs.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { SUPERUSER_ID } from '../../src/core/security/superuser.ts';
import { __test, scheduleBackground } from '../../src/core/tools/background.ts';
import type { LoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionSpec, ToolServerModule } from '../../src/core/tools/module.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { writePathSourceFiles } from '../helpers/write_path_corpus.ts';

const { admitMaintenanceLane } = __test;

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CATALOGUER = 930_142;
const OTHER_USER = 930_143;
const PRINCIPAL: Principal = { userId: CATALOGUER, isGlobalAdmin: false, isDeveloper: false };

/** A worker that runs until its job is stopped — a slot holder the gate controls. */
function heldWorker(): { worker: JobWorker; release: () => void } {
	let release = (): void => undefined;
	const settled = new Promise<void>((resolve) => {
		release = resolve;
	});
	const worker: JobWorker = ({ signal }) =>
		new Promise((resolve) => {
			signal.addEventListener('abort', () => resolve(null), { once: true });
			void settled.then(() => resolve(null));
		});
	return { worker, release };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

/** Jobs this file put on the PROCESS manager — stopped after each test. */
const planted: string[] = [];
afterEach(async () => {
	for (const id of planted.splice(0)) mediaJobs.stop(id);
	await tick();
});

function plantLive(userId: number, lane: JobLane = 'maintenance'): JobRecord {
	const record = mediaJobs.submit('zz_rcz142_hold', heldWorker().worker, { lane, userId });
	planted.push(record.id);
	return record;
}

function codeOf(run: () => unknown): string | null {
	try {
		run();
		return null;
	} catch (error) {
		return isDedaloError(error) ? error.code : `untyped: ${String(error)}`;
	}
}

describe('1. the reserved operator slot: root’s update never waits behind tool work', () => {
	test('a full lane and a tool backlog: the superuser’s operator job starts AT ONCE', async () => {
		const manager = new MediaJobManager({ budgets: { maintenance: 2 } });
		const holders = [heldWorker(), heldWorker()];
		const tools = holders.map((h, i) =>
			manager.submit(`tool_import_${i}`, h.worker, { lane: 'maintenance', userId: 7 }),
		);
		const backlog = Array.from({ length: 18 }, (_, i) =>
			manager.submit(`tool_backlog_${i}`, heldWorker().worker, {
				lane: 'maintenance',
				userId: 100 + i,
			}),
		);
		await tick();
		expect(tools.map((job) => manager.status(job.id)?.status)).toEqual(['running', 'running']);
		expect(manager.laneDepths().maintenance).toEqual({
			active: 2,
			queued: 18,
			max: 2,
			reserved: 1,
		});

		const update = manager.submit('update_code', heldWorker().worker, {
			lane: 'maintenance',
			userId: SUPERUSER_ID,
			operatorSlot: true,
		});
		await tick();
		// NOT queued 19th: the reserved slot, at once
		expect(manager.status(update.id)?.status).toBe('running');
		expect(manager.laneDepths().maintenance.active).toBe(3);
		expect(backlog.every((job) => manager.status(job.id)?.status === 'queued')).toBe(true);

		// the reserve is NEVER tool work's: the update ends, no backlog job takes its slot
		manager.stop(update.id);
		await tick();
		expect(manager.laneDepths().maintenance.active).toBe(2);
		expect(backlog.every((job) => manager.status(job.id)?.status === 'queued')).toBe(true);

		for (const job of [...tools, ...backlog]) manager.stop(job.id);
		await tick();
	});

	test('a second operator job waits AHEAD of the whole tool backlog', async () => {
		const manager = new MediaJobManager({ budgets: { maintenance: 2 } });
		const holders = [heldWorker(), heldWorker()];
		const tools = holders.map((h, i) =>
			manager.submit(`tool_${i}`, h.worker, { lane: 'maintenance', userId: 7 }),
		);
		const backlog = Array.from({ length: 5 }, (_, i) =>
			manager.submit(`tool_backlog_${i}`, heldWorker().worker, {
				lane: 'maintenance',
				userId: 200 + i,
			}),
		);
		const first = manager.submit('update_data_version', heldWorker().worker, {
			lane: 'maintenance',
			userId: SUPERUSER_ID,
			operatorSlot: true,
		});
		const second = manager.submit('make_backup', heldWorker().worker, {
			lane: 'maintenance',
			userId: SUPERUSER_ID,
			operatorSlot: true,
		});
		await tick();
		expect(manager.status(first.id)?.status).toBe('running');
		expect(manager.status(second.id)?.status).toBe('queued');
		// a TOOL slot frees: the operator waiter takes it, not the oldest tool waiter
		holders[0]?.release();
		await tick();
		expect(manager.status(second.id)?.status).toBe('running');
		expect(backlog.map((job) => manager.status(job.id)?.status)).toEqual(Array(5).fill('queued'));
		// the operators end: the first's slot goes to the backlog (the second still fills
		// the reserve), the second's is the reserve's own — tools keep their whole budget
		manager.stop(first.id);
		await tick();
		manager.stop(second.id);
		await tick();
		expect(manager.laneDepths().maintenance).toEqual({ active: 2, queued: 4, max: 2, reserved: 1 });
		for (const job of [tools[1], first, second, ...backlog]) manager.stop(job?.id ?? '');
		await tick();
	});

	test('a QUEUED operator job stopped leaves the operator queue: no dead grant, no leaked slot', async () => {
		const manager = new MediaJobManager({ budgets: { maintenance: 2 } });
		const holders = [heldWorker(), heldWorker()];
		const tools = holders.map((h, i) =>
			manager.submit(`tool_${i}`, h.worker, { lane: 'maintenance', userId: 7 }),
		);
		const waiting = manager.submit('tool_waiting', heldWorker().worker, {
			lane: 'maintenance',
			userId: 8,
		});
		const update = manager.submit('update_data_version', heldWorker().worker, {
			lane: 'maintenance',
			userId: SUPERUSER_ID,
			operatorSlot: true,
		});
		const queuedUpdate = manager.submit('update_code', heldWorker().worker, {
			lane: 'maintenance',
			userId: SUPERUSER_ID,
			operatorSlot: true,
		});
		await tick();
		expect(manager.status(queuedUpdate.id)?.status).toBe('queued');
		expect(manager.laneDepths().maintenance).toEqual({ active: 3, queued: 2, max: 2, reserved: 1 });

		// stopped while QUEUED: it leaves the operator queue
		manager.stop(queuedUpdate.id);
		await tick();
		expect(manager.laneDepths().maintenance).toEqual({ active: 3, queued: 1, max: 2, reserved: 1 });

		// a tool slot frees: the TOOL waiter takes it (no dead operator grant ahead of it)…
		holders[0]?.release();
		await tick();
		expect(manager.status(waiting.id)?.status).toBe('running');
		// …and every slot comes back: nothing counted for a job that never ran
		for (const job of [tools[1], waiting, update]) manager.stop(job?.id ?? '');
		await tick();
		expect(manager.laneDepths().maintenance).toEqual({ active: 0, queued: 0, max: 2, reserved: 1 });
	});
});

describe('2. the reserve is a declaration AND an identity, never either alone', () => {
	test.each([
		['a non-superuser declaring operatorSlot', 7, true],
		['the superuser without the declaration (tool work of root’s)', SUPERUSER_ID, false],
	])('%s queues like any other job', async (_label, userId, operatorSlot) => {
		const manager = new MediaJobManager({ budgets: { maintenance: 2 } });
		const tools = [0, 1].map((i) =>
			manager.submit(`tool_${i}`, heldWorker().worker, { lane: 'maintenance', userId: 7 }),
		);
		const claimant = manager.submit('claimant', heldWorker().worker, {
			lane: 'maintenance',
			userId,
			operatorSlot,
		});
		await tick();
		expect(manager.status(claimant.id)?.status).toBe('queued');
		expect(manager.laneDepths().maintenance.active).toBe(2);
		for (const job of [...tools, claimant]) manager.stop(job.id);
		await tick();
	});

	test('a lane with no reserve gives the declaration nothing (export: budget only)', async () => {
		const manager = new MediaJobManager({ budgets: { export: 1 } });
		const holder = manager.submit('export_walk', heldWorker().worker, {
			lane: 'export',
			userId: 7,
		});
		const claimant = manager.submit('claimant', heldWorker().worker, {
			lane: 'export',
			userId: SUPERUSER_ID,
			operatorSlot: true,
		});
		await tick();
		expect(manager.status(claimant.id)?.status).toBe('queued');
		expect(manager.laneDepths().export).toEqual({ active: 1, queued: 1, max: 1 });
		for (const job of [holder, claimant]) manager.stop(job.id);
		await tick();
	});
});

describe('3. the per-user cap: refused in the submit step, nothing queued', () => {
	const coordinates = { tool: 'tool_planted', method: 'import_files' };

	test('at the cap a non-superuser is refused; another user and the superuser are not', () => {
		const limit = config.ops.maintenanceJobsPerUser;
		expect(limit).toBeGreaterThanOrEqual(1);
		for (let i = 0; i < limit; i++) {
			plantLive(CATALOGUER);
			plantLive(SUPERUSER_ID);
		}
		expect(mediaJobs.liveJobCount('maintenance', CATALOGUER)).toBe(limit);
		expect(mediaJobs.liveJobCount('maintenance', SUPERUSER_ID)).toBeGreaterThanOrEqual(limit);
		expect(codeOf(() => admitMaintenanceLane('maintenance', CATALOGUER, coordinates))).toBe(
			'tool.too_many_maintenance_jobs',
		);
		expect(codeOf(() => admitMaintenanceLane('maintenance', OTHER_USER, coordinates))).toBeNull();
		expect(codeOf(() => admitMaintenanceLane('maintenance', SUPERUSER_ID, coordinates))).toBeNull();
		// another lane is not this cap's
		expect(codeOf(() => admitMaintenanceLane('media', CATALOGUER, coordinates))).toBeNull();
	});

	test('the refusal carries the limit; a finished job gives its place back', async () => {
		const held = [plantLive(CATALOGUER), plantLive(CATALOGUER)];
		let refusal: unknown = null;
		try {
			admitMaintenanceLane('maintenance', CATALOGUER, coordinates, 2);
		} catch (error) {
			refusal = error;
		}
		expect(isDedaloError(refusal) && refusal.code).toBe('tool.too_many_maintenance_jobs');
		expect(isDedaloError(refusal) && refusal.details).toEqual({ limit: 2 });
		mediaJobs.stop(held[0]?.id ?? '');
		await tick();
		expect(mediaJobs.liveJobCount('maintenance', CATALOGUER)).toBe(1);
		expect(
			codeOf(() => admitMaintenanceLane('maintenance', CATALOGUER, coordinates, 2)),
		).toBeNull();
	});

	/**
	 * NOT RETRYABLE ON THE WIRE (review S2, 2026-12-18). A background tool_request is
	 * MUTATING and ledgered (scheduling a job is a write), so the refusal leaves an
	 * `ambiguous` idempotency reservation. A RETRYABLE code is resent by the browser
	 * transport under the same key and answered idempotency.outcome_unknown — the user
	 * would read "may already have been applied" instead of the cap (the masking itself:
	 * client_idempotency_tripwire, "CONTROL: the same throw from an undeclared action").
	 * An automatic resend cannot free a slot an import holds for hours anyway.
	 */
	test('the refusal reaches the client NOT retryable — the transport never resends it', () => {
		for (let i = 0; i < 2; i++) plantLive(CATALOGUER);
		let refusal: unknown = null;
		try {
			admitMaintenanceLane('maintenance', CATALOGUER, coordinates, 2);
		} catch (error) {
			refusal = error;
		}
		const body = toErrorBody(toDedaloError(refusal));
		expect(body.code).toBe('tool.too_many_maintenance_jobs');
		expect(body.retryable).toBe(false);
		expect(body.details).toEqual({ limit: 2 });
	});

	test('scheduleBackground refuses BEFORE the job exists — whatever the action’s own admit says', () => {
		const limit = config.ops.maintenanceJobsPerUser;
		for (let i = 0; i < limit; i++) plantLive(CATALOGUER);
		let handlerRan = false;
		const spec: ToolActionSpec = {
			permission: null,
			gatedInHandler: 'gate fixture — the framework cap is under test',
			admit: () => undefined, // an action whose own policy admits everything
			handler: async () => {
				handlerRan = true;
				return ok(true, { requestId: 'rcz142' });
			},
		};
		const module: ToolServerModule = {
			name: 'tool_planted',
			apiActions: { import_files: spec },
			backgroundRunnable: ['import_files'],
			backgroundLanes: { import_files: 'maintenance' },
		};
		const loaded: LoadedTool = { module, dir: '/x', rootIndex: 0 };
		const before = mediaJobs.liveJobCount('maintenance', CATALOGUER);
		expect(
			codeOf(() => scheduleBackground(loaded, 'import_files', spec, {}, PRINCIPAL, CATALOGUER)),
		).toBe('tool.too_many_maintenance_jobs');
		expect(mediaJobs.liveJobCount('maintenance', CATALOGUER)).toBe(before);
		expect(handlerRan).toBe(false);
	});
});

/** Every `tools/<tool>/server/index.ts` that exists (the shared corpus lister). */
function toolServerEntries(): string[] {
	return sourceRootsOf('.')
		.filter((dir) => dir.startsWith(join(REPO_ROOT, 'tools')))
		.map((dir) => join(dir, 'index.ts'))
		.filter((entry) => existsSync(entry));
}

/** The (module, action) pairs a module declares on the maintenance lane. */
function maintenanceActions(module: ToolServerModule): string[] {
	return Object.entries(module.backgroundLanes ?? {})
		.filter(([, lane]) => lane === 'maintenance')
		.map(([action]) => action);
}

describe('4. EVERY maintenance-lane tool action is covered by the framework cap (driven)', () => {
	test('each one, through its REAL loaded module, is refused at the cap', async () => {
		const covered: string[] = [];
		const uncovered: string[] = [];
		for (const entry of toolServerEntries()) {
			const module = ((await import(entry)) as { tool?: ToolServerModule }).tool;
			if (module === undefined) continue;
			for (const action of maintenanceActions(module)) {
				for (
					let i = mediaJobs.liveJobCount('maintenance', CATALOGUER);
					i < config.ops.maintenanceJobsPerUser;
					i++
				) {
					plantLive(CATALOGUER);
				}
				// the action's own admit is the tool's policy (option checks, its own caps);
				// the stub proves the FRAMEWORK refuses for this declared (module, action)
				const spec: ToolActionSpec = {
					permission: null,
					gatedInHandler: 'gate fixture — the framework cap is under test',
					handler: async () => ok(true, { requestId: 'rcz142' }),
				};
				const loaded: LoadedTool = { module, dir: entry, rootIndex: 0 };
				const code = codeOf(() =>
					scheduleBackground(loaded, action, spec, {}, PRINCIPAL, CATALOGUER),
				);
				(code === 'tool.too_many_maintenance_jobs' ? covered : uncovered).push(
					`${module.name}::${action}${code === 'tool.too_many_maintenance_jobs' ? '' : ` (${code})`}`,
				);
			}
		}
		// FLOOR: the population this rule is about (CSV / MARC21 / Zotero imports,
		// propagate, update_cache, two acquisition previews, the dev template)
		expect(covered.length).toBeGreaterThanOrEqual(8);
		expect(covered).toContain('tool_import_dedalo_csv::import_files');
		expect(covered).toContain('tool_update_cache::update_cache');
		expect(uncovered).toEqual([]);
	});
});

/** Files under tools/ that SUBMIT to the job manager themselves (bypassing scheduleBackground). */
function directSubmitters(files: readonly { path: string; source: string }[]): string[] {
	return files
		.filter(({ source }) => /(?:from\s+|import\s*\(\s*)'[^']*media\/jobs\.ts'/.test(source))
		.filter(({ source }) => /\.submit\s*\(/.test(source))
		.map(({ path }) => path);
}

describe('5. no tool reaches the job manager but through scheduleBackground', () => {
	test('no file under tools/ submits a job itself', () => {
		const files = writePathSourceFiles()
			.filter((relative) => relative.startsWith('tools/'))
			.map((relative) => ({
				path: relative,
				source: stripComments(readFileSync(join(REPO_ROOT, relative), 'utf8')),
			}));
		expect(files.length).toBeGreaterThanOrEqual(100);
		expect(directSubmitters(files)).toEqual([]);
	});

	test('POSITIVE CONTROL: a planted direct submit is caught; a non-job submit is not', () => {
		expect(
			directSubmitters([
				{
					path: 'tools/tool_x/server/index.ts',
					source:
						"const { mediaJobs } = await import('../../../src/core/media/jobs.ts');\nmediaJobs.submit('k', w, { lane: 'maintenance', userId });",
				},
				{ path: 'tools/tool_y/server/index.ts', source: 'form.submit({});' },
			]),
		).toEqual(['tools/tool_x/server/index.ts']);
	});
});

/**
 * THE OPERATOR DOORS — the only sites that may name `operatorSlot`. Closed list, per
 * file: a new operator door is an owner decision (RCZ-142) and lands here with it.
 * EVERY occurrence of the identifier counts — a property, a shorthand
 * (`{ lane, operatorSlot }`), an assignment (`meta.operatorSlot = true`); a spread
 * carries a declaration made in some file, which is counted there. jobs.ts is pinned
 * at its own two (the meta type and the reserve's check), never excluded.
 */
const OPERATOR_DOORS: Record<string, number> = {
	'src/core/media/jobs.ts': 2, // JobSubmitMeta.operatorSlot + takesOperatorSlot
	'src/core/area_maintenance/widgets/update_code.ts': 2, // update + restore
	'src/core/area_maintenance/widgets/update_data_version.ts': 1,
	'src/core/area_maintenance/widgets/update_ontology.ts': 1,
	'src/core/area_maintenance/widgets/build_database_version.ts': 1,
	'src/core/area_maintenance/backup.ts': 1,
};

function operatorSlotSites(
	files: readonly { path: string; source: string }[],
): Record<string, number> {
	const sites: Record<string, number> = {};
	for (const { path, source } of files) {
		const count = source.match(/\boperatorSlot\b/g)?.length ?? 0;
		if (count > 0) sites[path] = count;
	}
	return sites;
}

describe('6. operatorSlot is declared by the operator doors only', () => {
	test('the census over src/ + tools/ + scripts/ equals the closed list', () => {
		const files = writePathSourceFiles().map((relative) => ({
			path: relative,
			source: stripComments(readFileSync(join(REPO_ROOT, relative), 'utf8')),
		}));
		expect(operatorSlotSites(files)).toEqual(OPERATOR_DOORS);
	});

	test('POSITIVE CONTROL: a planted declaration is caught in every spelling', () => {
		expect(
			operatorSlotSites([
				{
					path: 'tools/tool_x/server/index.ts',
					source: "{ lane: 'maintenance', operatorSlot: true }",
				},
				{
					path: 'src/core/zz/shorthand.ts',
					source: "const operatorSlot = true; submit(k, w, { lane: 'maintenance', operatorSlot });",
				},
				{ path: 'src/core/zz/assigned.ts', source: 'meta.operatorSlot = true;' },
				{ path: 'src/core/zz/other.ts', source: 'const operatorSlots = 1;' },
			]),
		).toEqual({
			'tools/tool_x/server/index.ts': 1,
			'src/core/zz/shorthand.ts': 2,
			'src/core/zz/assigned.ts': 1,
		});
	});
});
