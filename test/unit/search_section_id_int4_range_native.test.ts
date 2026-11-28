/**
 * component_section_id search leaf: a bound BEYOND int4 — RCD-38.
 *
 * THE BUG THIS PINS: the leaf is digits-only but had no magnitude cap, and
 * every bound is bound as `$n::integer` against `section_id::integer`. A q
 * like '5...99999999999' (or '=99999999999', or '1,99999999999') made
 * Postgres abort the WHOLE search with 22003 "value out of range for type
 * integer" → an internal 500, and a session-saved SQO kept failing every list
 * load.
 *
 * THE RULE: a matrix section_id is int4 (INT4_MAX, concepts/section_id.ts), so
 * a bound past it is answered EXACTLY, never cast: '=' / '>' / '>=' beyond the
 * range match no id; '<' / '<=' / '!=' beyond it match every id; a range side
 * past it follows the same rule; out-of-range members of a ',' sequence match
 * nothing (an all-out-of-range sequence matches no row — the clause is NEVER
 * dropped, a dropped leaf would widen to the whole section).
 *
 * The rows are Postgres's answer (the SQL is executed against an inline
 * VALUES table), not the spelling. Read-only; nothing is written.
 */

import { describe, expect, test } from 'bun:test';
import '../../src/core/components/registry.ts';
import { INT4_MAX } from '../../src/core/concepts/section_id.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { buildSectionIdFragment } from '../../src/core/search/builders/builder_section_id.ts';
import type { BuilderContext, BuilderResult } from '../../src/core/search/builders/types.ts';
import { asSqlTipo } from '../../src/core/search/identifier_gate.ts';
import { ParamsCollector } from '../../src/core/search/params.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const ctx: BuilderContext = {
	alias: 'te3',
	column: 'section_id',
	tipo: asSqlTipo('test102', 'test context'),
	sectionTipo: 'test3',
	table: 'matrix_test',
	lang: 'lg-nolan',
	translatable: false,
	model: 'component_section_id',
};

function render(result: BuilderResult, collector: ParamsCollector): string {
	if (result === false) throw new Error('builder dropped the clause (returned false)');
	if (result.kind === 'fragment') return collector.substitute(result.sentence, result.tokenValues);
	if (result.kind === 'compound' && result.op === '$and') {
		return result.items.map((child) => `(${render(child, collector)})`).join(' AND ');
	}
	throw new Error(`unexpected builder result ${JSON.stringify(result)}`);
}

const ROW_IDS = [-1, 0, 5, INT4_MAX - 1, INT4_MAX];
const ALL = [...ROW_IDS];
const BIG = '99999999999'; // 11 digits
const EDGE = String(INT4_MAX + 1); // 10 digits, one past

async function matchingIds(q: unknown, qOperator: string | null = null): Promise<number[]> {
	const collector = new ParamsCollector();
	const where = render(buildSectionIdFragment(q, qOperator, ctx), collector);
	const values = ROW_IDS.map((id) => `(${id})`).join(', ');
	const rows = (await sql.unsafe(
		`SELECT section_id AS k FROM (VALUES ${values}) AS te3(section_id) WHERE ${where} ORDER BY k`,
		collector.toArray() as (string | number | null)[],
	)) as { k: number }[];
	return rows.map((row) => row.k);
}

describe('a section_id bound beyond int4 is answered, never cast (RCD-38)', () => {
	const cases: [string, string | null, number[]][] = [
		[BIG, null, []],
		[`=${BIG}`, null, []],
		[`>${BIG}`, null, []],
		[`>=${BIG}`, null, []],
		[`<${BIG}`, null, ALL],
		[`<=${BIG}`, null, ALL],
		[`!=${BIG}`, null, ALL],
		[BIG, '>=', []],
		[BIG, '<', ALL],
		[`5...${BIG}`, null, [5, INT4_MAX - 1, INT4_MAX]],
		[`...${BIG}`, null, ALL],
		[`${BIG}...`, null, []],
		[`${BIG}...5`, null, []],
		[`5,${BIG}`, null, [5]],
		[`${BIG},${EDGE}`, null, []],
		// the edge: exactly INT4_MAX is in range, one past is not
		[EDGE, null, []],
		[`>=${EDGE}`, null, []],
		[`<${EDGE}`, null, ALL],
		[`<=${EDGE}`, null, ALL],
		[`>${INT4_MAX}`, null, []],
		[`>=${INT4_MAX}`, null, [INT4_MAX]],
		[`<${INT4_MAX}`, null, [-1, 0, 5, INT4_MAX - 1]],
		[`${INT4_MAX}`, null, [INT4_MAX]],
		[`!=${INT4_MAX}`, null, [-1, 0, 5, INT4_MAX - 1]],
		[`${INT4_MAX - 1}...${EDGE}`, null, [INT4_MAX - 1, INT4_MAX]],
		// leading zeros are magnitude-neutral (int4in accepts them)
		[`000${INT4_MAX}`, null, [INT4_MAX]],
		[`0000000000005,${BIG}`, null, [5]],
		[`<=000${INT4_MAX - 1}`, null, [-1, 0, 5, INT4_MAX - 1]],
	];
	for (const [q, qOperator, expected] of cases) {
		test(`${qOperator ?? ''}${q} → ${JSON.stringify(expected)}`, async () => {
			expect(await matchingIds(q, qOperator)).toEqual(expected);
		});
	}

	test('a megabyte of digits is answered fast (no BigInt/regex blow-up)', async () => {
		const huge = '9'.repeat(1_000_000);
		const started = performance.now();
		expect(await matchingIds(huge)).toEqual([]);
		// Floor for the `[]` above: the same reader over the same rows answers non-empty.
		const below = await matchingIds(`<${huge}`);
		expect(below.length).toBeGreaterThan(0);
		expect(below).toEqual(ALL);
		expect(performance.now() - started).toBeLessThan(2000);
	});

	test("the full pipeline executes '5...99999999999' (test3 / test102)", async () => {
		const built = await buildSearchSql({
			section_tipo: ['test3'],
			limit: 20,
			filter: {
				$and: [{ q: `5...${BIG}`, path: [{ section_tipo: 'test3', component_tipo: 'test102' }] }],
			},
		} as never);
		const rows = (await sql.unsafe(
			built.sql.replace(/;$/, ''),
			built.params as (string | number | null)[],
		)) as unknown[];
		expect(Array.isArray(rows)).toBe(true);
	});
});
