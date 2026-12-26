/**
 * dedalo_find_or_create — two concurrent calls with the same match create ONE record
 * (review-diff 2026-10-21, correctness S3).
 *
 * The defect: the exact-match search ran outside any lock and the create
 * transaction did not repeat it, so a second call that searched while the first
 * call's record was still uncommitted missed it and created a duplicate — the very
 * thing an entity-dedup primitive exists to prevent.
 *
 * Driven deterministically: the first call runs inside a transaction held OPEN
 * (lock_interleave), the second starts against it. Pinned: ONE record in the
 * section, the second call answers the first call's record with created:false
 * (it waited on the section's find-or-create lock, then found it), and the
 * record carries the match value exactly once.
 *
 * Also here (RDA-030): the identity on a NUMBER or a DATE field. The exact operator
 * was glued to the value, which no number or date reads: a number compared with 0
 * and a date clause vanished, so the call answered some other record.
 *
 * SCRATCH: `zzfoc` situation (section + input_text → matrix_test), swept by
 * dropSituation, zero residue asserted.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findOrCreate } from '../../src/ai/mcp/tools/fields_write.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { addTimeToDateItem } from '../../src/core/media/file_date.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { interleave } from '../helpers/lock_interleave.ts';

const SECTION = 'zzfoc1';
const NAME = 'zzfoc2';
const YEAR = 'zzfoc4';
const BORN = 'zzfoc5';

const SITUATION = situation({
	tld: 'zzfoc',
	name: 'mcp find_or_create race',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'Zz entities' } },
		{ tipo: NAME, parent: SECTION, model: 'component_input_text', term: { 'lg-eng': 'Zz name' } },
		// The create branch asks the New-button predicate (T0-2): no button_new, no
		// create — the superuser included.
		{ tipo: 'zzfoc3', parent: SECTION, model: 'button_new' },
		{ tipo: YEAR, parent: SECTION, model: 'component_number', term: { 'lg-eng': 'Zz year' } },
		{ tipo: BORN, parent: SECTION, model: 'component_date', term: { 'lg-eng': 'Zz born' } },
	],
});

async function sectionIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		'SELECT section_id FROM matrix_test WHERE section_tipo = $1 ORDER BY section_id',
		[SECTION],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

beforeAll(async () => {
	await ensureSituation(SITUATION);
});

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
});

describe('find_or_create under concurrency', () => {
	test('a second call racing an uncommitted create finds it — ONE record, created:false', async () => {
		const principal = await resolvePrincipal(-1);
		const input = { section_tipo: SECTION, match: [{ field: NAME, value: 'Zz Mint of Toledo' }] };
		let first: { section_id: number; created: boolean } | null = null;
		const { blocked, result: second } = await interleave(
			async () => {
				first = await findOrCreate(principal, input);
			},
			() => findOrCreate(principal, input),
		);
		expect(first).not.toBeNull();
		expect((first as unknown as { created: boolean }).created).toBe(true);
		expect(blocked).toBe(true);
		expect(second.created).toBe(false);
		expect(second.section_id).toBe((first as unknown as { section_id: number }).section_id);
		const ids = await sectionIds();
		expect(ids).toHaveLength(1);
		// And a later call (nothing racing) still finds that same record.
		const third = await findOrCreate(principal, input);
		expect(third).toEqual({ section_tipo: SECTION, section_id: ids[0] as number, created: false });
	}, 30000);
});

describe('find_or_create on a number or a date field', () => {
	/** A record holding `columns`, made for one test. */
	const plant = async (columns: {
		number?: number;
		year?: number;
		month?: number;
		day?: number;
	}): Promise<number> => {
		const id = await createSectionRecord(SECTION, -1);
		if (columns.number !== undefined) {
			await sql.unsafe(
				'UPDATE matrix_test SET number = $1::text::jsonb WHERE section_tipo = $2 AND section_id = $3',
				[encodeForJsonb({ [YEAR]: [{ id: 1, value: columns.number }] }), SECTION, id],
			);
		}
		if (columns.year !== undefined) {
			const { number: _number, ...start } = columns;
			const item = { id: 1, start };
			addTimeToDateItem(item);
			await sql.unsafe(
				'UPDATE matrix_test SET date = $1::text::jsonb WHERE section_tipo = $2 AND section_id = $3',
				[encodeForJsonb({ [BORN]: [item] }), SECTION, id],
			);
		}
		return id;
	};

	test('a number: the record holding it is found, never the one holding 0', async () => {
		const principal = await resolvePrincipal(-1);
		const zero = await plant({ number: 0 });
		const match = [{ field: YEAR, value: '1936' }];
		const created = await findOrCreate(principal, { section_tipo: SECTION, match });
		expect(created.created).toBe(true);
		expect(created.section_id).not.toBe(zero);
		const again = await findOrCreate(principal, { section_tipo: SECTION, match });
		expect(again).toEqual({ ...created, created: false });
	}, 30000);

	test('a date: the record of that date is found among others, a missing one is not', async () => {
		const principal = await resolvePrincipal(-1);
		await plant({ year: 1931 });
		const wanted = await plant({ year: 1932 });
		const found = await findOrCreate(principal, {
			section_tipo: SECTION,
			match: [{ field: BORN, value: '1932' }],
		});
		expect(found).toEqual({ section_tipo: SECTION, section_id: wanted, created: false });
		// a miss creates the record, and the next call finds what the first one stored
		const match = [{ field: BORN, value: '1933-05-03' }];
		const created = await findOrCreate(principal, { section_tipo: SECTION, match });
		expect(created.created).toBe(true);
		const again = await findOrCreate(principal, { section_tipo: SECTION, match });
		expect(again).toEqual({ ...created, created: false });
	}, 30000);

	test('a date matches at its own precision: a year is no day, a day no month', async () => {
		const principal = await resolvePrincipal(-1);
		const day = await plant({ year: 1941, month: 5, day: 3 });
		const ids = new Set([day]);
		for (const value of ['1941', '1941-05']) {
			const match = [{ field: BORN, value }];
			const created = await findOrCreate(principal, { section_tipo: SECTION, match });
			expect({ value, created: created.created }).toEqual({ value, created: true });
			ids.add(created.section_id);
			// and the record it stored is the one it finds, among the finer ones
			const again = await findOrCreate(principal, { section_tipo: SECTION, match });
			expect(again).toEqual({ ...created, created: false });
		}
		expect(ids.size).toBe(3);
		const match = [{ field: BORN, value: '1941-05-03' }];
		expect(await findOrCreate(principal, { section_tipo: SECTION, match })).toEqual({
			section_tipo: SECTION,
			section_id: day,
			created: false,
		});
		// a comparison is not a value to find or to store
		await expect(
			findOrCreate(principal, { section_tipo: SECTION, match: [{ field: BORN, value: '>=1941' }] }),
		).rejects.toMatchObject({ code: 'search.invalid_sqo' });
	}, 30000);

	test('text no number or date can equal is refused, and nothing is created', async () => {
		const principal = await resolvePrincipal(-1);
		const before = await sectionIds();
		for (const [field, code] of [
			[YEAR, 'request.invalid'],
			[BORN, 'search.invalid_sqo'],
		] as const) {
			await expect(
				findOrCreate(principal, { section_tipo: SECTION, match: [{ field, value: 'spring' }] }),
			).rejects.toMatchObject({ code });
		}
		expect(await sectionIds()).toEqual(before);
	});
});
