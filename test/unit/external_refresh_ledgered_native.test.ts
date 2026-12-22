/**
 * THE REFRESH DOOR's WRITE IS LEDGERED (RCZ-087 / RCY-140 / RCX-258).
 *
 * The read-level "update external data" refresh (observers.ts
 * refreshExternalMirror ← external_refresh.ts) recomputes one mirror. When it
 * WRITES, the mirror's OWN observers owe a recompute. That used to be an inline
 * cascade hop with no record: a crash between the refresh's COMMIT and the hop,
 * or a failed second-order recompute (swallowed, only counted), lost the
 * derived write — and a repeat refresh found no drift to redo it. Now the write
 * goes through record_write.ts persistRefreshedMirrorKeys (ledger: true): the
 * obligation is a dd1604 row INSIDE the refresh's own transaction, drained
 * after COMMIT, settled on success and REPLAYED when the process died first.
 *
 * SITUATION (`zzxrh`, built through the engine's node write, dropped after):
 *   zzxrh1 TERM section  — zzxrh2: the MIRROR (external, set_dato_external on
 *                          the indexer): which REF records point at this term;
 *   zzxrh3 REF section   — zzxrh4: the INDEXER (autocomplete_hi → TERM);
 *                          zzxrh5: the SECOND-ORDER mirror (external, observes
 *                          zzxrh2): which TERM mirrors list this REF record.
 * Records are planted RAW (no propagation), so the TERM mirror is stale and
 * only the refresh can write it.
 *
 *   L1  the refresh's write records its obligation in its transaction (one
 *       dd1604 insert naming the mirror's change), the second-order mirror
 *       converges in the same call, and nothing is left behind (settled);
 *   L2  a process that dies before the settle: the row survives the refresh,
 *       and the next boot's replay re-derives the second-order mirror from it;
 *   L3  the other side of the hatch: a SAVE whose cascade recomputes the same
 *       mirror records only its own root obligation — no ledger row for the
 *       cascade's mirror write (mutant: the ledgered entry taken unconditionally
 *       → red).
 * Mutant (refreshExternalMirror back to recomputeMirrorAndHop + the
 * cascade-owned write) → L1 and L2 red: no row is ever written.
 *
 *   M1  MARK ON SUCCESS (P2-12): a mirror recompute that THROWS (fault: the
 *       TERM row held FOR UPDATE by another transaction, the bounded lock wait
 *       runs out — 55P03) is released on the operation's guard and rethrown to
 *       the caller's containment; the next reach of the same slot under the SAME guard
 *       recomputes and the mirror converges. Red before: the key was marked
 *       before the recompute, so the second reach was deduped (`undefined`) and
 *       the mirror stayed stale with the drain none the wiser.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { MAX_CASCADE_DEPTH } from '../../src/core/section/record/observer_limits.ts';
import {
	type CascadeGuard,
	recomputeMirrorAndHop,
	refreshExternalMirror,
} from '../../src/core/section/record/observers.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	OBSERVER_OBLIGATION_KIND,
	replayPendingObligations,
} from '../../src/core/section_record/obligation_ledger.ts';
import * as store from '../../src/core/section_record/pending_task_store.ts';
import { PENDING_TASK_TABLE } from '../../src/core/section_record/pending_task_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TERM = 'zzxrh1';
const MIRROR = 'zzxrh2';
const REF = 'zzxrh3';
const INDEXER = 'zzxrh4';
const SECOND = 'zzxrh5';
const TERM_ID = 1;
const REF_ID = 1;
const ACTOR = -1;
const LOCK_TIMEOUT = '5s';

const SITUATION = situation({
	tld: 'zzxrh',
	name: 'external refresh ledgered (RCZ-087)',
	nodes: [
		{ tipo: TERM, model: 'section', parent: 'dd14' },
		{
			tipo: MIRROR,
			model: 'component_autocomplete',
			parent: TERM,
			properties: {
				source: {
					mode: 'external',
					section_to_search: [REF],
					component_to_search: [INDEXER],
				},
				observe: [
					{
						component_tipo: INDEXER,
						server: {
							config: { use_self_section: false, use_observable_dato: true },
							perform: { function: 'set_dato_external', params: { references_limit: 0 } },
						},
					},
				],
				observers: [{ section_tipo: REF, component_tipo: SECOND }],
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
		{
			tipo: SECOND,
			model: 'component_autocomplete',
			parent: REF,
			properties: {
				source: {
					mode: 'external',
					section_to_search: [TERM],
					component_to_search: [MIRROR],
				},
				observe: [
					{
						component_tipo: MIRROR,
						server: {
							config: { use_self_section: false, use_observable_dato: true },
							perform: { function: 'set_dato_external', params: { references_limit: 0 } },
						},
					},
				],
			},
		},
	],
	records: [
		{ section_tipo: TERM, section_id: TERM_ID, columns: { relation: { [MIRROR]: [] } } },
		{
			section_tipo: REF,
			section_id: REF_ID,
			columns: {
				relation: {
					[INDEXER]: [
						{
							id: 1,
							type: 'dd96',
							section_id: TERM_ID,
							section_tipo: TERM,
							from_component_tipo: INDEXER,
						},
					],
					[SECOND]: [],
				},
			},
		},
	],
});

/** The record addresses a relation key holds. */
async function addresses(sectionTipo: string, sectionId: number, key: string): Promise<string[]> {
	const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS items FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, key],
	)) as { items: { section_tipo: string; section_id: number | string }[] | null }[];
	return (rows[0]?.items ?? []).map((item) => `${item.section_tipo}/${String(item.section_id)}`);
}

/** Write a relation key RAW (no propagation): the stale state only a refresh can fix. */
async function plantRaw(sectionTipo: string, sectionId: number, key: string, value: unknown[]) {
	await assertTestDatabase('external_refresh_ledgered_native plant');
	const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
	await sql.unsafe(
		`UPDATE "${table}" SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), ARRAY[$3], $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, key, encodeForJsonb(value)],
	);
}

/** The observer-obligation rows naming the TERM record (dd1609 / dd1610). */
async function termTasks(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604'
		    AND string->'dd1607'->0->>'value' = $3
		    AND string->'dd1609'->0->>'value' = $1
		    AND (number->'dd1610'->0->>'value')::int = $2
		  ORDER BY section_id`,
		[TERM, TERM_ID, OBSERVER_OBLIGATION_KIND],
	)) as { section_id: number | string }[];
	return rows.map((row) => Number(row.section_id));
}

const refresh = () =>
	refreshExternalMirror(MIRROR, TERM, TERM_ID, ACTOR, new Date(), { lockTimeout: LOCK_TIMEOUT });

beforeAll(async () => {
	await assertTestDatabase('external_refresh_ledgered_native');
	await ensureSituation(SITUATION);
}, 60_000);

afterAll(async () => {
	for (const id of await termTasks()) await store.deletePendingTask(id);
	expect(await dropSituation(SITUATION), 'zzxrh residue').toBe(0);
}, 60_000);

describe('the refresh door owes its observers through the ledger (RCZ-087)', () => {
	test('L1 one dd1604 obligation in the refresh transaction; the second-order mirror converges; settled', async () => {
		await plantRaw(TERM, TERM_ID, MIRROR, []);
		await plantRaw(REF, REF_ID, SECOND, []);
		// FLOOR: both mirrors stale, nothing pending
		expect(await addresses(TERM, TERM_ID, MIRROR)).toEqual([]);
		expect(await addresses(REF, REF_ID, SECOND)).toEqual([]);
		expect(await termTasks()).toEqual([]);
		const inserts = spyOn(store, 'insertPendingTask');
		try {
			const outcome = await refresh();
			expect((outcome as { wrote?: boolean }).wrote).toBe(true);
			const mine = inserts.mock.calls
				.map((call) => call[0])
				.filter((task) => task.target.sectionTipo === TERM && task.target.sectionId === TERM_ID);
			// FLOOR: the spy saw the refresh's own obligation insert
			expect(mine, 'the refresh wrote its obligation row').toHaveLength(1);
			const payload = mine[0]?.payload as {
				changes: { tipo: string; saved: { section_tipo: string; section_id: unknown }[] }[];
			};
			expect(
				payload.changes.map((change) => [
					change.tipo,
					change.saved.map((item) => `${item.section_tipo}/${String(item.section_id)}`),
				]),
			).toEqual([[MIRROR, [`${REF}/${REF_ID}`]]]);
		} finally {
			inserts.mockRestore();
		}
		expect(await addresses(TERM, TERM_ID, MIRROR)).toEqual([`${REF}/${REF_ID}`]);
		// the obligation drained before the refresh returned: second order converged …
		expect(await addresses(REF, REF_ID, SECOND)).toEqual([`${TERM}/${TERM_ID}`]);
		// … and settled (no row left)
		expect(await termTasks()).toEqual([]);
	}, 60_000);

	test('L2 a process dying before the settle: the row survives, and the replay re-derives the second order', async () => {
		await plantRaw(TERM, TERM_ID, MIRROR, []);
		await plantRaw(REF, REF_ID, SECOND, []);
		// the drain runs, but its settle never lands (the process "dies" there)
		const settle = spyOn(store, 'settlePendingTask').mockImplementation(async () => {
			throw new Error('external_refresh_ledgered_native: the process died before the settle');
		});
		let rows: number[];
		try {
			await refresh();
			rows = await termTasks();
		} finally {
			settle.mockRestore();
		}
		expect(await addresses(TERM, TERM_ID, MIRROR)).toEqual([`${REF}/${REF_ID}`]);
		// FLOOR: termTasks() — the census every `toEqual([])` on the pending rows in this file
		// reads — sees a live obligation row (a query that matched nothing would leave them vacuous)
		expect(rows, 'the obligation survived the refresh').toHaveLength(1);
		// the derived state is lost meanwhile (what the crash took) …
		await plantRaw(REF, REF_ID, SECOND, []);
		// … and the next boot's replay re-derives it from the row, then settles it
		await replayPendingObligations(rows[0] as number);
		expect(await addresses(REF, REF_ID, SECOND)).toEqual([`${TERM}/${TERM_ID}`]);
		expect(await termTasks()).toEqual([]);
	}, 60_000);

	test('L3 the SAVE path stays cascade-owned: a save that recomputes the mirror writes only its own root obligation', async () => {
		await plantRaw(REF, REF_ID, INDEXER, []);
		await plantRaw(TERM, TERM_ID, MIRROR, []);
		await plantRaw(REF, REF_ID, SECOND, []);
		const inserts = spyOn(store, 'insertPendingTask');
		let targets: string[];
		try {
			const result = await saveComponentData({
				componentTipo: INDEXER,
				sectionTipo: REF,
				sectionId: REF_ID,
				lang: 'lg-nolan',
				userId: ACTOR,
				changedData: [
					{
						action: 'set_data',
						id: null,
						value: [
							{
								type: 'dd96',
								section_id: TERM_ID,
								section_tipo: TERM,
								from_component_tipo: INDEXER,
							},
						],
					},
				] as never,
			});
			expect(result.ok, result.message).toBe(true);
			targets = inserts.mock.calls.map(
				(call) => `${call[0].target.sectionTipo}/${call[0].target.sectionId}`,
			);
		} finally {
			inserts.mockRestore();
		}
		// FLOOR: the save itself recorded its own obligation …
		expect(targets, 'the save recorded no root obligation').toContain(`${REF}/${REF_ID}`);
		// … and the cascade's mirror write recorded NONE (the root obligation covers the chain)
		expect(
			targets.filter((target) => target === `${TERM}/${TERM_ID}`),
			'a cascade mirror write took the LEDGERED entry: the save path re-enters its own obligation',
		).toEqual([]);
		expect(await addresses(TERM, TERM_ID, MIRROR)).toEqual([`${REF}/${REF_ID}`]);
		expect(await addresses(REF, REF_ID, SECOND)).toEqual([`${TERM}/${TERM_ID}`]);
		expect(await termTasks()).toEqual([]);
	}, 60_000);
});

/** Hold the TERM row FOR UPDATE in another transaction while `during` runs. */
async function whileTermRowHeld<T>(during: () => Promise<T>): Promise<T> {
	const table = (await getMatrixTableFromTipo(TERM)) ?? 'matrix';
	let release = (): void => undefined;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let markHeld = (): void => undefined;
	const held = new Promise<void>((resolve) => {
		markHeld = resolve;
	});
	const holder = withTransaction(async () => {
		await sql.unsafe(
			`SELECT 1 FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 FOR UPDATE`,
			[TERM, TERM_ID],
		);
		markHeld();
		await released;
	});
	await held;
	try {
		return await during();
	} finally {
		release();
		await holder;
	}
}

describe('mark on success: a failed recompute is not "done" (P2-12)', () => {
	test('M1 a recompute that throws is released; the next reach on the same guard recomputes', async () => {
		await plantRaw(TERM, TERM_ID, MIRROR, []);
		await plantRaw(REF, REF_ID, SECOND, []);
		const guard: CascadeGuard = {
			depth: 0,
			maxDepth: MAX_CASCADE_DEPTH,
			visited: new Set(),
			recomputed: new Set(),
			verbatim: new Set(),
			written: new Set(),
			chain: ['p2_12:m1'],
		};
		const reach = () =>
			recomputeMirrorAndHop(MIRROR, TERM, TERM_ID, ACTOR, new Date(), guard, 'on-write', {
				lockTimeout: '200ms',
			});
		// FAULT: the row is locked elsewhere — the bounded wait runs out (55P03)
		const first = await whileTermRowHeld(() =>
			reach().then(
				() => 'resolved',
				(error: unknown) => (error as { code?: string }).code ?? String(error),
			),
		);
		expect(first, 'the fault did not fire: the recompute was not refused').not.toBe('resolved');
		expect(await addresses(TERM, TERM_ID, MIRROR)).toEqual([]);
		// released — the guard does not claim a recompute that never ran
		expect(guard.recomputed.has(`${MIRROR}|${TERM}|${TERM_ID}`)).toBe(false);
		// the second reach under the SAME guard recomputes (never deduped to undefined)
		const second = await reach();
		expect(second, 'deduped as though the failed attempt had run').toBeDefined();
		expect((second as { wrote?: boolean }).wrote).toBe(true);
		expect(await addresses(TERM, TERM_ID, MIRROR)).toEqual([`${REF}/${REF_ID}`]);
		expect(guard.recomputed.has(`${MIRROR}|${TERM}|${TERM_ID}`)).toBe(true);
	}, 60_000);
});
