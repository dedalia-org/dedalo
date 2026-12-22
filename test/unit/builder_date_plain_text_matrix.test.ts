/**
 * P3-8 — the plain-text date grammar `[op][-]YYYY[-MM[-DD]]`, parsed explicitly.
 *
 * The old parser took the operator and the year's sign as ONE `\W{1,2}`
 * capture, so `>=-200` / `<=-200` (two-character operator + BCE sign) did not
 * match: the text was "not a date" and the clause was DROPPED silently — a BCE
 * filter answered with an unfiltered result.
 *
 * The matrix pins the three outcomes (no DB):
 *   - PARSED   — op, signed year, month, day;
 *   - DROPPED  — text that is no date and claims no date comparison (the
 *                picker's free text, RCZ-100 owner ruling — text operators such
 *                as `==2004`, operator-then-words such as `>5 items`, keystroke
 *                prefixes): `null` / builder `false`;
 *   - REFUSED  — text that claims a date comparison (an ordering operator
 *                `<` `>` `<=` `>=`, then only date characters) it cannot be:
 *                `search.invalid_sqo`, never dropped.
 */

import { describe, expect, test } from 'bun:test';
import { conformTmFilter } from '../../src/core/resolve/tm_filter.ts';
import { buildDateFragment, normalizeDateQ } from '../../src/core/search/builders/builder_date.ts';
import type { BuilderContext } from '../../src/core/search/builders/types.ts';
import { asSqlTipo } from '../../src/core/search/identifier_gate.ts';

type Parsed = { op: string; year: number; month: number | null; day: number | null };

const PARSED: Array<[string, Parsed]> = [
	['>=-200', { op: '>=', year: -200, month: null, day: null }],
	['<=-200', { op: '<=', year: -200, month: null, day: null }],
	['>-200', { op: '>', year: -200, month: null, day: null }],
	['<-200', { op: '<', year: -200, month: null, day: null }],
	['=-200', { op: '=', year: -200, month: null, day: null }],
	['-200', { op: '', year: -200, month: null, day: null }],
	['>= -200', { op: '>=', year: -200, month: null, day: null }],
	['  <= -44-03-15  ', { op: '<=', year: -44, month: 3, day: 15 }],
	['>=-200-06', { op: '>=', year: -200, month: 6, day: null }],
	['1936', { op: '', year: 1936, month: null, day: null }],
	['>=1936', { op: '>=', year: 1936, month: null, day: null }],
	['> 1936', { op: '>', year: 1936, month: null, day: null }],
	['<=2020-05', { op: '<=', year: 2020, month: 5, day: null }],
	['2020-05-03', { op: '', year: 2020, month: 5, day: 3 }],
	['25-3-1', { op: '', year: 25, month: 3, day: 1 }],
	['1936-', { op: '', year: 1936, month: null, day: null }],
	['>=1936-05-', { op: '>=', year: 1936, month: 5, day: null }],
	// keystroke prefixes: a lone '0' month/day is still being typed
	['>=1936-0', { op: '>=', year: 1936, month: null, day: null }],
	['1936-05-0', { op: '', year: 1936, month: 5, day: null }],
];

const DROPPED = [
	'roma',
	'#12',
	"'98",
	'(1936',
	'€5',
	'--200',
	'<b>',
	'>=',
	'2004-15-3', // an inventory number, not month 15
	'1936-1940',
	'2020-05-32',
	'1936x',
	'',
	// text operators aimed at the picker's text fields (builder_string)
	'==2004',
	'!=2004',
	'!!',
	'=>200',
	'!200',
	'<<-200',
	'>=--200',
	// operator then words: free text, not a date comparison
	'>5 items',
	'<10 cm',
	'>=1936x',
	'>=-200 BCE',
	// a day without a month (PHP nests the day in the month)
	'1936--05',
	'1936-0-5',
	// a bare '=' is the string builder's 'equal' (exact inventory number): no claim
	'=2004-15-3',
	'= 1936-00-00',
	'=1936-13',
];

const REFUSED = [
	'>=1936-13', // month out of range
	'<=1936-05-32', // day out of range
	'>=1936-00',
	'> 1936-00-00',
	'>=1936--05', // a day without a month
	'>=1936-1940', // a range is not one date
	'<-200-13',
];

describe('P3-8 — normalizeDateQ plain-text matrix', () => {
	for (const [text, expected] of PARSED) {
		test(`parsed: ${JSON.stringify(text)}`, () => {
			expect(normalizeDateQ(text)).toMatchObject(expected);
		});
	}
	for (const text of DROPPED) {
		test(`not a date, dropped: ${JSON.stringify(text)}`, () => {
			expect(normalizeDateQ(text)).toBeNull();
		});
	}
	for (const text of REFUSED) {
		test(`claimed comparison refused: ${JSON.stringify(text)}`, () => {
			expect(() => normalizeDateQ(text)).toThrow(
				expect.objectContaining({ code: 'search.invalid_sqo' }),
			);
		});
	}
});

describe('P3-8 — the builder keeps a BCE comparison (never drops it)', () => {
	const ordinary = (): BuilderContext => ({
		alias: 'te3',
		column: 'date',
		tipo: asSqlTipo('test145', 'test context'),
		sectionTipo: 'test3',
		table: 'matrix_test',
		lang: 'lg-nolan',
		translatable: false,
		model: 'component_date',
		dateMode: 'date',
	});

	test('">=-200" renders a predicate at the start of 200 BCE', () => {
		const ge = buildDateFragment(['>=-200'], '', ordinary());
		expect(ge).not.toBe(false);
		// the bound is the same one `{start:{year:-200}}` with q_operator '>=' renders
		expect(ge).toEqual(buildDateFragment([{ start: { year: -200 } }], '>=', ordinary()));
	});

	test('"<=-200" renders the same predicate as the structured value', () => {
		const le = buildDateFragment(['<=-200'], '', ordinary());
		expect(le).not.toBe(false);
		expect(le).toEqual(buildDateFragment([{ start: { year: -200 } }], '<=', ordinary()));
	});

	test('a claimed comparison that cannot be parsed refuses through the builder too', () => {
		expect(() => buildDateFragment(['>=1936-13'], '', ordinary())).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	test('picker free text still drops (RCZ-100) — text operators and words included', () => {
		for (const text of ['#12', '==2004', '!=2004', '=2004-15-3', '>5 items']) {
			expect(buildDateFragment([text], '', ordinary())).toBe(false);
		}
	});
});

describe('P3-8 — the Time Machine "When" filter reads the same grammar (tm_filter emitDate)', () => {
	/** One dd559 leaf through the TM conformer: {sql, params}. */
	function when(q: string) {
		const params: unknown[] = [];
		const sql = conformTmFilter(
			{ path: [{ section_tipo: 'dd15', component_tipo: 'dd559' }], q: [q], q_operator: '' },
			{ params },
		);
		return { sql, params };
	}

	test('">=2024-05" filters from May 2024 on', () => {
		expect(when('>=2024-05')).toEqual({ sql: '"timestamp" >= $1::date', params: ['2024-05-01'] });
	});

	test('a claimed comparison it cannot be refuses (was dropped)', () => {
		expect(() => when('>=2024-13')).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	test('text that is no date drops the clause', () => {
		expect(when('==2024').sql).toBeNull();
		expect(when('2024-15-3').sql).toBeNull();
	});
});
