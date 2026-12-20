/**
 * BOUND + DEFER (RC deep audit RCZ-012, owner ruling 2026-12-17).
 *
 * One save may expand to more mirror targets than a request should recompute
 * inline. Up to OBSERVER_INLINE_TARGETS_MAX (counted over the save's whole
 * propagation) the recomputes run inside the save; past it an edge's targets
 * become durable dd1604 `recompute` rows (obligation_ledger.ts
 * deferObserverRecomputes), written before the save answers and drained by a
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
 * Mutant (deferredPastBound never defers) → B2, B3, B4 red; mutant (a per-row
 * insert loop in persistDeferredGroup) → B5 red; mutant (the drain ignores the
 * signal) → B6 red.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	deferObserverRecomputes,
	OBSERVER_OBLIGATION_KIND,
	REPLAY_PAGE,
	replayPendingObligations,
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
const TERMS = [1, 2, 3, 4, 5, 6];
const USER_ID = -1;
const CHILD_BOUND = '3';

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
	],
	records: [
		...TERMS.map((id) => ({
			section_tipo: TERM,
			section_id: id,
			columns: { relation: { [MIRROR]: [] } },
		})),
		...[1, 2, 3, 4].map((id) => ({
			section_tipo: REF,
			section_id: id,
			columns: { relation: { [INDEXER]: [] } },
		})),
	],
});

const driver = childDriver('observer_inline_bound');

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

/** The child's save of REF `ref` → every term, then `after` (driver source). */
function childSave(ref: number, before: string, after: string): string {
	return `
await import(${repoModule('src/core/components/registry.ts')});
const { getCounters } = await import(${repoModule('src/core/api/counter_store.ts')});
const { mediaJobs } = await import(${repoModule('src/core/media/jobs.ts')});
const { saveComponentData } = await import(${repoModule('src/core/section/record/save_component.ts')});
const { spyOn } = await import('bun:test');
const count = (name) => getCounters()[name] ?? 0;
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
		const targets = Array.from({ length: count }, (_, i) => ({
			sectionTipo: TERM,
			sectionId: 900_000 + i,
		}));
		const submit = spyOn(mediaJobs, 'submit').mockImplementation(
			(kind: string) => ({ id: 'never-run', kind, status: 'queued' }) as never,
		);
		const many = spyOn(store, 'insertPendingTasks');
		const one = spyOn(store, 'insertPendingTask');
		let range: { group: string; firstId: number; lastId: number } | null = null;
		try {
			range = await deferObserverRecomputes(MIRROR, targets, USER_ID, new Date());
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
			expect(range).not.toBeNull();
			expect(new Set(rows.map((row) => row.state))).toEqual(new Set(['pending']));
			expect(new Set(rows.map((row) => row.group))).toEqual(new Set([range?.group as string]));
			expect(new Set(rows.map((row) => row.tmSince)).size).toBe(1);
			expect(range?.firstId).toBe(Number(rows[0]?.section_id));
			expect(range?.lastId).toBe(Number(rows.at(-1)?.section_id));
		} finally {
			for (const row of rows) await store.deletePendingTask(Number(row.section_id));
		}
	}, 120_000);

	test('B6 a STOPPED job settles nothing: every deferred row stays pending', async () => {
		const targets = [1, 2, 3].map((term) => ({ sectionTipo: TERM, sectionId: term }));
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
		let range: { group: string; firstId: number; lastId: number } | null = null;
		try {
			range = await deferObserverRecomputes(MIRROR, targets, USER_ID, new Date());
			await drained;
		} finally {
			submit.mockRestore();
		}
		expect(range).not.toBeNull();
		const rows = (await sql.unsafe(
			`SELECT section_id, string->'dd1608'->0->>'value' AS state FROM "${PENDING_TASK_TABLE}"
			  WHERE section_tipo = 'dd1604' AND section_id BETWEEN $1 AND $2
			    AND misc->'dd1611'->0->'value'->>'group' = $3
			  ORDER BY section_id`,
			[range?.firstId, range?.lastId, range?.group],
		)) as { section_id: number | string; state: string }[];
		try {
			expect(rows.map((row) => row.state)).toEqual(targets.map(() => 'pending'));
		} finally {
			for (const row of rows) await store.deletePendingTask(Number(row.section_id));
		}
	}, 120_000);
});
