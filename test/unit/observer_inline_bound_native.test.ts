/**
 * BOUND + DEFER (RC deep audit RCZ-012, owner ruling 2026-12-17).
 *
 * One save may expand to more mirror targets than a request should recompute
 * inline. Up to OBSERVER_INLINE_TARGETS_MAX (counted over the save's whole
 * propagation) the recomputes run inside the save; past it an edge's targets
 * become durable dd1604 `recompute` rows (obligation_ledger.ts
 * THE DEFERRED STEPS), written before the save answers and drained by a
 * maintenance-lane background job.
 *
 * SITUATION (`zzxrb`, built through the engine's node write, dropped after):
 *   zzxrb1 TERM section — zzxrb2: the MIRROR (external, set_dato_external on the
 *                         indexer): which REF records point at this term;
 *   zzxrb3 REF section  — zzxrb4: the INDEXER (autocomplete_hi → TERM).
 * One REF save pointing at SIX terms = one edge with six targets.
 *
 * The bound is a frozen config key, so the deferring legs run in a CHILD with
 * OBSERVER_INLINE_TARGETS_MAX=3 (test/helpers/child_driver.ts — the real
 * config path, no seam):
 *   B1  within the bound (this process, default): six recomputes inline, none deferred;
 *   B2  past the bound: the six are deferred (counted, one background job), and
 *       the job converges every mirror and settles every row;
 *   B3  the process dies before its job ran: the rows survive, owned by a dead
 *       process, and the next boot's replay converges the mirrors;
 *   B4  a refused job submit: the group drains in the request instead — never lost;
 *   B5  the deferral writes ONE multi-row INSERT per REPLAY_PAGE targets, never a
 *       row at a time (the request pays a statement per page): 2 pages + 1 → three
 *       statements of 200/200/1, every row pending, one group, one TM high water.
 *   B6  a STOPPED job (its signal aborted) settles nothing: every row stays
 *       pending for the next boot's replay.
 *   B7  many writes of ONE transaction that reach the same terms defer each once,
 *       into one group and one job (RDA-129);
 *   B8  the bound counts the whole cascade: a relay's hops share the save's
 *       allowance, they never start one each (RDA-130);
 *   B9  an information field's targets are bounded like a mirror's (RDA-184);
 *   B10 a deferred mirror that did not change hops nowhere: its observer writes
 *       history on the changed record only (RDA-207);
 *   B11 a cyclic graph ends across a deferral: nothing is deferred again (RDA-208);
 *   B12 a running server adopts what a dead process left (RDA-165), and leaves a
 *       FAILED row — it has no owner — to the boot replay.
 * More nodes: zzxrb5 INFO of the mirror (B10); zzxrb6 → info zzxrb7 (B9); zzxrb8 →
 * relay zzxrb9 → info zzxrb10 (B8); zzxrb11 ⇄ zzxrb12 relays on TERM (B11).
 * Mutant (the drain keeps the save's bound) → B11 red; mutant (childGuardOf
 * without `deferral`) → B8 red; mutant (a deferred mirror hops 'always') → B10 red.
 * Mutant (admitInline never defers) → B2, B3, B4 red; mutant (a per-row
 * insert loop in persistDeferredSteps) → B5 red; mutant (the drain ignores the
 * signal) → B6 red.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import {
	type CascadeStep,
	newCascadeDeferral,
} from '../../src/core/section/record/cascade_deferral.ts';
import type { CascadeGuard } from '../../src/core/section/record/observers.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	adoptOrphanedObligations,
	OBSERVER_OBLIGATION_KIND,
	REPLAY_PAGE,
	replayPendingObligations,
	settleDeferredSteps,
} from '../../src/core/section_record/obligation_ledger.ts';
import * as store from '../../src/core/section_record/pending_task_store.ts';
import {
	PENDING_TASK_TABLE,
	pendingTaskHighWater,
} from '../../src/core/section_record/pending_task_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { childDriver, driverResult, repoModule } from '../helpers/child_driver.ts';

const TERM = 'zzxrb1';
const MIRROR = 'zzxrb2';
const REF = 'zzxrb3';
const INDEXER = 'zzxrb4';
const MIRROR_INFO = 'zzxrb5';
const INFO_INDEXER = 'zzxrb6';
const INFO = 'zzxrb7';
const RELAY_INDEXER = 'zzxrb8';
const RELAY = 'zzxrb9';
const RELAY_INFO = 'zzxrb10';
const RING_A = 'zzxrb11';
const RING_B = 'zzxrb12';
const TERMS = [1, 2, 3, 4, 5, 6];
const USER_ID = -1;
const CHILD_BOUND = '3';

const OBSERVABLE = { use_self_section: false, use_observable_dato: true };

/** An information field on TERM observing `observed`. */
function info(tipo: string, observed: string, server: Record<string, unknown>) {
	return {
		tipo,
		model: 'component_info',
		parent: TERM,
		properties: { observe: [{ component_tipo: observed, server }] },
	};
}

/** A relay on TERM: `observed` changed on a term → the terms it names. */
function relay(tipo: string, observed: string) {
	return {
		tipo,
		model: 'component_autocomplete',
		parent: TERM,
		properties: { observe: [{ component_tipo: observed, server: { config: OBSERVABLE } }] },
	};
}

/** A second link field on REF. */
function indexer(tipo: string) {
	return { tipo, model: 'component_autocomplete_hi', parent: REF, properties: {} };
}

/** B8: terms 1 and 2 name three terms each, two shared. B11: a ring over terms 1 and 2. */
function termRelations(id: number): Record<string, unknown[]> {
	const relayed: Record<number, number[]> = { 1: [3, 4, 5], 2: [4, 5, 6] };
	const ring = id <= 2 ? [1, 2] : [];
	return {
		[RELAY]: termLocators(RELAY, relayed[id] ?? []),
		[RING_A]: termLocators(RING_A, ring),
		[RING_B]: termLocators(RING_B, ring),
	};
}

function termLocators(from: string, terms: readonly number[]) {
	return terms.map((term, index) => ({
		id: index + 1,
		type: 'dd151',
		section_id: term,
		section_tipo: TERM,
		from_component_tipo: from,
	}));
}

const SITUATION = situation({
	tld: 'zzxrb',
	name: 'observer inline bound (RCZ-012)',
	nodes: [
		{ tipo: TERM, model: 'section', parent: 'dd14' },
		{
			tipo: MIRROR,
			model: 'component_autocomplete',
			parent: TERM,
			properties: {
				source: { mode: 'external', section_to_search: [REF], component_to_search: [INDEXER] },
				observe: [
					{
						component_tipo: INDEXER,
						server: {
							config: { use_self_section: false, use_observable_dato: true },
							perform: { function: 'set_dato_external', params: { references_limit: 0 } },
						},
					},
				],
			},
		},
		{ tipo: REF, model: 'section', parent: 'dd14' },
		{
			tipo: INDEXER,
			model: 'component_autocomplete_hi',
			parent: REF,
			properties: {
				config_relation: { relation_type: 'dd96' },
				observers: [{ section_tipo: TERM, component_tipo: MIRROR }],
			},
		},
		info(MIRROR_INFO, MIRROR, { filter: false }),
		indexer(INFO_INDEXER),
		info(INFO, INFO_INDEXER, { config: OBSERVABLE }),
		indexer(RELAY_INDEXER),
		relay(RELAY, RELAY_INDEXER),
		info(RELAY_INFO, RELAY, { config: OBSERVABLE }),
		relay(RING_A, RING_B),
		relay(RING_B, RING_A),
	],
	records: [
		...TERMS.map((id) => ({
			section_tipo: TERM,
			section_id: id,
			columns: { relation: { [MIRROR]: [], ...termRelations(id) } },
		})),
		...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((id) => ({
			section_tipo: REF,
			section_id: id,
			columns: { relation: { [INDEXER]: [] } },
		})),
	],
});

const driver = childDriver('observer_inline_bound');

const CHILD_HEAD = `
await import(${repoModule('src/core/components/registry.ts')});
const { getCounters } = await import(${repoModule('src/core/api/counter_store.ts')});
const { mediaJobs } = await import(${repoModule('src/core/media/jobs.ts')});
const { saveComponentData } = await import(${repoModule('src/core/section/record/save_component.ts')});
const { withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const { spyOn } = await import('bun:test');
const count = (name) => getCounters()[name] ?? 0;
`;

/** A root guard whose bound left these terms' mirrors to the background. */
function guardOwing(terms: readonly number[]): CascadeGuard {
	const steps: CascadeStep[] = terms.map((sectionId) => ({
		kind: 'mirror',
		observerTipo: MIRROR,
		sectionTipo: TERM,
		sectionId,
		depth: 0,
		chain: ['gate'],
	}));
	const deferral = { ...newCascadeDeferral(), unwritten: steps };
	return {
		depth: 0,
		maxDepth: 8,
		visited: new Set(),
		recomputed: new Set(),
		chain: ['gate'],
		deferral,
	};
}

function indexerLocator(term: number) {
	return { type: 'dd96', section_id: term, section_tipo: TERM, from_component_tipo: INDEXER };
}

/** The TERM ids whose mirror lists REF record `ref`. */
async function termsListing(ref: number): Promise<number[]> {
	const table = (await getMatrixTableFromTipo(TERM)) ?? 'matrix';
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${table}"
		  WHERE section_tipo = $1
		    AND relation->$2 @> $3::text::jsonb
		  ORDER BY section_id`,
		[TERM, MIRROR, encodeForJsonb([{ section_tipo: REF, section_id: ref }])],
	)) as { section_id: number | string }[];
	return rows.map((row) => Number(row.section_id));
}

/** The observer-obligation rows naming a TERM record. */
async function termTasks(): Promise<{ id: number; state: string }[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id, string->'dd1608'->0->>'value' AS state FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604'
		    AND string->'dd1607'->0->>'value' = $1
		    AND string->'dd1609'->0->>'value' = $2
		  ORDER BY section_id`,
		[OBSERVER_OBLIGATION_KIND, TERM],
	)) as { section_id: number | string; state: string }[];
	return rows.map((row) => ({ id: Number(row.section_id), state: row.state }));
}

/** The TERM ids holding a history row of `observer`. */
async function termsWithHistory(observer: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM matrix_time_machine
		  WHERE section_tipo = $1 AND tipo = $2 ORDER BY section_id, id`,
		[TERM, observer],
	)) as { section_id: number | string }[];
	return rows.map((row) => Number(row.section_id));
}

/** Waits for the deferred jobs, then prints what the deferral did. */
const REPORT_JOBS = `const jobs = submit.mock.results.map((r) => r.value).filter((job) => job.kind === 'observer_deferred_recompute');
const until = Date.now() + 60_000;
const over = (job) => ['done', 'error', 'interrupted', 'stopped'].includes(job.status);
while (jobs.some((job) => !over(job)) && Date.now() < until) await Bun.sleep(50);
console.log('RESULT ' + JSON.stringify({ deferred: count('observers_recompute_deferred') - deferredBefore, jobs: jobs.map((job) => job.status) }));
process.exit(0);`;
const SPY_SUBMIT = `const submit = spyOn(mediaJobs, 'submit');`;

/** Run a child under `bound`: `work` between the counters' first reading and the report. */
async function deferredBy(name: string, bound: number, work: string) {
	const child = await driver.run(
		name,
		`${CHILD_HEAD}
${SPY_SUBMIT}
const deferredBefore = count('observers_recompute_deferred');
${work}
${REPORT_JOBS}`,
		{ OBSERVER_INLINE_TARGETS_MAX: String(bound) },
	);
	return driverResult(child.stdout, child.stderr);
}

/** Driver source: one component save (throws when refused). */
function saveSource(tipo: string, section: string, id: number, terms: readonly number[]): string {
	const items = terms.map((term) => ({ ...indexerLocator(term), from_component_tipo: tipo }));
	return `await (async () => {
	const saved = await saveComponentData({
		componentTipo: ${JSON.stringify(tipo)}, sectionTipo: ${JSON.stringify(section)}, sectionId: ${id},
		lang: 'lg-nolan', userId: ${USER_ID},
		changedData: [{ action: 'set_data', id: null, value: ${JSON.stringify(items)} }],
	});
	if (!saved.ok) throw new Error('save refused: ' + saved.message);
})();`;
}

/** The child's save of REF `ref` → every term, then `after` (driver source). */
function childSave(ref: number, before: string, after: string): string {
	return `${CHILD_HEAD}
${before}
const deferredBefore = count('observers_recompute_deferred');
const inlineBefore = count('observers_recompute_deferred_inline');
const result = await saveComponentData({
	componentTipo: ${JSON.stringify(INDEXER)},
	sectionTipo: ${JSON.stringify(REF)},
	sectionId: ${ref},
	lang: 'lg-nolan',
	userId: ${USER_ID},
	changedData: [{ action: 'set_data', id: null, value: ${JSON.stringify(TERMS.map(indexerLocator))} }],
});
if (!result.ok) throw new Error('save refused: ' + result.message);
const deferred = count('observers_recompute_deferred') - deferredBefore;
const drainedInline = count('observers_recompute_deferred_inline') - inlineBefore;
${after}
`;
}

beforeAll(async () => {
	await assertTestDatabase('observer_inline_bound_native');
	await ensureSituation(SITUATION);
}, 60_000);

afterAll(async () => {
	driver.dispose();
	for (const task of await termTasks()) await store.deletePendingTask(task.id);
	expect(await dropSituation(SITUATION), 'zzxrb residue').toBe(0);
}, 60_000);

describe('one save recomputes at most OBSERVER_INLINE_TARGETS_MAX mirrors inline (RCZ-012)', () => {
	test('B1 within the bound: every recompute inline, nothing deferred', async () => {
		const before = getCounters().observers_recompute_deferred ?? 0;
		const result = await saveComponentData({
			componentTipo: INDEXER,
			sectionTipo: REF,
			sectionId: 1,
			lang: 'lg-nolan',
			userId: USER_ID,
			changedData: [{ action: 'set_data', id: null, value: TERMS.map(indexerLocator) }] as never,
		});
		expect(result.ok, result.message).toBe(true);
		expect((getCounters().observers_recompute_deferred ?? 0) - before).toBe(0);
		expect(await termsListing(1), 'inline: converged when the save answered').toEqual(TERMS);
	}, 120_000);

	test('B2 past the bound: deferred to one background job, which converges every mirror and settles every row', async () => {
		expect(await termsListing(2)).toEqual([]); // FLOOR
		const child = await driver.run(
			'past_bound.ts',
			childSave(
				2,
				`const submit = spyOn(mediaJobs, 'submit');`,
				`const jobs = submit.mock.results.map((r) => r.value).filter((job) => job.kind === 'observer_deferred_recompute');
const job = jobs[0];
const until = Date.now() + 60_000;
while (job && !['done', 'error', 'interrupted', 'stopped'].includes(job.status) && Date.now() < until) {
	await Bun.sleep(50);
}
console.log('RESULT ' + JSON.stringify({ deferred, jobs: jobs.length, status: job?.status ?? null }));
process.exit(0);`,
			),
			{ OBSERVER_INLINE_TARGETS_MAX: CHILD_BOUND },
		);
		expect(driverResult(child.stdout, child.stderr), child.stderr).toEqual({
			deferred: TERMS.length,
			jobs: 1,
			status: 'done',
		});
		expect(await termsListing(2), 'the background job did not converge the mirrors').toEqual(TERMS);
		expect(await termTasks(), 'the drained rows were not settled').toEqual([]);
	}, 180_000);

	test('B3 the process dies before its job ran: the rows survive, and the next boot replays them', async () => {
		const child = await driver.run(
			'dies_before_job.ts',
			childSave(
				3,
				// the job is accepted but never runs: the process "dies" first
				`spyOn(mediaJobs, 'submit').mockImplementation((kind) => ({ id: 'never-run', kind, status: 'queued' }));`,
				`console.log('RESULT ' + JSON.stringify({ deferred }));
process.exit(0);`,
			),
			{ OBSERVER_INLINE_TARGETS_MAX: CHILD_BOUND },
		);
		expect(driverResult(child.stdout, child.stderr), child.stderr).toEqual({
			deferred: TERMS.length,
		});
		expect(await termsListing(3), 'nothing should have recomputed the mirrors yet').toEqual([]);
		const left = await termTasks();
		expect(
			left.map((task) => task.state),
			'the deferral left no durable row: a death before the job loses the recomputes',
		).toEqual(TERMS.map(() => 'pending'));
		const outcome = await replayPendingObligations(await pendingTaskHighWater());
		expect(outcome.replayed).toBeGreaterThanOrEqual(TERMS.length);
		expect(await termsListing(3), 'the replay did not converge the mirrors').toEqual(TERMS);
		expect(await termTasks()).toEqual([]);
	}, 180_000);

	test('B4 a refused job submit drains the group in the request: never left behind', async () => {
		const child = await driver.run(
			'submit_refused.ts',
			childSave(
				4,
				`spyOn(mediaJobs, 'submit').mockImplementation(() => { throw new Error('observer_inline_bound_native: injected submit refusal'); });`,
				`console.log('RESULT ' + JSON.stringify({ deferred, drainedInline }));
process.exit(0);`,
			),
			{ OBSERVER_INLINE_TARGETS_MAX: CHILD_BOUND },
		);
		expect(driverResult(child.stdout, child.stderr), child.stderr).toEqual({
			deferred: TERMS.length,
			drainedInline: 1,
		});
		expect(await termsListing(4), 'the refused hand-off lost the recomputes').toEqual(TERMS);
		expect(await termTasks()).toEqual([]);
	}, 180_000);

	test('B5 the deferral writes one multi-row INSERT per page, never a row at a time', async () => {
		const count = 2 * REPLAY_PAGE + 1;
		// addresses only: the job is accepted but never runs, the rows are removed after
		const terms = Array.from({ length: count }, (_, i) => 900_000 + i);
		const submit = spyOn(mediaJobs, 'submit').mockImplementation(
			(kind: string) => ({ id: 'never-run', kind, status: 'queued' }) as never,
		);
		const many = spyOn(store, 'insertPendingTasks');
		const one = spyOn(store, 'insertPendingTask');
		try {
			await settleDeferredSteps(guardOwing(terms), USER_ID, new Date());
			expect(one, 'a deferred target was inserted on its own').not.toHaveBeenCalled();
			expect(many.mock.calls.map(([tasks]) => tasks.length)).toEqual([REPLAY_PAGE, REPLAY_PAGE, 1]);
			expect(submit).toHaveBeenCalledTimes(1);
		} finally {
			submit.mockRestore();
			many.mockRestore();
			one.mockRestore();
		}
		const rows = (await sql.unsafe(
			`SELECT section_id, string->'dd1608'->0->>'value' AS state,
			        misc->'dd1611'->0->'value'->>'group' AS "group",
			        misc->'dd1611'->0->'value'->>'tmSince' AS "tmSince"
			   FROM "${PENDING_TASK_TABLE}"
			  WHERE section_tipo = 'dd1604'
			    AND string->'dd1609'->0->>'value' = $1
			    AND (number->'dd1610'->0->>'value')::int >= 900000
			  ORDER BY section_id`,
			[TERM],
		)) as { section_id: number | string; state: string; group: string; tmSince: string }[];
		try {
			expect(rows).toHaveLength(count);
			expect(new Set(rows.map((row) => row.state))).toEqual(new Set(['pending']));
			expect(new Set(rows.map((row) => row.group)).size).toBe(1);
			expect(new Set(rows.map((row) => row.tmSince)).size).toBe(1);
		} finally {
			for (const row of rows) await store.deletePendingTask(Number(row.section_id));
		}
	}, 120_000);

	test('B6 a STOPPED job settles nothing: every deferred row stays pending', async () => {
		let drained: Promise<unknown> | undefined;
		const submit = spyOn(mediaJobs, 'submit').mockImplementation(((
			kind: string,
			worker: (context: { signal: AbortSignal }) => Promise<unknown>,
		) => {
			const stop = new AbortController();
			stop.abort(new Error('observer_inline_bound_native: stopped before the first row'));
			drained = worker({ signal: stop.signal });
			return { id: 'stopped', kind, status: 'stopped' };
		}) as never);
		try {
			await settleDeferredSteps(guardOwing([1, 2, 3]), USER_ID, new Date());
			await drained;
		} finally {
			submit.mockRestore();
		}
		const rows = await termTasks();
		expect(rows.map((row) => row.state)).toEqual(['pending', 'pending', 'pending']);
		// … and the SAME live process converges them at its next sweep (RDA-629)
		expect((await adoptOrphanedObligations()).replayed).toBe(3);
		expect(await termTasks(), 'a cancelled recompute waited for a restart').toEqual([]);
	}, 120_000);

	test('B6b a job cancelled while still QUEUED is swept too; a job in progress is not (RDA-629)', async () => {
		let end: (() => void) | undefined;
		const submit = spyOn(mediaJobs, 'submit').mockImplementation(((
			kind: string,
			_worker: unknown,
			meta: { onTerminal?: (record: unknown) => void },
		) => {
			end = () => meta.onTerminal?.({ status: 'stopped' });
			return { id: 'queued', kind, status: 'queued' };
		}) as never);
		try {
			await settleDeferredSteps(guardOwing([1, 2]), USER_ID, new Date());
			await adoptOrphanedObligations();
			expect(await termTasks(), 'a waiting job was drained under it').toHaveLength(2);
			end?.();
			await adoptOrphanedObligations();
			expect(await termTasks()).toEqual([]);
		} finally {
			submit.mockRestore();
			for (const row of await termTasks()) await store.deletePendingTask(row.id);
		}
	}, 120_000);

	test('B6c a swept group whose row CLAIM fails stays listed: the next sweep converges it (RDA-1633)', async () => {
		let left: (() => void) | undefined;
		const submit = spyOn(mediaJobs, 'submit').mockImplementation(((
			kind: string,
			_worker: unknown,
			meta: { onTerminal?: (record: unknown) => void },
		) => {
			left = () => meta.onTerminal?.({ status: 'stopped' });
			return { id: 'queued', kind, status: 'queued' };
		}) as never);
		try {
			await settleDeferredSteps(guardOwing([1, 2, 3]), USER_ID, new Date());
			left?.();
			const claim = spyOn(store, 'claimPendingTask').mockImplementationOnce(async () => {
				throw new Error('observer_inline_bound_native: injected claim failure');
			});
			let first: Awaited<ReturnType<typeof adoptOrphanedObligations>>;
			try {
				first = await adoptOrphanedObligations();
			} finally {
				claim.mockRestore();
			}
			expect([first.unsettled, first.replayed], 'FLOOR: one claim failed').toEqual([1, 2]);
			expect(await termTasks()).toHaveLength(1);
			expect((await adoptOrphanedObligations()).replayed).toBe(1);
			expect(await termTasks(), 'the row waits for a restart').toEqual([]);
			// settled whole: the group is no longer listed, nothing is swept again
			expect((await adoptOrphanedObligations()).replayed).toBe(0);
		} finally {
			submit.mockRestore();
			for (const row of await termTasks()) await store.deletePendingTask(row.id);
		}
	}, 120_000);

	/** The deferred rows' payload fields, and the rows removed. */
	async function takeDeferredPayloads(): Promise<Record<string, unknown>[]> {
		const ids = (await termTasks()).map((task) => task.id);
		const rows = await store.loadPendingTasks(ids);
		for (const id of ids) await store.deletePendingTask(id);
		return rows.map((row) => row.payload as Record<string, unknown>);
	}

	/** `submit` accepts and never runs; `work`; restored. */
	async function withIdleJobs(work: () => Promise<void>): Promise<void> {
		const submit = spyOn(mediaJobs, 'submit').mockImplementation(
			(kind: string) => ({ id: 'never-run', kind, status: 'queued' }) as never,
		);
		try {
			await work();
		} finally {
			submit.mockRestore();
		}
	}

	test('B13 a replay defers under the ORIGINAL high water, never a fresh one (RDA-651)', async () => {
		await withIdleJobs(async () => {
			const guard = { ...guardOwing([1, 2]), replay: { sinceTmId: 7 } };
			await settleDeferredSteps(guard, USER_ID, new Date());
		});
		expect((await takeDeferredPayloads()).map((payload) => payload.tmSince)).toEqual([7, 7]);
	}, 120_000);

	test('B14 a deferral never walks the slots the operation wrote (RDA-630)', async () => {
		let visited = 0;
		class CountedSlots extends Set<string> {
			override *[Symbol.iterator]() {
				for (const slot of super.values()) {
					visited += 1;
					yield slot;
				}
				return undefined;
			}
		}
		const written = new CountedSlots();
		for (let id = 1; id <= 500; id++) written.add(`${INDEXER}|${REF}|${id}`);
		await withIdleJobs(async () => {
			for (const term of [1, 2, 3, 4]) {
				const guard = { ...guardOwing([term]), written };
				await settleDeferredSteps(guard, USER_ID, new Date());
			}
		});
		await takeDeferredPayloads();
		expect(visited).toBeLessThan(500);
	}, 120_000);

	test('B15 a replayed group hands its deferred steps over after its LAST page (RDA-641)', async () => {
		const table = (await getMatrixTableFromTipo(REF)) as string;
		const child = await driver.run(
			'two_pages.ts',
			`${CHILD_HEAD}
const store = await import(${repoModule('src/core/section_record/pending_task_store.ts')});
const { replayPendingObligations } = await import(${repoModule('src/core/section_record/obligation_ledger.ts')});
const now = new Date();
const saved = ${JSON.stringify([1, 2].map(indexerLocator))};
// one REF record's link change, reaching two mirrors: past the bound of 1
const row = () => ({
	kind: ${JSON.stringify(OBSERVER_OBLIGATION_KIND)},
	target: { sectionTipo: ${JSON.stringify(REF)}, sectionId: 12 },
	payload: {
		v: 2, group: 'gate:two-pages', target: { table: ${JSON.stringify(table)}, sectionTipo: ${JSON.stringify(REF)}, sectionId: 12 },
		changes: [{ tipo: ${JSON.stringify(INDEXER)}, saved, removed: [], unchanged: false }],
		selfRecompute: [], verbatim: false, origin: 'keys', written: [],
		actor: ${USER_ID}, now: now.toISOString(), tmSince: 0, langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
	},
	actor: ${USER_ID}, now,
});
const ids = await store.insertPendingTasks(Array.from({ length: ${REPLAY_PAGE + 1} }, row));
const steps = [];
const realLoad = store.loadPendingTasks;
spyOn(store, 'loadPendingTasks').mockImplementation(async (page) => { steps.push('page'); return realLoad(page); });
spyOn(mediaJobs, 'submit').mockImplementation((kind) => { steps.push('job'); return { id: 'never-run', kind, status: 'queued' }; });
await replayPendingObligations(ids.at(-1));
for (const id of ids) await store.deletePendingTask(id);
console.log('RESULT ' + JSON.stringify({ steps }));
process.exit(0);`,
			{ OBSERVER_INLINE_TARGETS_MAX: '1' },
		);
		expect(await termTasks(), 'FLOOR: two mirrors deferred once').toHaveLength(2);
		for (const task of await termTasks()) await store.deletePendingTask(task.id);
		expect(driverResult(child.stdout, child.stderr), child.stderr).toEqual({
			steps: ['page', 'page', 'job'],
		});
	}, 180_000);

	test('B7 the writes of one transaction defer a shared term once, into one job (RDA-129)', async () => {
		const saves = [5, 6, 7].map((ref) => saveSource(INDEXER, REF, ref, TERMS)).join('\n');
		const result = await deferredBy(
			'one_transaction.ts',
			3,
			`await withTransaction(async () => {\n${saves}\n});`,
		);
		expect(result).toEqual({ deferred: TERMS.length, jobs: ['done'] });
		for (const ref of [5, 6, 7]) expect(await termsListing(ref)).toEqual(TERMS);
		expect(await termTasks()).toEqual([]);
	}, 180_000);

	test('B8 a relay hop shares the allowance of the save it belongs to (RDA-130)', async () => {
		// two relays inline (2 of 3); term 1's hop owes three more: deferred. Term 2's
		// owes one that is not deferred yet (6): the third inline step.
		const result = await deferredBy(
			'relay_cascade.ts',
			3,
			saveSource(RELAY_INDEXER, REF, 8, [1, 2]),
		);
		expect(result).toEqual({ deferred: 3, jobs: ['done'] });
		expect(await termsWithHistory(RELAY_INFO)).toEqual([3, 4, 5, 6]);
	}, 180_000);

	test('B9 past the bound an information field is computed in the background (RDA-184)', async () => {
		const result = await deferredBy('info_edge.ts', 3, saveSource(INFO_INDEXER, REF, 9, TERMS));
		expect(result).toEqual({ deferred: TERMS.length, jobs: ['done'] });
		expect(await termsWithHistory(INFO)).toEqual(TERMS);
	}, 180_000);

	test('B10 a deferred mirror that did not change tells nobody (RDA-207)', async () => {
		const save = (terms: readonly number[]) =>
			deferredBy('unchanged_mirror.ts', 3, saveSource(INDEXER, REF, 10, terms));
		await save([1, 2, 3, 4, 5]);
		const before = await termsWithHistory(MIRROR_INFO);
		expect(await save(TERMS)).toEqual({ deferred: TERMS.length, jobs: ['done'] });
		expect(await termsListing(10)).toEqual(TERMS);
		const after = await termsWithHistory(MIRROR_INFO);
		expect(after.filter((term) => term !== 6)).toEqual(before.filter((term) => term !== 6));
		expect(after.length - before.length, 'only term 6 changed').toBe(1);
	}, 180_000);

	test('B11 a cyclic graph ends: the background drain defers nothing again (RDA-208)', async () => {
		const result = await deferredBy('ring.ts', 1, saveSource(RING_A, TERM, 1, [1, 2]));
		expect(result).toEqual({ deferred: 2, jobs: ['done'] });
		expect(await termTasks()).toEqual([]);
	}, 180_000);

	test('B12 a running server adopts what a dead process left, a failed row stays (RDA-165)', async () => {
		const child = await driver.run(
			'peer_dies.ts',
			childSave(
				11,
				`spyOn(mediaJobs, 'submit').mockImplementation((kind) => ({ id: 'never-run', kind, status: 'queued' }));`,
				`console.log('RESULT ' + JSON.stringify({ deferred }));
process.exit(0);`,
			),
			{ OBSERVER_INLINE_TARGETS_MAX: CHILD_BOUND },
		);
		expect(driverResult(child.stdout, child.stderr)).toEqual({ deferred: TERMS.length });
		const failed = (await termTasks())[0] as { id: number };
		await store.recordPendingTaskFailure(failed.id, 1, 'planted', new Date());
		const outcome = await adoptOrphanedObligations();
		expect(outcome.replayed).toBeGreaterThanOrEqual(TERMS.length - 1);
		expect(await termsListing(11)).toEqual(TERMS.slice(1));
		expect((await termTasks()).map((task) => task.id)).toEqual([failed.id]);
		await store.deletePendingTask(failed.id);
	}, 180_000);
});
