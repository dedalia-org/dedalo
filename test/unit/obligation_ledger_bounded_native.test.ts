/**
 * RCY-236 — ONE TRANSACTION, MANY WRITES: what the transaction keeps IN MEMORY
 * until COMMIT is bounded, not linear in its writes
 * (WC-2026-12-13-obligation-ledger-spill).
 *
 * THE FINDING. Every record write queued, in the writing transaction, one
 * obligation-ledger entry (its item arrays and before-image, a closure and its
 * guard marks — obligation_ledger.ts) on the commit lane AND one section-data
 * notification closure (save_event.ts fireSaveEvent) on the deferred lane. One
 * transaction that writes a whole table (an update transform's move_lang /
 * move_locator: paged reads, ONE transaction; a bulk tool's loop under one
 * wrap) held both for every row until COMMIT.
 *
 * WHAT IS ASSERTED — outcomes on the marked suite DB:
 *   A  N vs 4N saves in ONE transaction, the ledger budget lowered for that
 *      transaction (LEDGER_MEMORY_BUDGET_KEY): both post-transaction queues
 *      hold the SAME count at the end of either (pendingTransactionActions) —
 *      while the store holds a row for EVERY write (the durable half is whole);
 *      after COMMIT every write propagated (the term's mirror lists all 4N
 *      referencers) and the group's rows are gone (drained and settled).
 *   B  a SAVEPOINT rollback that discards the transaction's first spill
 *      (its rows, and the group drain it registered) does not lose a LATER
 *      spill: the group drain registers again, the later write propagates,
 *      its row is settled; the rolled-back writes leave nothing.
 *   C  a spill MARKER that fails (LEDGER_SPILL_MARK_FAULT_KEY — a lost
 *      connection's shape) never fails the commit and runs NO drain of the
 *      transaction unshielded — neither the group's nor an in-memory one
 *      (RCZ-107: the in-memory drains ran on a guard missing every spilled
 *      row's written / verbatim marks): nothing propagates, EVERY row stays
 *      pending, `observers_obligation_group_left` counts it once; the replay
 *      then drains the whole group (review fold of b408f1aad3: one error
 *      abandoned the group, and a failed marker let the drain run unmarked).
 *
 * SITUATION: the `zzot` observer term fixture (test/helpers/observer_term_seed.ts)
 * — referencers created at runtime, the fixture dropped whole in afterAll, its
 * residue asserted 0; every pending row naming it swept before and after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import {
	getTransactionMemo,
	pendingTransactionActions,
	sql,
	withSavepoint,
	withTransaction,
} from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	LEDGER_MEMORY_BUDGET_KEY,
	LEDGER_SPILL_MARK_FAULT_KEY,
	OBSERVER_OBLIGATION_KIND,
	replayPendingObligations,
} from '../../src/core/section_record/obligation_ledger.ts';
import {
	deletePendingTask,
	PENDING_TASK_TABLE,
	pendingTaskHighWater,
} from '../../src/core/section_record/pending_task_store.ts';
import {
	dropObserverTerm,
	ensureObserverTerm,
	INDEXER,
	MIRROR,
	REF_SECTION,
	TERM_SECTION,
} from '../helpers/observer_term_seed.ts';

const TABLE = 'matrix_test';
const USER_ID = -1;
/** The in-memory entries each measured transaction may queue before it spills. */
const BUDGET = 3;
const N = 6;

const indexerLocator = (term: number) => ({
	type: 'dd96',
	section_tipo: TERM_SECTION,
	section_id: term,
	from_component_tipo: INDEXER,
});

async function saveIndexer(sectionId: number, terms: number[]): Promise<void> {
	const result = await saveComponentData({
		componentTipo: INDEXER,
		sectionTipo: REF_SECTION,
		sectionId,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [{ action: 'set_data', id: null, value: terms.map(indexerLocator) }] as never,
	});
	expect(result.ok, result.message).toBe(true);
}

/** The referencer ids the term's MIRROR lists. */
async function mirrorOf(term: number): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, term, MIRROR],
	)) as { value: unknown }[];
	const bag = rows[0]?.value;
	return (Array.isArray(bag) ? bag : [])
		.filter((entry) => (entry as { section_tipo?: unknown }).section_tipo === REF_SECTION)
		.map((entry) => Number((entry as { section_id: unknown }).section_id))
		.sort((a, b) => a - b);
}

/** The pending obligation rows naming any of `referencers` (dd1609 / dd1610). */
async function rowsFor(referencers: readonly number[]): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604'
		    AND string->'dd1607'->0->>'value' = $1
		    AND string->'dd1609'->0->>'value' = $2
		    AND (number->'dd1610'->0->>'value')::int = ANY($3::int[])`,
		[OBSERVER_OBLIGATION_KIND, REF_SECTION, `{${referencers.join(',')}}`],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

async function newRefs(count: number): Promise<number[]> {
	const ids: number[] = [];
	for (let index = 0; index < count; index++) {
		ids.push(await createSectionRecord(REF_SECTION, USER_ID));
	}
	return ids;
}

/** A fresh term (record of TERM_SECTION) nothing references yet. */
async function newTerm(): Promise<number> {
	return createSectionRecord(TERM_SECTION, USER_ID);
}

/** What one measured transaction left: both queue lengths and the rows it wrote, before COMMIT. */
interface Measured {
	commit: number;
	deferred: number;
	rowsBeforeCommit: number;
}

/** Save every referencer → `term` in ONE transaction under the lowered budget. */
async function saveAllInOneTransaction(term: number, refs: readonly number[]): Promise<Measured> {
	return withTransaction(async () => {
		getTransactionMemo()?.set(LEDGER_MEMORY_BUDGET_KEY, BUDGET);
		for (const ref of refs) await saveIndexer(ref, [term]);
		const queues = pendingTransactionActions();
		if (queues === undefined) throw new Error('bounded: no ambient transaction');
		return { ...queues, rowsBeforeCommit: await rowsFor(refs) };
	});
}

/**
 * Delete every pending row naming the fixture's sections: the fixture is
 * dropped whole after each run and its ids restart, so a row an earlier
 * (failed) run left would be counted against this run's referencers.
 */
async function sweepFixtureTasks(): Promise<void> {
	for (const row of (await sql.unsafe(
		`SELECT section_id FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604' AND string->'dd1609'->0->>'value' IN ($1, $2)`,
		[REF_SECTION, TERM_SECTION],
	)) as { section_id: number }[]) {
		await deletePendingTask(Number(row.section_id));
	}
}

beforeAll(async () => {
	await sweepFixtureTasks();
	await ensureObserverTerm();
}, 120_000);

afterAll(async () => {
	await sweepFixtureTasks();
	expect(await dropObserverTerm(), 'zzot residue after drop').toBe(0);
}, 120_000);

describe('A. N vs 4N writes in one transaction: the queues stay flat, the store holds every write', () => {
	test('both post-transaction lanes hold the same count; every write propagates and settles', async () => {
		const termN = await newTerm();
		const term4N = await newTerm();
		const refsN = await newRefs(N);
		const refs4N = await newRefs(4 * N);

		const small = await saveAllInOneTransaction(termN, refsN);
		const large = await saveAllInOneTransaction(term4N, refs4N);

		// the durable half is WHOLE: a row per write, written inside the transaction
		expect(small.rowsBeforeCommit).toBe(N);
		expect(large.rowsBeforeCommit).toBe(4 * N);
		// FLOOR: the measured transaction did queue post-commit work
		expect(small.commit).toBeGreaterThan(0);
		// THE BOUND: 4N writes keep what N writes keep
		expect(large.commit, 'commit lane grew with the writes').toBe(small.commit);
		expect(large.deferred, 'deferred lane grew with the writes').toBe(small.deferred);
		// after COMMIT: every write propagated, every row settled
		expect(await mirrorOf(termN)).toEqual([...refsN].sort((a, b) => a - b));
		expect(await mirrorOf(term4N)).toEqual([...refs4N].sort((a, b) => a - b));
		expect(await rowsFor([...refsN, ...refs4N]), 'rows left after the drain').toBe(0);
	}, 120_000);
});

describe('B. a savepoint rollback of the first spill does not lose a later one', () => {
	test('the group drain registers again; the later spilled write propagates and settles', async () => {
		const term = await newTerm();
		const refs = await newRefs(BUDGET + 3);
		const kept = refs.slice(0, BUDGET);
		const rolledBack = refs[BUDGET] as number;
		const later = refs.slice(BUDGET + 1);
		await withTransaction(async () => {
			getTransactionMemo()?.set(LEDGER_MEMORY_BUDGET_KEY, BUDGET);
			for (const ref of kept) await saveIndexer(ref, [term]);
			// the FIRST spill, inside a savepoint that rolls back
			await withSavepoint(async () => {
				await saveIndexer(rolledBack, [term]);
				throw new Error('bounded: roll the savepoint back');
			}).catch((error: Error) => {
				if (error.message !== 'bounded: roll the savepoint back') throw error;
			});
			for (const ref of later) await saveIndexer(ref, [term]);
		});
		expect(await mirrorOf(term)).toEqual([...kept, ...later].sort((a, b) => a - b));
		expect(await rowsFor(refs), 'rows left after the drain').toBe(0);
	}, 120_000);
});

describe('C. a failed spill marker leaves the group pending, never drained unshielded', () => {
	test('no drain runs — in-memory or spilled; every row waits; counted once; the replay drains them', async () => {
		const term = await newTerm();
		const refs = await newRefs(BUDGET + 3);
		const inMemory = refs.slice(0, BUDGET);
		const spilled = refs.slice(BUDGET);
		const counted = () => getCounters().observers_obligation_group_left ?? 0;
		const before = counted();
		await withTransaction(async () => {
			getTransactionMemo()?.set(LEDGER_MEMORY_BUDGET_KEY, BUDGET);
			getTransactionMemo()?.set(LEDGER_SPILL_MARK_FAULT_KEY, true);
			for (const ref of refs) await saveIndexer(ref, [term]);
		});
		expect(counted() - before, 'observers_obligation_group_left').toBe(1);
		// RCZ-107: an in-memory drain on the unmarked guard is the unshielded drain
		// the marker exists to prevent — none ran, so nothing propagated yet
		expect(await mirrorOf(term), 'a drain ran on the unshielded guard').toEqual([]);
		expect(await rowsFor(inMemory), 'in-memory rows left for the boot replay').toBe(
			inMemory.length,
		);
		expect(await rowsFor(spilled), 'spilled rows left for the boot replay').toBe(spilled.length);
		// the replay (the boot's door) marks the group and drains every row
		await replayPendingObligations(await pendingTaskHighWater());
		expect(await rowsFor(refs), 'the replay left rows').toBe(0);
		expect(await mirrorOf(term)).toEqual([...refs].sort((a, b) => a - b));
		await sweepFixtureTasks();
	}, 120_000);
});
