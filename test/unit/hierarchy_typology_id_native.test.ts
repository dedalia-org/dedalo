/**
 * GATE — THE TYPOLOGY ID A HIERARCHY ROW STORES NEVER BECOMES AN UNCHECKED
 * EXPLICIT RECORD ID (RCY-376; db/explicit_id_guard.ts, WC-2026-11-30-explicit-id-ceiling).
 *
 * generateVirtualSection builds the two typology groupers at
 * `hierarchytype0/<typology>` and `hierarchymtype0/<typology>` — an EXPLICIT id
 * that raises those sections' counters irreversibly — and the typology is the
 * hierarchy9 locator an editor saves (a dangling locator is allowed to save).
 * The explicit-id census rated the wrapper 'engine', so a stored, user-edited
 * id reached it with no check.
 *
 *   A. a typology naming no hierarchy13 record → refused before any write: no
 *      grouper record, both counters unchanged.
 *   B. an EXISTING typology far above the grouper counters → refused by the
 *      headroom rule (a sentence built from facts, DE13), nothing written.
 *   C. CONTROL — a real typology (hierarchy13/2) provisions.
 *
 * Scratch: registry rows hierarchy1/900031..900033 (TLDs zzhti/zzhtj/zzhtc), a raw
 * hierarchy13 record at 60000 (matrix_dd, no counter touched). All swept after.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { ensureHierarchy } from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const REGISTRY = 'hierarchy1';
const REGISTRY_TABLE = 'matrix_hierarchy_main';
const CASES = { absent: 900031, far: 900032, real: 900033 } as const;
const TLDS = { absent: 'zzhti', far: 'zzhtj', real: 'zzhtc' } as const;
const FAR_TYPOLOGY = 60_000;
const ABSENT_TYPOLOGY = 2_146_000_000;
const GROUPERS = ['hierarchytype0', 'hierarchymtype0'];

async function sweep(): Promise<void> {
	for (const tld of Object.values(TLDS)) {
		await deleteOntologyByTld(tld, (st, sid) => deleteSectionRecord(st, sid, -1));
		await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [tld]);
		await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
			`${tld}1`,
			`${tld}2`,
		]);
		await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo LIKE $1', [`${tld}%`]);
	}
	const ids = Object.values(CASES);
	await sql.unsafe(
		`DELETE FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[REGISTRY, ids],
	);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[REGISTRY, ids],
	);
	await sql.unsafe(`DELETE FROM matrix_dd WHERE section_tipo = 'hierarchy13' AND section_id = $1`, [
		FAR_TYPOLOGY,
	]);
	await sql.unsafe(
		'DELETE FROM matrix_ontology WHERE section_tipo = ANY($1::text[]) AND section_id = ANY($2::int[])',
		[GROUPERS, [FAR_TYPOLOGY, ABSENT_TYPOLOGY]],
	);
	await clearOntologyDerivedCaches();
}

async function plantRegistry(sectionId: number, tld: string, typology: number): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${REGISTRY_TABLE}" (section_id, section_tipo, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			sectionId,
			REGISTRY,
			JSON.stringify({
				hierarchy5: [{ id: 1, lang: 'lg-eng', value: `${tld} scratch` }],
				hierarchy6: [{ id: 1, lang: 'lg-nolan', value: tld.toUpperCase() }],
			}),
			JSON.stringify({
				hierarchy9: [
					{
						id: 1,
						type: 'dd151',
						section_id: String(typology),
						section_tipo: 'hierarchy13',
						from_component_tipo: 'hierarchy9',
					},
				],
			}),
		],
	);
	await clearOntologyDerivedCaches();
}

async function counters(): Promise<Record<string, number>> {
	const rows = (await sql.unsafe(
		'SELECT tipo, value FROM matrix_counter WHERE tipo = ANY($1::text[]) ORDER BY tipo',
		[GROUPERS],
	)) as { tipo: string; value: number }[];
	return Object.fromEntries(rows.map((row) => [row.tipo, Number(row.value)]));
}

async function grouperRecords(typology: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_ontology
		  WHERE section_tipo = ANY($1::text[]) AND section_id = $2`,
		[GROUPERS, typology],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** The grouper counters as this file found them (a defective run's raise is put back). */
let counterSnapshot: Record<string, number> = {};

/**
 * Put a grouper counter this file RAISED back where it found it. Only a regression (a
 * mutant that lets A or B provision) raises one — and a raise outlives the run (the
 * allocator never lowers): the next run's B would then read a counter that no longer
 * leaves the gap, and pass for the wrong reason. Suite database only (asserted).
 */
async function restoreCounters(): Promise<void> {
	await assertTestDatabase('hierarchy_typology_id_native restoreCounters');
	for (const [tipo, value] of Object.entries(counterSnapshot)) {
		await sql.unsafe('UPDATE matrix_counter SET value = $2 WHERE tipo = $1 AND value > $2', [
			tipo,
			value,
		]);
	}
}

beforeAll(async () => {
	await assertTestDatabase('hierarchy_typology_id_native');
	await sweep();
	counterSnapshot = await counters();
	// FLOOR: the far typology really is far above both groupers here.
	for (const value of Object.values(counterSnapshot)) {
		expect(FAR_TYPOLOGY - value).toBeGreaterThan(10_000);
	}
});

afterAll(async () => {
	await sweep();
	await restoreCounters();
	expect(await grouperRecords(FAR_TYPOLOGY)).toBe(0);
});

test('A. a typology naming no hierarchy13 record is refused before any write', async () => {
	const before = await counters();
	await plantRegistry(CASES.absent, TLDS.absent, ABSENT_TYPOLOGY);
	const outcome = await ensureHierarchy(CASES.absent, -1);
	expect(outcome.ok).toBe(false);
	expect(outcome.errors.join(' ')).toContain(`hierarchy13/${ABSENT_TYPOLOGY} does not exist`);
	expect(await grouperRecords(ABSENT_TYPOLOGY)).toBe(0);
	expect(await counters()).toEqual(before);
}, 60_000);

test('B. an existing typology far above the grouper counters is refused by the headroom rule', async () => {
	await sql.unsafe(`INSERT INTO matrix_dd (section_tipo, section_id) VALUES ('hierarchy13', $1)`, [
		FAR_TYPOLOGY,
	]);
	const before = await counters();
	await plantRegistry(CASES.far, TLDS.far, FAR_TYPOLOGY);
	const outcome = await ensureHierarchy(CASES.far, -1);
	expect(outcome.ok).toBe(false);
	const said = outcome.errors.join(' ');
	expect(said).toContain(`hierarchy13/${FAR_TYPOLOGY} is far above the typology groupers`);
	// DE13: a sentence built from facts — never a caught error's log-only text.
	expect(said).not.toContain('would raise the record counter');
	expect(said).not.toContain('tool_hierarchy.generate_virtual_section');
	expect(await grouperRecords(FAR_TYPOLOGY)).toBe(0);
	expect(await counters()).toEqual(before);
}, 60_000);

test('C. CONTROL — a real typology (hierarchy13/2) provisions', async () => {
	await plantRegistry(CASES.real, TLDS.real, 2);
	const outcome = await ensureHierarchy(CASES.real, -1);
	expect(outcome.errors.join(' ')).not.toContain('typology');
	expect(outcome.applied.join(' ')).toContain(TLDS.real);
}, 60_000);
