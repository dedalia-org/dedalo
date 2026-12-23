/**
 * component_number OPEN-ENDED between ('5...' / '...5') — T1-35 neighbour.
 *
 * THE BUG THIS PINS: both sides of '...' went through the SEARCH-02 coercion,
 * so an EMPTY side became '0': '5...' built `>= 5 AND <= 0` (matches nothing),
 * '...5' built `>= 0 AND <= 5` (drops negative values) and '...' built
 * `>= 0 AND <= 0` (matches only zero).
 *
 * THE RULING (owner rulings sheet 2026-11-27, T1-35 nbr — apply the C41 rule
 * already used for section_id): an open range is an OPEN HALF-RANGE — the
 * typed bound is enforced, the absent side adds NO predicate; '...' with no
 * digits on either side is an EMPTY INPUT (classifier 'none', no clause).
 * A closed range keeps its single-element semantics and its exact SQL.
 * WC-2026-11-12-section-id-open-between, addenda 2026-11-27 and 2026-12-23: text that
 * is no number is REFUSED, on a side of a range too (it was compared as 0).
 *
 * The rows are Postgres's answer (the SQL is executed against an inline
 * VALUES table), not the spelling. Read-only; nothing is written.
 */

import { describe, expect, test } from 'bun:test';
import '../../src/core/components/registry.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	buildNumberFragment,
	classifyNumber,
} from '../../src/core/search/builders/builder_number.ts';
import type { BuilderContext } from '../../src/core/search/builders/types.ts';
import { asSqlTipo } from '../../src/core/search/identifier_gate.ts';
import { ParamsCollector } from '../../src/core/search/params.ts';

const ctx: BuilderContext = {
	alias: 'te3',
	column: 'number',
	tipo: asSqlTipo('test211', 'test context'),
	sectionTipo: 'test3',
	table: 'matrix_test',
	lang: 'lg-nolan',
	translatable: false,
	model: 'component_number',
};

/** k → the number column. k8 carries TWO values (1 and 20); k9 carries none. */
const ROWS: [string, string | null][] = [
	['k1', '[{"value":-1}]'],
	['k2', '[{"value":0}]'],
	['k3', '[{"value":3}]'],
	['k4', '[{"value":4.5}]'],
	['k5', '[{"value":5}]'],
	['k6', '[{"value":7}]'],
	['k7', '[{"value":12}]'],
	['k8', '[{"value":1},{"value":20}]'],
	['k9', null],
];

/** EXECUTE the leaf against the inline rows: Postgres decides which match. */
async function matching(q: unknown, qOperator: string | null = null): Promise<string[]> {
	const result = buildNumberFragment(q, qOperator, ctx);
	if (result === false) throw new Error('builder dropped the clause (returned false)');
	if (result.kind !== 'fragment') throw new Error(`unexpected ${JSON.stringify(result)}`);
	const collector = new ParamsCollector();
	const where = collector.substitute(result.sentence, result.tokenValues);
	const values = ROWS.map(
		([key, number]) =>
			`('${key}', ${number === null ? `'{}'::jsonb` : `'{"test211":${number}}'::jsonb`})`,
	).join(', ');
	const rows = (await sql.unsafe(
		`SELECT k FROM (VALUES ${values}) AS te3(k, number) WHERE ${where} ORDER BY k`,
		collector.toArray() as (string | number | null)[],
	)) as { k: string }[];
	return rows.map((row) => row.k);
}

describe('an open-ended number between keeps the bound that was typed (T1-35 nbr)', () => {
	test("'5...' = value ≥ 5: k5, k6, k7, k8 (was: nothing, '>= 5 AND <= 0')", async () => {
		expect(await matching('5...')).toEqual(['k5', 'k6', 'k7', 'k8']);
	});

	test("'...5' = value ≤ 5, negatives included (was: '>= 0' dropped -1)", async () => {
		expect(await matching('...5')).toEqual(['k1', 'k2', 'k3', 'k4', 'k5', 'k8']);
	});

	test("the q_operator '...' + q '5' form is the same open range as '...5'", async () => {
		expect(await matching('5', '...')).toEqual(['k1', 'k2', 'k3', 'k4', 'k5', 'k8']);
	});

	test("'-2...' = value ≥ -2: every row holding a value", async () => {
		expect(await matching('-2...')).toEqual(['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8']);
	});

	test("'4,5...' (decimal comma) = value ≥ 4.5", async () => {
		expect(await matching('4,5...')).toEqual(['k4', 'k5', 'k6', 'k7', 'k8']);
	});

	test("'...' and an empty q with '...' are an EMPTY input: 'none', no clause", () => {
		for (const [q, op] of [
			['...', null],
			[' ... ', null],
			['', '...'],
		] as const) {
			expect(classifyNumber(q, op)).toEqual({ kind: 'pos', op: 'none' });
			expect(buildNumberFragment(q, op, ctx)).toBe(false);
		}
		// control: one digit on either side is still a (half-)range
		expect(classifyNumber('...5', null).op).toBe('between');
		expect(classifyNumber('5...', null).op).toBe('between');
	});

	test("a closed range is ONE element in range: '2...15' does not match k8 [1, 20]", async () => {
		expect(await matching('2...15')).toEqual(['k3', 'k4', 'k5', 'k6', 'k7']);
	});

	test("the closed range '1...9' is byte-identical to the pre-change snapshot", async () => {
		const snapshot = (await Bun.file(
			new URL('../fixtures/builder_shallow_snapshot.json', import.meta.url),
		).json()) as Record<string, { result: unknown }>;
		const snapshotCtx: BuilderContext = { ...ctx, tipo: asSqlTipo('test52', 'test context') };
		// RCX-282 (WC-2026-12-06-search-row-identity-keys): the stored cast is total
		// and the iteration array-guarded — those two rewrites, nothing else.
		const totalShape = JSON.stringify(snapshot['number|null|1...9']?.result)
			.replaceAll(
				"(elem->>'value')::numeric",
				"(CASE WHEN jsonb_typeof(elem->'value') = 'number' THEN (elem->>'value')::numeric END)",
			)
			.replaceAll(
				"jsonb_array_elements(te3.number->'test52')",
				"jsonb_array_elements(CASE WHEN jsonb_typeof(te3.number->'test52') = 'array' THEN te3.number->'test52' ELSE '[]'::jsonb END)",
			);
		expect(JSON.stringify(buildNumberFragment('1...9', null, snapshotCtx))).toBe(totalShape);
		expect(await matching('1...9')).toEqual(['k3', 'k4', 'k5', 'k6', 'k8']);
	});

	test("'!=5...' = has a value AND no value ≥ 5: k1..k4 (k8 holds 20)", async () => {
		expect(classifyNumber('!=5...', null).kind).toBe('neq');
		expect(await matching('!=5...')).toEqual(['k1', 'k2', 'k3', 'k4']);
	});

	test("'!=...' (neq over an empty range) drops the clause", () => {
		expect(buildNumberFragment('!=...', null, ctx)).toBe(false);
	});

	test("'!=...' CLASSIFIES 'none' — the deep path drops it too, never keeps the has-half (U07 review)", () => {
		// The classifier is the ONE polarity source of both paths (conform.ts
		// CLASSIFIERS). A 'neq' here made the deep path push its has-half '*'
		// alone (twin false filtered): '!=...' became "has a value" there while
		// the shallow path dropped the leaf. section_id answers 'none' already.
		for (const [q, op] of [
			['!=...', null],
			['...', '!='],
		] as const) {
			expect(classifyNumber(q, op)).toEqual({ kind: 'pos', op: 'none' });
			expect(buildNumberFragment(q, op, ctx)).toBe(false);
		}
		// control: a bound on either side keeps the neq
		expect(classifyNumber('!=...5', null).kind).toBe('neq');
		expect(classifyNumber('!=5', null).kind).toBe('neq');
	});
});

describe('text on a number field is refused, never compared as 0 (owner decision 2026-12-23)', () => {
	test('every operator and every side of a range', () => {
		for (const [q, op] of [
			['abc', null],
			['abc', '='],
			['==abc', null],
			['>abc', null],
			['abc', '<='],
			['!=abc', null],
			['1.000,5', null],
			['1e5', null],
			['-', null],
			['abc...', null],
			['...abc', null],
			['5...abc', null],
			['!=abc...', null],
			['>1...9', null],
		] as const) {
			expect(() => buildNumberFragment(q, op, ctx), `${op} ${q}`).toThrow(
				expect.objectContaining({
					code: 'search.invalid_sqo',
					publicMessage: expect.stringContaining('A number field can only be searched by a number'),
				}),
			);
		}
	});
	test('controls: signs, spaces and a decimal comma are numbers; 0 is 0', async () => {
		expect(await matching('0')).toEqual(['k2']);
		expect(await matching('+7')).toEqual(['k6']);
		expect(await matching(' 1 2 ')).toEqual(['k7']);
		expect(await matching('4,5')).toEqual(['k4']);
	});
});

describe('a number q past Postgres’ numeric domain is refused typed, never bound (RCY-156)', () => {
	const fraction = (digits: number) => `0.${'1'.repeat(digits)}`;
	test('16 384 fractional digits (or 131 073 integer digits) → search.invalid_sqo, on every operator shape', () => {
		for (const q of [
			`=${fraction(16_384)}`,
			`>${fraction(16_384)}`,
			`1...${fraction(16_384)}`,
			`${fraction(16_384)}...`,
			`=${'9'.repeat(131_073)}`,
		]) {
			expect(() => buildNumberFragment(q, null, ctx), q.slice(0, 12)).toThrow(
				expect.objectContaining({ code: 'search.invalid_sqo' }),
			);
		}
	});
	test('AT the domain bound Postgres still compares it (control: the literal runs)', async () => {
		expect(await matching(`>${fraction(16_383)}`)).toEqual(['k3', 'k4', 'k5', 'k6', 'k7', 'k8']);
	});
});
