/**
 * RCZ-277 — the explicit-id headroom at the ontology write door. TS-NATIVE gate.
 *
 * ontology_write.ts ensureMatrixRecord creates `<grouper>0/<id>` at an EXPLICIT id, and
 * the id reaches it from data a person stored: the typology id createParentGrouper
 * builds under (hierarchy9 / an ontology typology), a grouper parent's address. A far
 * id raised the grouper section's record counter for good (the RCX-079 / RCY-376
 * class). The headroom is now asked inside ensureMatrixRecord, the door every caller
 * goes through.
 *
 * Legs (each inside a transaction that ALWAYS rolls back — the counter is read INSIDE
 * it, so even a regressed door cannot leave a raised counter on the suite database):
 *  1. a far typology id → refused naming the door, the counter not moved;
 *  2. the RCZ's own path: a record whose parent locator (ontology15) an editor pointed far
 *     into `hierarchytype0` — ensureReferencedGrouperRecords (the ontology update's grouper
 *     re-make) reports that grouper refused and the counter does not move;
 *  3. control: an id inside the headroom is created (the guard refuses only the raise).
 *
 * Mutant (checked red): the assertExplicitIdHeadroom call removed → leg 1 red (the
 * create runs and the counter, read inside the rolled-back transaction, jumps).
 */

import { describe, expect, test } from 'bun:test';
import { currentCounterFloor, EXPLICIT_ID_MAX_GAP } from '../../src/core/db/explicit_id_guard.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	createParentGrouper,
	ensureReferencedGrouperRecords,
} from '../../src/core/ontology/ontology_write.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const GROUPER = 'hierarchy56';
const TLD = 'hierarchytype';
const SECTION = `${TLD}0`;

/** Run `work` in a transaction that is ALWAYS rolled back; answer what it returned or threw. */
async function rolledBack<T>(work: () => Promise<T>): Promise<{ value?: T; error?: unknown }> {
	const ROLLBACK = Symbol('rollback');
	let outcome: { value?: T; error?: unknown } = {};
	try {
		await withTransaction(async () => {
			try {
				outcome = { value: await work() };
			} catch (error) {
				outcome = { error };
			}
			throw ROLLBACK;
		});
	} catch (error) {
		if (error !== ROLLBACK) throw error;
	}
	return outcome;
}

describe('RCZ-277 — ensureMatrixRecord asks the explicit-id headroom', () => {
	test('a far typology id is refused at the door and the grouper counter does not move', async () => {
		await assertTestDatabase('ontology_grouper_explicit_id_native');
		const table = (await getMatrixTableFromTipo(SECTION)) as string;
		expect(table).toBeTruthy();
		const before = await currentCounterFloor(table, SECTION);
		const far = before + EXPLICIT_ID_MAX_GAP + 1_000_000;
		const { error, value } = await rolledBack(async () => {
			try {
				return await createParentGrouper(GROUPER, TLD, far, -1, { register: false });
			} finally {
				// read INSIDE the transaction: a regressed door's raise is visible here
				expect(await currentCounterFloor(table, SECTION)).toBe(before);
			}
		});
		expect(value).toBeUndefined();
		expect(error).toBeInstanceOf(DedaloError);
		// public refusal, this door named (WC-2026-12-20-import-refusals-public)
		expect((error as DedaloError).code).toBe('request.invalid');
		expect((error as DedaloError).message).toContain(
			`ontology_write.ensureMatrixRecord: section_id ${far}`,
		);
		expect(await currentCounterFloor(table, SECTION)).toBe(before);
	});

	test('a far ontology15 parent locator: that grouper alone is refused, naming the record; the counter does not move', async () => {
		await assertTestDatabase('ontology_grouper_explicit_id_native');
		const table = (await getMatrixTableFromTipo(SECTION)) as string;
		const before = await currentCounterFloor(table, SECTION);
		const far = before + EXPLICIT_ID_MAX_GAP + 2_000_000;
		const { error, value } = await rolledBack(async () => {
			// the saved dangling locator (saves never refuse one) — scratch, rolled back
			await sql.unsafe(
				`INSERT INTO matrix_ontology (section_tipo, section_id, relation)
				 VALUES ('zzrzg2770', 1, $1::text::jsonb)`,
				[JSON.stringify({ ontology15: [{ section_tipo: SECTION, section_id: String(far) }] })],
			);
			try {
				return await ensureReferencedGrouperRecords(TLD);
			} finally {
				expect(await currentCounterFloor(table, SECTION)).toBe(before);
			}
		});
		expect(error).toBeUndefined();
		// RDA-1531: a report line, never a throw — and no "confirm the raise": nothing here asks one
		expect(value?.remade).toEqual([]);
		expect(value?.errors).toHaveLength(1);
		expect(value?.errors[0]).toContain(`section_id ${far} is more than`);
		expect(value?.errors[0]).toContain('Named as parent by zzrzg2770/1');
		expect(value?.errors[0]).not.toContain('confirm');
		expect(await currentCounterFloor(table, SECTION)).toBe(before);
	});

	test('control: an id inside the headroom is created (the guard refuses only the raise)', async () => {
		const table = (await getMatrixTableFromTipo(SECTION)) as string;
		const before = await currentCounterFloor(table, SECTION);
		const near = before + 5;
		const { error, value } = await rolledBack(async () => {
			const tipo = await createParentGrouper(GROUPER, TLD, near, -1, { register: false });
			expect(await currentCounterFloor(table, SECTION)).toBeGreaterThanOrEqual(near);
			return tipo;
		});
		expect(error).toBeUndefined();
		expect(value).toBe(`${TLD}${near}`);
		// rolled back: nothing of the control stays
		expect(await currentCounterFloor(table, SECTION)).toBe(before);
	});
});
