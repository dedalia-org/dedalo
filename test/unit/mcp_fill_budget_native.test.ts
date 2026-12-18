/**
 * WHAT AN MCP CALL WRITES IS CHARGED BEFORE IT IS WRITTEN (RCZ-058; classes K1 —
 * a fan-out over request input charges the budget BEFORE the work — and K2 — the
 * weight, not the count).
 *
 * `dedalo_find_or_create` ran one full save per rule: 256 rules naming one field
 * were 256 row rewrites with a growing value and 256 Time Machine rows, inside one
 * transaction holding the match lock, and not one unit was charged. Human labels
 * (`field: "Title"`) cost a scan of the section's elements each, also free.
 *
 *   A  rules naming one (field, language) are ONE save: every value stored, in
 *      order, ONE Time Machine row — for N rules and for 4N.
 *   B  fills past the budget are refused `request.budget_exceeded` with NO record
 *      created and no work begun: the refusal comes while another call holds the
 *      section's creation lock; CONTROL: the default budget creates it.
 *   C  the weight law: N equal fills of distinct saves cost what they write
 *      together (each save rewrites the row the earlier ones filled), as a law and as
 *      what dedalo_find_or_create really spends on K languages.
 *   D  a field named by its label is charged per scan: 4N rules spend 4x what N do.
 *   E  set_field / save_component charge their value too.
 *
 * Mutants (red here): one save per rule → A; chargeSaves after the lock, inside the transaction → B;
 * each save charged its own bytes alone (in chargeSaves, or by findOrCreate's loop) → C; chargeLabelScan a no-op → D;
 * chargeSaves removed from setField / saveComponentValue → E.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chargeSaves } from '../../src/ai/mcp/save_weight.ts';
import { findOrCreate, setField } from '../../src/ai/mcp/tools/fields_write.ts';
import { saveComponentValue } from '../../src/ai/mcp/tools/records_write.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { acquireNodeLock, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { labelByTipo } from '../../src/core/ontology/labels.ts';
import { emissionBytesPerUnit } from '../../src/core/resolve/emission_budget.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const SECTION = 'test2';
const TABLE = 'matrix_test';
const FIELD = 'test52'; // component_input_text
/** The section whose elements carry the label (test2 declares none of its own). */
const LABELLED_SECTION = 'test3';
const LANG = 'lg-spa';
const unique = () => `zzfill-${crypto.randomUUID()}`;

const created: number[] = [];

beforeAll(async () => {
	await assertTestDatabase('mcp_fill_budget_native');
});
afterAll(async () => {
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepActivityRows(SECTION, created);
});

async function fill(match: string, values: string[], field = FIELD): Promise<number> {
	const result = await findOrCreate(ROOT, {
		section_tipo: SECTION,
		match: [{ field: FIELD, value: match, lang: LANG }],
		set: values.map((value) => ({ field, value, lang: LANG })),
	});
	expect(result.created).toBe(true);
	created.push(result.section_id);
	return result.section_id;
}

async function storedValues(sectionId: number): Promise<unknown[]> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS items FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, FIELD],
	)) as { items: { value: unknown }[] | null }[];
	return (rows[0]?.items ?? []).map((item) => item.value);
}

async function historyRows(sectionId: number): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3',
		[SECTION, sectionId, FIELD],
	)) as { n: number }[];
	return rows[0]?.n ?? -1;
}

async function holding(value: string): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND string->$2 @> $3::text::jsonb`,
		[SECTION, FIELD, JSON.stringify([{ value }])],
	)) as { n: number }[];
	return rows[0]?.n ?? -1;
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
		return 'ok';
	} catch (error) {
		return error instanceof DedaloError ? error.code : String(error);
	}
}

async function spentBy(run: () => Promise<unknown>): Promise<number> {
	const budget = new RequestBudget();
	await runWithRequestBudget(budget, run);
	return budget.spent;
}

describe('RCZ-058 — find_or_create', () => {
	test('A: N and 4N rules on one field are ONE save: all values kept, one history row', async () => {
		for (const count of [5, 20]) {
			const match = unique();
			const values = Array.from({ length: count }, (_, i) => `${match}-${i}`);
			const id = await fill(match, values);
			expect(await storedValues(id)).toEqual([match, ...values]);
			expect(await historyRows(id)).toBe(1);
		}
	});

	test('B: fills past the budget are refused and no record is created; the default budget creates it', async () => {
		const match = unique();
		const heavy = ['x'.repeat(200 * emissionBytesPerUnit())];
		const call = () => fill(match, heavy);
		const tight = new RequestBudget(150);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const holder = withTransaction(async () => {
			await acquireNodeLock(SECTION, 'mcp_find_or_create');
			held.resolve();
			await release.promise;
		});
		await held.promise;
		const refused = codeOf(() => runWithRequestBudget(tight, call));
		const first = await Promise.race([
			refused,
			Bun.sleep(3_000).then(() => 'it waited for the lock'),
		]);
		release.resolve();
		await Promise.all([holder, refused]);
		expect(first).toBe('request.budget_exceeded');
		expect(await holding(match)).toBe(0);
		expect(await codeOf(() => runWithRequestBudget(new RequestBudget(), call))).toBe('ok');
		expect(await holding(match)).toBe(1);
	});

	test('C: each save is charged the row it rewrites — the earlier fills included', async () => {
		const value = 'x'.repeat(100 * emissionBytesPerUnit());
		const one = await spentBy(async () => chargeSaves([[value]]));
		expect(one).toBeGreaterThanOrEqual(100);
		const ten = await spentBy(async () => chargeSaves(Array.from({ length: 10 }, () => [value])));
		expect(ten).toBeGreaterThan(50 * one); // 1+2+…+10 = 55 rows' worth, not 10
		const batch = await spentBy(async () => chargeSaves([Array.from({ length: 10 }, () => value)]));
		expect(batch).toBeLessThan(12 * one); // the same values in ONE save: written once
	});

	test('C: find_or_create spends the row each language rewrites, not each value alone', async () => {
		const value = 'x'.repeat(100 * emissionBytesPerUnit());
		const spend = (langs: string[]) =>
			spentBy(async () => {
				const result = await findOrCreate(ROOT, {
					section_tipo: SECTION,
					match: [{ field: FIELD, value: unique(), lang: 'lg-nolan' }],
					set: langs.map((lang) => ({ field: FIELD, value, lang })),
				});
				created.push(result.section_id);
			});
		const one = await spend(['lg-spa']);
		const four = await spend(['lg-spa', 'lg-eng', 'lg-cat', 'lg-fra']);
		expect(one).toBeGreaterThanOrEqual(100);
		expect(four).toBeGreaterThan(7 * one); // 1+2+3+4 = 10 rows' worth, not 4
	});

	test('D: a field named by its label is charged per scan of the section', async () => {
		const label = await labelByTipo(FIELD);
		if (label === null) throw new Error('fixture: test52 has no label');
		// Distinct SPELLINGS of one label, so no per-reference memo answers for the scan;
		// the last rule names no field, so the call ends refused and writes nothing.
		const refused = async (count: number): Promise<string> =>
			codeOf(() =>
				findOrCreate(ROOT, {
					section_tipo: LABELLED_SECTION,
					match: [{ field: FIELD, value: unique(), lang: LANG }],
					set: Array.from({ length: count }, (_, i) => ({
						field: i === count - 1 ? 'no such field' : `${label}${' '.repeat(i)}`,
						value: 'fill',
						lang: LANG,
					})),
				}),
			);
		const spent = (count: number) =>
			spentBy(async () => expect(await refused(count)).toBe('resource.not_found'));
		const few = await spent(10);
		const many = await spent(40);
		// every scan weighs the labels it reads (test3 labels some 60 elements), not one unit
		expect(few).toBeGreaterThan(10 * 20);
		expect(many / few).toBeGreaterThan(3.5);
		expect(many / few).toBeLessThan(4.5);
	});
});

test('E: set_field and save_component charge the value they write', async () => {
	const id = await createSectionRecord(SECTION, ROOT.userId);
	created.push(id);
	const value = 'x'.repeat(200 * emissionBytesPerUnit());
	const address = { section_tipo: SECTION, section_id: id };
	const tight = () => new RequestBudget(150);
	expect(
		await codeOf(() =>
			runWithRequestBudget(tight(), () =>
				setField(ROOT, { ...address, field: FIELD, value, lang: LANG }),
			),
		),
	).toBe('request.budget_exceeded');
	expect(
		await codeOf(() =>
			runWithRequestBudget(tight(), () =>
				saveComponentValue(ROOT, {
					...address,
					tipo: FIELD,
					action: 'insert',
					value: { value },
					lang: LANG,
				} as never),
			),
		),
	).toBe('request.budget_exceeded');
	expect(await storedValues(id)).toEqual([]);
	expect(await codeOf(() => setField(ROOT, { ...address, field: FIELD, value, lang: LANG }))).toBe(
		'ok',
	);
});
