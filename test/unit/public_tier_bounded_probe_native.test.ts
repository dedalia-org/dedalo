/**
 * P2-14 — the public-tier reconcile's MariaDB probes are bounded ON THE SERVER, a
 * database found unreachable is not probed again in the same scan, and runs are serialized.
 *
 * THE FINDING. `tierRowIds` raced each `SELECT DISTINCT section_id` against a 5 s JS timer.
 * The timer only stopped WAITING: Bun's MySQL `cancel()` cannot stop a statement already
 * sent, so the statement kept running and kept its pooled connection. Each further table of
 * the same slow database sent another, and concurrent runs (boot scheduler, interval, an
 * operator's button) stacked theirs, holding the target pool that publish and delete share.
 *
 * SITUATION. Scratch tld `zzptb`, its OWN diffusion domain (DEDALO_DIFFUSION_DOMAIN pinned
 * for this file, restored after): one sql element → the suite target database
 * zzdTargetDatabases()[0] → TWO tables (`zzptb_a`, `zzptb_b`) relating section zzptb5,
 * which has one record. The scan is scoped to zzptb5. The MariaDB is the suite lane's own
 * (requireSuiteMariadb); the zzptb tables are never created there and nothing is written.
 *
 * ASSERTED
 *   B  the SERVER ends a slow probe: a pool that turns table A's probe into a long `SLEEP`
 *      (keeping whatever prefix the engine sent) is driven by the scan; when the scan returns,
 *      no probe statement is still running on the server, A is listed as not compared — and
 *      table B of the SAME database is still compared (its missing record reported): a slow
 *      table is not an unreachable database. Pre-fix the JS timer gave up after 5 s while the
 *      statement ran on.
 *   K  a database that does not ANSWER (a connection failure) is probed ONCE per scan: two
 *      tables, one probe, the database listed unreachable;
 *   K2 a probe that never answers at all (a hung connect) is given up at the client ceiling
 *      (TARGET_PROBE_CEILING_MS, above the server bound): the scan returns, the database is
 *      listed unreachable, its other table is not probed.
 *   P  the info panel's probe (getTargetDatabaseStatus): concurrent loads share ONE probe
 *      (single-flight), and a slow probe is ended by the server too.
 *   S  runs are serialized: a run queued behind a held run does not START until it settles
 *      (observed at the scan's first probe, waited for 5x the time the SAME reconcile takes
 *      to reach that probe unheld — measured first, so a slow host widens the window), and a
 *      FAILED run does not stall the line.
 * That only the run line drives the scan is public_tier_run_line_tripwire's (hermetic).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { SQL } from 'bun';
import { clearDiffusionTargetsCache } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import * as dbModule from '../../src/diffusion/targets/mariadb/db.ts';
import {
	closeAllTargetPools,
	getTargetDatabaseStatus,
	getTargetPool,
} from '../../src/diffusion/targets/mariadb/db.ts';
import {
	__test as reconcileTest,
	runPublicTierReconcile,
	scanPublicTier,
	type TargetPoolOf,
} from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import { requireSuiteMariadb, suiteMariadbAdminQuery } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const { serializedOperatorRun, TARGET_PROBE_CEILING_MS, TARGET_PROBE_SECONDS } = reconcileTest;

const DOMAIN = 'zzptb bounded probe domain';
const SECTION = 'zzptb5';
const [DATABASE] = zzdTargetDatabases() as [string];
/** A tag no other statement carries, so PROCESSLIST finds only this gate's probes. */
const PROBE_TAG = 'p2_14_bounded_probe';
/** Longer than the bound, so a probe the server does NOT end is still running at the check. */
const SLEEP_SECONDS = TARGET_PROBE_SECONDS + 4;

const SITUATION = situation({
	name: 'P2-14 public-tier bounded probe',
	tld: 'zzptb',
	nodes: [
		{ tipo: 'zzptb0', parent: 'dd1190', model: 'diffusion_domain', term: { 'lg-spa': DOMAIN } },
		{
			tipo: 'zzptb1',
			parent: 'zzptb0',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzptb sql element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzptb2', parent: 'zzptb1', model: 'database', term: { 'lg-spa': DATABASE } },
		{
			tipo: 'zzptb3',
			parent: 'zzptb2',
			model: 'table',
			term: { 'lg-spa': 'zzptb_a' },
			relations: [{ tipo: SECTION }],
		},
		{
			tipo: 'zzptb4',
			parent: 'zzptb2',
			model: 'table',
			term: { 'lg-spa': 'zzptb_b' },
			relations: [{ tipo: SECTION }],
		},
		{ tipo: SECTION, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzptb section' } },
	],
	records: [{ section_tipo: SECTION, section_id: 1 }],
});

const savedDomain = process.env.DEDALO_DIFFUSION_DOMAIN;

/** Probe statements of this gate still running on the suite server. */
async function runningProbes(): Promise<number> {
	const out = await suiteMariadbAdminQuery(
		`SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND INFO LIKE CONCAT('%', '${PROBE_TAG}', '%')`,
	);
	return Number(out.trim().split('\n').pop());
}

/** Wait (≤ 2 s) for the server to drop this gate's probes; their count when it stops. */
async function probesAfterSettling(): Promise<number> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const running = await runningProbes();
		if (running === 0) return 0;
		await Bun.sleep(200);
	}
	return runningProbes();
}

/**
 * The engine's bound on a scan probe, and the shorter one test B runs it under. The client gives
 * a probe up 2 s after the engine's bound, connect included: on a loaded machine that margin, not
 * the server, decided B. With 1 s the server has the whole client ceiling to answer in; B asserts
 * the real bound on the statement as sent, K2 that the ceiling lies above it.
 */
const SCAN_BOUND = `max_statement_time=${TARGET_PROBE_SECONDS} `;
const SHORT_SCAN_BOUND = 'max_statement_time=1 ';

/**
 * The real target pool, with a probe body matching `body` swapped for a long tagged SLEEP —
 * the server bound the engine wrapped around the body (or none) is kept, a scan's shortened, so
 * what bounds the sleep is what bounds a real probe. Other statements pass through.
 */
function slowPool(sent: string[], body: RegExp, sleepSeconds: number): TargetPoolOf {
	return ((database: string) => {
		const real = getTargetPool(database);
		const unsafe = (statement: string, params: unknown[]) => {
			sent.push(statement);
			if (!body.test(statement)) return real.unsafe(statement, params);
			const slowed = statement
				.replace(body, `SELECT /* ${PROBE_TAG} */ SLEEP(${sleepSeconds}) AS section_id`)
				.replace(SCAN_BOUND, SHORT_SCAN_BOUND);
			return real.unsafe(slowed, slowed.includes('?') ? params : []);
		};
		return { unsafe } as unknown as SQL;
	}) as TargetPoolOf;
}

/** A pool whose every statement fails the way a target that does not answer does. */
function deadPool(sent: string[]): TargetPoolOf {
	return (() => {
		const unsafe = (statement: string) => {
			sent.push(statement);
			return Promise.reject(
				Object.assign(new Error('connect ECONNREFUSED (planted)'), { code: 'ECONNREFUSED' }),
			);
		};
		return { unsafe } as unknown as SQL;
	}) as TargetPoolOf;
}

/** A pool whose every statement never answers — a connect that hangs. */
function hangPool(sent: string[]): TargetPoolOf {
	return (() => {
		const unsafe = (statement: string) => {
			sent.push(statement);
			return new Promise<never>(() => {});
		};
		return { unsafe } as unknown as SQL;
	}) as TargetPoolOf;
}

/** Ms from starting the public-tier reconcile (nothing held) to its first target-pool use. */
async function timeToFirstProbe(): Promise<number> {
	const started = performance.now();
	let reached = -1;
	const probe = spyOn(dbModule, 'getTargetPool');
	try {
		probe.mockImplementation((database: string) => {
			if (reached < 0) reached = performance.now() - started;
			probe.mockRestore();
			return getTargetPool(database);
		});
		await runPublicTierReconcile({ apply: false, scope: [SECTION] });
	} finally {
		probe.mockRestore();
	}
	// the floor: the control did reach the target (a reconcile that never probes measures nothing)
	expect(reached).toBeGreaterThanOrEqual(0);
	return reached;
}

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [DATABASE]);
	await dropSituation(SITUATION);
	expect(await residueOf(SITUATION)).toBe(0);
	await ensureSituation(SITUATION);
	process.env.DEDALO_DIFFUSION_DOMAIN = DOMAIN;
	clearDiffusionTargetsCache();
}, 120_000);

afterAll(async () => {
	if (savedDomain === undefined) delete process.env.DEDALO_DIFFUSION_DOMAIN;
	else process.env.DEDALO_DIFFUSION_DOMAIN = savedDomain;
	clearDiffusionTargetsCache();
	await closeAllTargetPools();
	await dropSituation(SITUATION);
	expect(await residueOf(SITUATION)).toBe(0);
}, 120_000);

describe('P2-14 — public-tier probes are bounded on the server and serialized', () => {
	test('B the server ends a slow probe; the other table of the database is still compared', async () => {
		expect(await runningProbes()).toBe(0);
		const sent: string[] = [];
		const slowA = /SELECT DISTINCT section_id FROM `zzptb_a`.*$/s;
		const scan = await scanPublicTier([SECTION], {
			poolOf: slowPool(sent, slowA, SLEEP_SECONDS),
		});
		// The floor: both tables were probed (a scan that probed nothing passes vacuously).
		expect(sent.length).toBe(2);
		expect(sent[0]).toContain(SCAN_BOUND);
		// Nothing of the slow probe is left running on the server once the scan has answered.
		expect(await probesAfterSettling()).toBe(0);
		expect(scan.unreachable).toEqual([
			`${DATABASE}|zzptb_a (scan exceeded ${TARGET_PROBE_SECONDS}s)`,
		]);
		// zzptb_b answered (a missing table = nothing published): record 1 is reported missing there.
		expect(scan.missing).toContainEqual({
			target: `${DATABASE}|zzptb_b`,
			section_tipo: SECTION,
			section_id: 1,
		});
	}, 60_000);

	test('K a database that does not answer is probed once per scan', async () => {
		const sent: string[] = [];
		const scan = await scanPublicTier([SECTION], { poolOf: deadPool(sent) });
		expect(scan.unreachable).toEqual([DATABASE]);
		expect(sent.length).toBe(1);
	}, 60_000);

	test('K2 a probe that never answers is given up at the client ceiling; the database is listed unreachable', async () => {
		// the ceiling sits ABOVE the server bound: a statement the server ends answers first
		expect(TARGET_PROBE_CEILING_MS).toBeGreaterThan(TARGET_PROBE_SECONDS * 1000);
		const sent: string[] = [];
		const started = performance.now();
		const scan = await scanPublicTier([SECTION], { poolOf: hangPool(sent) });
		const elapsed = performance.now() - started;
		expect(scan.unreachable).toEqual([DATABASE]);
		expect(sent.length).toBe(1);
		expect(elapsed).toBeGreaterThanOrEqual(TARGET_PROBE_CEILING_MS - 50);
		expect(elapsed).toBeLessThan(TARGET_PROBE_CEILING_MS + 5_000);
	}, 60_000);

	test('P the panel probe: concurrent loads share one probe; a slow one is ended by the server', async () => {
		await closeAllTargetPools(); // a fresh memo
		const [first, second] = await Promise.all([
			getTargetDatabaseStatus(DATABASE),
			getTargetDatabaseStatus(DATABASE),
		]);
		expect(first.ok).toBe(true);
		expect(second).toBe(first);

		await closeAllTargetPools();
		const sent: string[] = [];
		// longer than the panel's bound (3 s) and than the settling wait after it
		const slow = await getTargetDatabaseStatus(
			DATABASE,
			slowPool(sent, /SELECT 1$/, 8) as typeof getTargetPool,
		);
		expect(sent.length).toBe(1);
		expect(slow.ok).toBe(false);
		expect(await probesAfterSettling()).toBe(0);
		await closeAllTargetPools();
	}, 60_000);
	test('S a queued run starts only after the held one settles; a failed run does not stall the line', async () => {
		// the CONTROL: how long the same reconcile, nothing held, takes to reach its first probe
		const quietMs = Math.max(300, 5 * (await timeToFirstProbe()));
		const order: string[] = [];
		let release: () => void = () => {};
		const held = serializedOperatorRun(
			() =>
				new Promise<void>((resolve) => {
					release = () => {
						order.push('held settled');
						resolve();
					};
				}),
		);
		const probe = spyOn(dbModule, 'getTargetPool');
		try {
			const failing = serializedOperatorRun(async () => {
				order.push('failing ran');
				throw new Error('planted run failure');
			});
			// The reconcile's START is observed where it first touches the target: its scan's
			// first probe goes through the target pool, here wrapped to record the moment.
			probe.mockImplementation((database: string) => {
				if (!order.includes('reconcile started')) order.push('reconcile started');
				probe.mockRestore();
				return getTargetPool(database);
			});
			const queued = runPublicTierReconcile({ apply: false, scope: [SECTION] });
			await Bun.sleep(quietMs);
			expect(order).toEqual([]);
			release();
			await held;
			await expect(failing).rejects.toThrow('planted run failure');
			const report = await queued;
			expect(order).toEqual(['held settled', 'failing ran', 'reconcile started']);
			expect(report.applied).toBe(0);
		} finally {
			probe.mockRestore();
			release(); // a failed assertion never leaves the process's run line blocked
			await held;
		}
	}, 60_000);
});
