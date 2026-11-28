/**
 * RCD-46 — ensureHierarchy is SERIALIZED per registry record. TS-NATIVE gate.
 *
 * The root link rule (pickRootRecord) reads "the section is empty" and then
 * mints the root. Unlocked, two concurrent ensures (a double-clicked Generate,
 * the wizard re-run beside the tool) both read "empty" and both mint: two
 * parentless roots, and every later ensure answers "root ambiguous" (OX4-02).
 * Fix: the whole converge runs in ONE transaction that takes the registry row
 * FOR NO KEY UPDATE first (the rebuild's lock order), so the second ensure
 * waits, reads the first one's root locator, and keeps it.
 *
 * Scratch: tld 'zzhrc' (unique to this gate), registry twin hierarchy1/900046,
 * swept before each test and after all.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { runDetachedFromTransaction, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { ensureHierarchy } from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzhrc';
const SECTION = 'hierarchy1';
const TABLE = 'matrix_hierarchy_main';
const SCRATCH_ID = 900046;
const USER_ID = -1;
const RACERS = 4;

async function terms(sectionTipo: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		'SELECT section_id FROM matrix_hierarchy WHERE section_tipo = $1 ORDER BY section_id',
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

async function rootLocators(componentTipo: string): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, SCRATCH_ID, componentTipo],
	)) as { items: Record<string, unknown>[] | null }[];
	return rows[0]?.items ?? [];
}

async function seedRegistry(): Promise<void> {
	await assertTestDatabase('hierarchy_ensure_concurrent_native');
	await sql.unsafe(
		`INSERT INTO "${TABLE}" (section_id, section_tipo, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			SCRATCH_ID,
			SECTION,
			JSON.stringify({
				hierarchy5: [{ id: 1, lang: 'lg-eng', value: 'ZZHRC Scratch' }],
				hierarchy6: [{ id: 1, lang: 'lg-nolan', value: 'ZZHRC' }],
			}),
			JSON.stringify({
				hierarchy9: [
					{
						id: 1,
						type: 'dd151',
						section_id: '2',
						section_tipo: 'hierarchy13',
						from_component_tipo: 'hierarchy9',
					},
				],
			}),
		],
	);
	await clearOntologyDerivedCaches();
}

/** Drop both roots (records + links), keeping the provisioned ontology: empty sections again. */
async function emptyRoots(): Promise<void> {
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
		`${TLD}1`,
		`${TLD}2`,
	]);
	await sql.unsafe(
		`UPDATE "${TABLE}" SET relation = relation - 'hierarchy45' - 'hierarchy59'
		 WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, SCRATCH_ID],
	);
	await clearOntologyDerivedCaches();
}

async function sweep(): Promise<void> {
	await assertTestDatabase('hierarchy_ensure_concurrent_native');
	await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, USER_ID));
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		SECTION,
		SCRATCH_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
		`${TLD}1`,
		`${TLD}2`,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_time_machine WHERE section_tipo IN ($1, $2, $3)
		   OR (section_tipo = $4 AND section_id = $5)`,
		[`${TLD}0`, `${TLD}1`, `${TLD}2`, SECTION, SCRATCH_ID],
	);
	await clearOntologyDerivedCaches();
}

beforeEach(sweep);
afterAll(sweep);

describe('ensureHierarchy under concurrency (RCD-46)', () => {
	test('concurrent ensures over EMPTY root sections mint exactly ONE root each', async () => {
		await seedRegistry();
		const first = await ensureHierarchy(SCRATCH_ID, USER_ID);
		expect(first.ok).toBe(true);
		await emptyRoots();
		expect(await terms(`${TLD}1`)).toEqual([]);
		expect(await terms(`${TLD}2`)).toEqual([]);

		const outcomes = await Promise.all(
			Array.from({ length: RACERS }, () => ensureHierarchy(SCRATCH_ID, USER_ID)),
		);

		// ONE root per section — never a second parentless record.
		const termRoots = await terms(`${TLD}1`);
		const modelRoots = await terms(`${TLD}2`);
		expect(termRoots).toHaveLength(1);
		expect(modelRoots).toHaveLength(1);
		// Every racer ends usable: none sees "root ambiguous".
		for (const outcome of outcomes) {
			expect(outcome.errors).toEqual([]);
			expect(outcome.ok).toBe(true);
		}
		// Exactly one racer created each root; the others found it.
		const created = outcomes.filter((outcome) =>
			outcome.applied.some((line) => line.startsWith('hierarchy45: created the root')),
		);
		expect(created).toHaveLength(1);
		// The link names the one record that exists.
		const links = await rootLocators('hierarchy45');
		expect(links).toHaveLength(1);
		expect(Number(links[0]?.section_id)).toBe(termRoots[0] as number);
		const modelLinks = await rootLocators('hierarchy59');
		expect(modelLinks).toHaveLength(1);
		expect(Number(modelLinks[0]?.section_id)).toBe(modelRoots[0] as number);
	});

	test('an ensure WAITS while another transaction holds the registry row', async () => {
		await seedRegistry();
		const first = await ensureHierarchy(SCRATCH_ID, USER_ID);
		expect(first.ok).toBe(true);
		await emptyRoots();

		let racer: Promise<Awaited<ReturnType<typeof ensureHierarchy>>> | null = null;
		let settledWhileHeld = false;
		await withTransaction(async () => {
			await sql.unsafe(
				`SELECT 1 FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
				[SECTION, SCRATCH_ID],
			);
			// A separate connection (no ambient tx): it must block on the row lock.
			racer = runDetachedFromTransaction(() => ensureHierarchy(SCRATCH_ID, USER_ID));
			racer.then(() => {
				settledWhileHeld = true;
			});
			await Bun.sleep(800);
			// Nothing minted, nothing settled, while the row is held.
			expect(settledWhileHeld).toBe(false);
			expect(await runDetachedFromTransaction(() => terms(`${TLD}1`))).toEqual([]);
			// And it waits on its FIRST statement — the registry row lock — not on a
			// later registry UPDATE after an (uncommitted, invisible) mint.
			// Asked on the HOLDING connection: only backends blocked by THIS transaction.
			const waiting = (await sql.unsafe(
				`SELECT query FROM pg_stat_activity
				 WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
			)) as { query: string }[];
			expect(waiting).toHaveLength(1);
			expect(waiting[0]?.query).toContain('FOR NO KEY UPDATE');
			expect(waiting[0]?.query).toMatch(/^\s*SELECT/);
		});
		const outcome = await (racer as unknown as Promise<
			Awaited<ReturnType<typeof ensureHierarchy>>
		>);
		expect(outcome.ok).toBe(true);
		expect(await terms(`${TLD}1`)).toHaveLength(1);
	});
});
