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
 * REVIEW (per TARGET section): the registry row lock does not order two
 * DIFFERENT registry records declaring the same target section (a doubled
 * registry), nor an ordinary create in flight there — the root link rule now
 * also locks the target (advisory lock + its counter row) before it reads.
 *
 * Scratch: tld 'zzhrc' (unique to this gate), registry twins hierarchy1/900046
 * and /900047 (the doubled declaration), swept before each test and after all —
 * with their trail (TM, activity, counters), asserted residue-free.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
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
/** The second registry record declaring the SAME tld (a genuinely doubled registry). */
const TWIN_ID = 900047;
const SCRATCH_TIPOS = [`${TLD}0`, `${TLD}1`, `${TLD}2`];
const USER_ID = -1;
const RACERS = 4;

async function terms(sectionTipo: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		'SELECT section_id FROM matrix_hierarchy WHERE section_tipo = $1 ORDER BY section_id',
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

async function rootLocators(
	componentTipo: string,
	registryId = SCRATCH_ID,
): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, registryId, componentTipo],
	)) as { items: Record<string, unknown>[] | null }[];
	return rows[0]?.items ?? [];
}

async function seedRegistry(registryId = SCRATCH_ID): Promise<void> {
	await assertTestDatabase('hierarchy_ensure_concurrent_native');
	await sql.unsafe(
		`INSERT INTO "${TABLE}" (section_id, section_tipo, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			registryId,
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
		 WHERE section_tipo = $1 AND section_id IN ($2, $3)`,
		[SECTION, SCRATCH_ID, TWIN_ID],
	);
	await clearOntologyDerivedCaches();
}

async function sweep(): Promise<void> {
	await assertTestDatabase('hierarchy_ensure_concurrent_native');
	await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, USER_ID));
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id IN ($2, $3)`, [
		SECTION,
		SCRATCH_ID,
		TWIN_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
		`${TLD}1`,
		`${TLD}2`,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_time_machine WHERE section_tipo = ANY($1::text[])
		   OR (section_tipo = $2 AND section_id IN ($3, $4))`,
		[SCRATCH_TIPOS, SECTION, SCRATCH_ID, TWIN_ID],
	);
	// The NEW/DELETE activity rows of every scratch record (addressed in misc->'dd551').
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
		    AND (misc->'dd551'->0->'value'->>'section_tipo' = ANY($1::text[])
		      OR (misc->'dd551'->0->'value'->>'section_tipo' = $2
		          AND misc->'dd551'->0->'value'->>'section_id' IN ($3, $4)))`,
		[SCRATCH_TIPOS, SECTION, String(SCRATCH_ID), String(TWIN_ID)],
	);
	// The scratch sections' counter rows (the sections themselves are gone).
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = ANY($1::text[])', [SCRATCH_TIPOS]);
	await clearOntologyDerivedCaches();
}

/** Every surface the sweep must leave empty, counted. */
async function residue(): Promise<Record<string, number>> {
	const count = async (query: string, params: unknown[]): Promise<number> =>
		Number(((await sql.unsafe(query, params as never[])) as { n: number }[])[0]?.n ?? 0);
	return {
		activity: await count(
			`SELECT count(*)::int AS n FROM matrix_activity WHERE section_tipo = 'dd542'
			    AND (misc->'dd551'->0->'value'->>'section_tipo' = ANY($1::text[])
			      OR (misc->'dd551'->0->'value'->>'section_tipo' = $2
			          AND misc->'dd551'->0->'value'->>'section_id' IN ($3, $4)))`,
			[SCRATCH_TIPOS, SECTION, String(SCRATCH_ID), String(TWIN_ID)],
		),
		counter: await count(
			'SELECT count(*)::int AS n FROM matrix_counter WHERE tipo = ANY($1::text[])',
			[SCRATCH_TIPOS],
		),
		timeMachine: await count(
			`SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = ANY($1::text[])
			   OR (section_tipo = $2 AND section_id IN ($3, $4))`,
			[SCRATCH_TIPOS, SECTION, SCRATCH_ID, TWIN_ID],
		),
		records: await count(
			`SELECT count(*)::int AS n FROM matrix_hierarchy WHERE section_tipo = ANY($1::text[])`,
			[SCRATCH_TIPOS],
		),
		registry: await count(
			`SELECT count(*)::int AS n FROM "${TABLE}" WHERE section_tipo = $1 AND section_id IN ($2, $3)`,
			[SECTION, SCRATCH_ID, TWIN_ID],
		),
		nodes: await count('SELECT count(*)::int AS n FROM dd_ontology WHERE tld = $1', [TLD]),
	};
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
	test('two REGISTRY records declaring the same target sections mint ONE root each (per-target lock)', async () => {
		await seedRegistry();
		const first = await ensureHierarchy(SCRATCH_ID, USER_ID);
		expect(first.ok).toBe(true);
		await seedRegistry(TWIN_ID);
		const twin = await ensureHierarchy(TWIN_ID, USER_ID);
		// Serially the twin LINKS the existing root (the root link rule's 'one').
		expect(twin.errors).toEqual([]);
		expect(Number((await rootLocators('hierarchy45', TWIN_ID))[0]?.section_id)).toBe(
			(await terms(`${TLD}1`))[0] as number,
		);
		await emptyRoots();
		// No counter row to wait on (a section never created in, the residual the
		// advisory lock alone covers) — scratch sections only.
		await sql.unsafe('DELETE FROM matrix_counter WHERE tipo IN ($1, $2)', [`${TLD}1`, `${TLD}2`]);
		expect(await terms(`${TLD}1`)).toEqual([]);

		// Two racers per registry record: the registry row lock orders each pair, never
		// the two records against each other.
		const outcomes = await Promise.all(
			[SCRATCH_ID, TWIN_ID, SCRATCH_ID, TWIN_ID].map((id) => ensureHierarchy(id, USER_ID)),
		);
		const termRoots = await terms(`${TLD}1`);
		const modelRoots = await terms(`${TLD}2`);
		expect(termRoots).toHaveLength(1);
		expect(modelRoots).toHaveLength(1);
		for (const outcome of outcomes) expect(outcome.errors).toEqual([]);
		// Both records link the one root.
		for (const id of [SCRATCH_ID, TWIN_ID]) {
			expect(
				(await rootLocators('hierarchy45', id)).map((item) => Number(item.section_id)),
			).toEqual(termRoots);
			expect(
				(await rootLocators('hierarchy59', id)).map((item) => Number(item.section_id)),
			).toEqual(modelRoots);
		}
	});

	test('an ensure over an empty section WAITS for a create in flight there, then links it', async () => {
		await seedRegistry();
		const first = await ensureHierarchy(SCRATCH_ID, USER_ID);
		expect(first.ok).toBe(true);
		await emptyRoots();

		let racer: Promise<Awaited<ReturnType<typeof ensureHierarchy>>> | null = null;
		let created = 0;
		await withTransaction(async () => {
			// An ordinary create in the term section, not yet committed.
			created = await insertMatrixRecordWithCounter('matrix_hierarchy', `${TLD}1`, {});
			racer = runDetachedFromTransaction(() => ensureHierarchy(SCRATCH_ID, USER_ID));
			// Postgres as the clock: wait until the ensure is provably blocked by THIS tx.
			let blocked = 0;
			for (let attempt = 0; attempt < 100 && blocked === 0; attempt++) {
				await Bun.sleep(50);
				blocked = (
					(await sql.unsafe(
						`SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
					)) as unknown[]
				).length;
			}
			expect(blocked).toBe(1);
		});
		const outcome = await (racer as unknown as Promise<
			Awaited<ReturnType<typeof ensureHierarchy>>
		>);
		expect(outcome.errors).toEqual([]);
		// The committed record IS the root — linked, never a second parentless mint.
		expect(await terms(`${TLD}1`)).toEqual([created]);
		expect((await rootLocators('hierarchy45')).map((item) => Number(item.section_id))).toEqual([
			created,
		]);
	});

	test('the sweep leaves no residue (records, TM, activity, counters)', async () => {
		await seedRegistry();
		expect((await ensureHierarchy(SCRATCH_ID, USER_ID)).ok).toBe(true);
		await emptyRoots();
		expect((await ensureHierarchy(SCRATCH_ID, USER_ID)).ok).toBe(true);
		// Anti-vacuity: the run DID leave a trail to sweep.
		const before = await residue();
		expect(before.activity).toBeGreaterThan(0);
		expect(before.counter).toBeGreaterThan(0);
		await sweep();
		expect(await residue()).toEqual({
			activity: 0,
			counter: 0,
			timeMachine: 0,
			records: 0,
			registry: 0,
			nodes: 0,
		});
	});
});
