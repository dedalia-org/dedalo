/**
 * conformTmFilter unit gate (no DB) — dd15 Time Machine component search was
 * ENTIRELY IGNORED before 2026-07-17 (buildTmWhere returned all rows for any
 * component clause). Locks the physical-column SQL per component kind and the
 * operator grammar (PHP search_tm + the _tm traits): number/date/string/json/
 * relation over the flat matrix_time_machine columns, values as bound $N params.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules). Every
// install tipo here was a search VALUE, not a binding: `conformTmFilter` is pure
// (no DB, no ontology) and threads it straight into a bound $N param, so the
// rename carries the whole migration and the asserted SQL is unchanged.

import { describe, expect, test } from 'bun:test';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { countTimeMachineData } from '../../src/core/resolve/read_tm.ts';
import {
	assertNoTmReferencedBy,
	conformTmFilter,
	secretFreeSnapshotText,
} from '../../src/core/resolve/tm_filter.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { refusalOf, refusalOfSync } from '../helpers/refusal.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

/** Run one leaf (unwrapped) through the conformer; returns {sql, params}. */
function one(componentTipo: string, q: unknown, qOperator: string) {
	const params: unknown[] = [];
	const sql = conformTmFilter(
		{ path: [{ section_tipo: 'dd15', component_tipo: componentTipo }], q, q_operator: qOperator },
		{ params },
	);
	return { sql, params };
}

describe('conformTmFilter — number columns (id/section_id/bulk_process_id)', () => {
	test('Section id (dd1212) = 2 → section_id = $1', () => {
		expect(one('dd1212', ['2'], '=')).toEqual({ sql: 'section_id = $1', params: [2] });
	});
	test('directional and inline operators', () => {
		expect(one('dd1212', ['2'], '>').sql).toBe('section_id > $1');
		expect(one('dd1212', ['>=5'], '').sql).toBe('section_id >= $1');
		expect(one('dd1573', null, '!*').sql).toBe('id IS NULL');
		expect(one('dd1371', null, '*').sql).toBe('bulk_process_id IS NOT NULL');
	});
	test('every operator the panel offers on a number is applied; another is refused', () => {
		const range = { sql: '(section_id >= $1 AND section_id <= $2)', params: [5, 9] };
		expect(one('dd1212', ['5...9'], '')).toEqual(range);
		expect(one('dd1212', ['5...9'], '...')).toEqual(range);
		expect(one('dd1212', ['5...'], '')).toEqual({ sql: '(section_id >= $1)', params: [5] });
		expect(one('dd1212', ['...'], '')).toEqual({ sql: null, params: [] }); // an empty range
		const list = { sql: '(section_id = $1 OR section_id = $2)', params: [5, 9] };
		expect(one('dd1212', ['5,9'], '')).toEqual(list);
		expect(one('dd1212', ['5,9'], ',')).toEqual(list);
		// '-' was read as '=': the one record it asked to leave out
		expect(refusalOfSync(() => one('dd1212', ['5'], '-')).code).toBe('search.invalid_sqo');
	});
	test('RDA-660: a second operator inside the number text is refused, never read as a list', () => {
		for (const q of ['!=5,9', '>100,200', '>=5,9', '5,>9', '1...5,9']) {
			expect(refusalOfSync(() => one('dd1212', [q], '')).code, q).toBe('search.invalid_sqo');
		}
		expect(one('dd1212', ['!=5'], '').sql).toContain('section_id');
		// text beside a number is one value of the list that matches no row
		expect(one('dd1212', ['5,abc'], '').params).toEqual([5]);
	});

	test("'*' and '!*' typed in the value box ask what they ask in the operator box", () => {
		for (const tipo of ['dd1212', 'dd559', 'dd577', 'dd1574']) {
			for (const operator of ['*', '!*']) {
				expect(one(tipo, [operator], '')).toEqual(one(tipo, null, operator));
			}
		}
	});
	test('RDA-1668: a value beside `!*` (or `*` outside a text) is refused; on a text the star anchors', () => {
		for (const [tipo, q, operator] of [
			['dd1212', '5', '!*'],
			['dd1212', '5', '*'],
			['dd559', '2026', '!*'],
			['dd577', 'test3', '!*'],
			['dd1574', 'x', '!*'],
			['dd578', { section_tipo: 'dd128', section_id: 1 }, '!*'],
		] as const) {
			expect(refusalOfSync(() => one(tipo, [q], operator)).code, tipo).toBe('search.invalid_sqo');
		}
		expect(one('dd577', ['3'], '*')).toEqual(one('dd577', ['*3'], ''));
		expect(one('dd1574', ['x'], '*')).toEqual(one('dd1574', ['*x'], ''));
	});
	test('non-numeric input never matches (1=0)', () => {
		expect(one('dd1212', ['abc'], '=').sql).toBe('1=0');
	});
});

describe('conformTmFilter — date column (timestamp, WC-036 span semantics)', () => {
	test('When (dd559) = 2026 → whole-year half-open range', () => {
		expect(one('dd559', ['2026'], '=')).toEqual({
			sql: '("timestamp" >= $1::date AND "timestamp" < $2::date)',
			params: ['2026-01-01', '2027-01-01'],
		});
	});
	test('> a full day → strictly after (>= next day)', () => {
		expect(one('dd559', [{ start: { year: 2026, month: 7, day: 16 } }], '>')).toEqual({
			sql: '"timestamp" >= $1::date',
			params: ['2026-07-17'],
		});
	});
	test('RDA-1608: a typed clock is a period of its own, up to the last minute of a month', () => {
		const at = (clock: Record<string, number>, operator: string) =>
			one('dd559', [{ start: { year: 2026, month: 2, day: 28, ...clock } }], operator);
		expect(at({ hour: 23, minute: 59 }, '=')).toEqual({
			sql: '("timestamp" >= $1::timestamp AND "timestamp" < $2::timestamp)',
			params: ['2026-02-28 23:59:00', '2026-03-01 00:00:00'],
		});
		expect(at({ hour: 14 }, '<=').params).toEqual(['2026-02-28 15:00:00']);
		expect(at({ hour: 14, minute: 5, second: 7 }, '>').params).toEqual(['2026-02-28 14:05:08']);
	});
});

describe('conformTmFilter — string columns (tipo/section_tipo)', () => {
	test('== exact, != not-contains, default exact', () => {
		expect(one('dd1772', ['test6099'], '==')).toEqual({
			sql: 'section_tipo = $1',
			params: ['test6099'],
		});
		expect(one('dd1772', ['test6099'], '!=')).toEqual({
			sql: 'section_tipo NOT ILIKE $1',
			params: ['%test6099%'],
		});
		expect(one('dd1772', ['test6099'], '')).toEqual({
			sql: 'section_tipo = $1',
			params: ['test6099'],
		});
	});
	test('\'=\' is equality on a code column and "similar to" on Value; a duplicate search is refused', () => {
		expect(one('dd577', ['test3'], '=')).toEqual({ sql: 'tipo = $1', params: ['test3'] });
		expect(one('dd1574', ['x'], '=')).toEqual(one('dd1574', ['x'], ''));
		for (const tipo of ['dd577', 'dd1574']) {
			expect(refusalOfSync(() => one(tipo, null, '!!')).code).toBe('search.invalid_sqo');
		}
		const who = [{ section_tipo: 'dd128', section_id: 1 }];
		expect(refusalOfSync(() => one('dd578', who, '-')).code).toBe('search.invalid_sqo');
	});
	test('wildcard → ILIKE, existence', () => {
		expect(one('dd1772', ['*test*'], '')).toEqual({
			sql: 'section_tipo ILIKE $1',
			params: ['%test%'],
		});
		expect(one('dd577', null, '!*').sql).toBe("(tipo IS NULL OR tipo = '')");
	});
});

describe('conformTmFilter — json (data) and relation (user_id)', () => {
	test('Value (dd1574) contains → the SECRET-FREE text ILIKE (RCY-025)', () => {
		expect(one('dd1574', ['test6099'], '')).toEqual({
			sql: `${secretFreeSnapshotText()} ILIKE $1`,
			params: ['%test6099%'],
		});
		// A row that may hold a secret projects NULL: per-component by its tipo's
		// model, record-level by a secret tipo held as a KEY of its column map
		// (the outcome legs live in secret_value_never_raw_native).
		expect(secretFreeSnapshotText()).toContain("o.model IN ('component_password')");
		expect(secretFreeSnapshotText()).toContain('tipo = section_tipo AND CASE');
	});
	test('Who (dd578) = locator → user_id = section_id', () => {
		expect(one('dd578', [{ section_tipo: 'dd128', section_id: 2 }], '=')).toEqual({
			sql: 'user_id = $1',
			params: ['2'],
		});
		expect(one('dd578', null, '*').sql).toBe('user_id IS NOT NULL');
	});
});

describe('conformTmFilter — structure', () => {
	test('AND of two clauses combines with shared $N numbering', () => {
		const params: unknown[] = [];
		const sql = conformTmFilter(
			{
				$and: [
					{ path: [{ component_tipo: 'dd1212' }], q: ['2'], q_operator: '=' },
					{ path: [{ component_tipo: 'dd1772' }], q: ['test6099'], q_operator: '==' },
				],
			},
			{ params },
		);
		expect(sql).toBe('(section_id = $1 AND section_tipo = $2)');
		expect(params).toEqual([2, 'test6099']);
	});

	test("the panel's 'only_operator' sentinel is no value: it reads as null, on every column kind", () => {
		for (const tipo of ['dd1212', 'dd559', 'dd1772', 'dd1574', 'dd578']) {
			for (const operator of ['*', '!*']) {
				expect(one(tipo, 'only_operator', operator)).toEqual(one(tipo, null, operator));
			}
			expect(one(tipo, 'only_operator', '=').sql).toBeNull(); // nothing asked
		}
	});
	test('a value the column cannot compare is refused, never dropped (leaf law)', () => {
		expect(refusalOfSync(() => one('dd559', ['spring'], '>=')).code).toBe('search.invalid_sqo');
		expect(
			refusalOfSync(() => conformTmFilter({ q: 'x', path: [] } as never, { params: [] })).code,
		).toBe('search.invalid_sqo');
	});
	test('several values: any of them, or — negated — none; blank ones hold nothing', () => {
		expect(one('dd1212', ['2', '5'], '')).toEqual({
			sql: '(section_id = $1 OR section_id = $2)',
			params: [2, 5],
		});
		expect(one('dd1212', [{ value: '2' }, { value: '5' }], '!=')).toEqual({
			sql: '(section_id != $1 AND section_id != $2)',
			params: [2, 5],
		});
		expect(one('dd577', ['test3', 'test52'], '=')).toEqual({
			sql: '(tipo = $1 OR tipo = $2)',
			params: ['test3', 'test52'],
		});
		const actors = [2, 3].map((section_id) => ({ section_tipo: 'dd128', section_id }));
		expect(one('dd578', actors, '=')).toEqual({
			sql: '(user_id = $1 OR user_id = $2)',
			params: ['2', '3'],
		});
		expect(one('dd578', actors, '!=')).toEqual({
			sql: '(user_id != $1 AND user_id != $2)',
			params: ['2', '3'],
		});
		const text = secretFreeSnapshotText();
		expect(one('dd1574', ['alpha', 'beta', '-gamma'], '')).toEqual({
			sql: `((${text} ILIKE $1 OR ${text} ILIKE $2) AND ${text} NOT ILIKE $3)`,
			params: ['%alpha%', '%beta%', '%gamma%'],
		});
		expect(one('dd559', ['2026', '2024'], '=').params).toHaveLength(4);
		expect(one('dd559', ['2026', '2024'], '=').sql).toContain(' OR ');
		expect(one('dd1212', [null, '5'], '')).toEqual(one('dd1212', ['5'], ''));
		expect(one('dd1212', [{ value: '' }, '5'], '')).toEqual(one('dd1212', ['5'], ''));
		const tooMany = Array.from({ length: 257 }, () => '5');
		expect(refusalOfSync(() => one('dd1212', tooMany, '')).code).toBe('search.invalid_sqo');
	});

	test('two different operators are refused; the same one twice is that one; text keeps its sign', () => {
		const actor = [{ section_tipo: 'dd128', section_id: 2 }];
		for (const [tipo, q, operator] of [
			['dd1212', '>=5', '>'],
			['dd1212', '5...9', '!='],
			['dd1212', '5,9', '>'],
			['dd1212', '*', '='],
			['dd559', '>=2026', '>'],
			['dd559', '=2026', '*'],
			['dd578', '!*', '*'],
		] as const) {
			const refusal = refusalOfSync(() => one(tipo, [q], operator));
			expect({ tipo, q, operator, code: refusal.code }).toEqual({
				tipo,
				q,
				operator,
				code: 'search.invalid_sqo',
			});
		}
		expect(one('dd1212', ['>=5'], '>=')).toEqual(one('dd1212', ['5'], '>='));
		expect(one('dd559', ['>=2026'], '>=')).toEqual(one('dd559', ['2026'], '>='));
		expect(one('dd1212', ['-5'], '>')).toEqual({ sql: 'section_id > $1', params: [-5] });
		expect(one('dd578', actor, '=').params).toEqual(['2']);
		expect(one('dd577', ['=test3'], '=').params).toEqual(['=test3']);
		expect(one('dd1574', ['=x'], '=').params).toEqual(['%=x%']);
	});

	test('no component clause → null (buildTmWhere falls back to all rows)', () => {
		expect(conformTmFilter(undefined, { params: [] })).toBeNull();
		expect(
			conformTmFilter({ $and: [{ column_name: 'tipo', q: 'dd542' }] }, { params: [] }),
		).toBeNull();
	});

	test('an unmapped component tipo throws loudly (no silent narrowing)', () => {
		expect(() => one('dd9999', ['x'], '=')).toThrow(/no matrix_time_machine column/);
		// …and it is the TYPED refusal, not a bare Error (ERRORS_SPEC §7).
		expect(refusalOfSync(() => one('dd9999', ['x'], '=')).code).toBe('engine.uncovered_scope');
	});

	// RCZ-095: the column map is read by OWN key. An inherited key read off the
	// plain object was a function that matched no kind — the leaf emitted
	// `undefined` into the WHERE (a 42703 500), never the typed refusal.
	test('an INHERITED key (prototype name) is unmapped too — typed, never SQL', () => {
		for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
			expect(refusalOfSync(() => one(inherited, ['x'], '=')).code).toBe('engine.uncovered_scope');
		}
	});
});

// WC-2026-10-30-search-referenced-by-leaf: a pathless `referenced_by` leaf has no
// matrix_time_machine form. Before the refusal it fell into the pathless-leaf
// drop and the TM list WIDENED to every row; it must refuse, typed, on EVERY
// TM surface (the conformed bare list AND the locator/tipo surfaces that never
// conform sqo.filter).
describe('conformTmFilter — referenced_by leaf refused, never widened', () => {
	const leaf = { referenced_by: { section_tipo: ['test3'] } };

	test('conformer: bare, nested under $and/$or, beside a mapped clause', () => {
		for (const filter of [
			leaf,
			{ $and: [leaf] },
			{ $or: [{ $and: [leaf] }] },
			{ $and: [{ path: [{ section_tipo: 'dd15', component_tipo: 'dd1212' }], q: ['2'] }, leaf] },
		]) {
			expect(refusalOfSync(() => conformTmFilter(filter, { params: [] })).code).toBe(
				'engine.uncovered_scope',
			);
		}
	});

	test('tree assertion reaches the leaf; a leaf-free tree passes', () => {
		expect(refusalOfSync(() => assertNoTmReferencedBy({ $not: [{ $or: [leaf] }] })).code).toBe(
			'engine.uncovered_scope',
		);
		expect(() =>
			assertNoTmReferencedBy({ $and: [{ column_name: 'tipo', q: 'test3' }] }),
		).not.toThrow();
	});

	// Native: the dd15 / mode tm read door itself (refused before any SQL runs).
	const tmRqo = (sqo: Record<string, unknown>) =>
		({ action: 'count', sqo: { section_tipo: ['dd15'], mode: 'tm', ...sqo } }) as unknown as Rqo;

	test('dd15 bare list read carrying the leaf is refused', async () => {
		const refusal = await refusalOf(countTimeMachineData(tmRqo({ filter: { $and: [leaf] } })));
		expect(refusal.code).toBe('engine.uncovered_scope');
	});

	test('tipo-column record list and locator history surfaces refuse too', async () => {
		const tipoSurface = await refusalOf(
			countTimeMachineData(
				tmRqo({ filter: { $and: [{ column_name: 'tipo', q: 'test3' }, leaf] } }),
			),
		);
		expect(tipoSurface.code).toBe('engine.uncovered_scope');
		const locatorSurface = await refusalOf(
			countTimeMachineData(
				tmRqo({
					filter_by_locators: [{ section_tipo: 'test3', section_id: 1 }],
					filter: { $and: [leaf] },
				}),
			),
		);
		expect(locatorSurface.code).toBe('engine.uncovered_scope');
	});
});

describe('the int4 law on a TM history pin (RCX-180)', () => {
	const tmRqo = (sqo: Record<string, unknown>) =>
		({ action: 'count', sqo: { section_tipo: ['dd15'], mode: 'tm', ...sqo } }) as unknown as Rqo;

	test('a non-numeric or out-of-int4 pin matches no row — never a 22P02/22003 500', async () => {
		for (const section_id of ['abc', 99_999_999_999, '99999999999']) {
			expect(
				await countTimeMachineData(
					tmRqo({ filter_by_locators: [{ section_tipo: 'test3', section_id }] }),
				),
				String(section_id),
			).toBe(0);
		}
	});

	// CONTROL on a row THIS test owns: a valid pin counts exactly its row — an
	// implementation that refused every pin (0) is red here.
	test('CONTROL: a valid pin counts exactly the row it names', async () => {
		await assertTestDatabase('tm_filter.int4_control');
		const id = await createSectionRecord('test3', -1);
		try {
			await sql.unsafe(
				`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
				 VALUES ($1, 'test3', 'test52', 'lg-eng', now(), -1, '[{"id":1,"lang":"lg-eng","value":"x"}]'::jsonb)`,
				[id],
			);
			const [own] = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = 'test3' AND section_id = $1`,
				[id],
			)) as { n: number }[];
			expect(own?.n, 'FLOOR: the planted row').toBeGreaterThanOrEqual(1);
			const count = await countTimeMachineData(
				tmRqo({ filter_by_locators: [{ section_tipo: 'test3', section_id: id }] }),
			);
			expect(count).toBe(Number(own?.n));
		} finally {
			await cleanScratchRecord('test3', id);
			await sweepRecordActivityRows('test3', [id]);
		}
		expect(await countRecordActivityRows('test3', [id])).toBe(0);
	});
});
