/**
 * builder_json unit gate (no DB) — component_json was UNSEARCHABLE before
 * 2026-07-17 (conform threw "declares no searchBuilder family"), so Activity's
 * Data (dd551) column and every JSON component could not be searched. Locks the
 * jsonpath envelope + operator grammar (contains/exact/not-contains/empty/
 * wildcard) over the tipo-keyed `misc` column, matching PHP search_component_json
 * but keeping the query value a BOUND param (never embedded in the jsonpath).
 */

import { describe, expect, test } from 'bun:test';
import { buildJsonFragment } from '../../src/core/search/builders/builder_json.ts';
import type { BuilderContext } from '../../src/core/search/builders/types.ts';
import { asSqlTipo } from '../../src/core/search/identifier_gate.ts';

function ctx(overrides: Partial<BuilderContext> = {}): BuilderContext {
	return {
		alias: 'dd542',
		column: 'misc',
		tipo: asSqlTipo('dd551', 'test context'),
		sectionTipo: 'dd542',
		table: 'matrix_activity',
		lang: 'lg-nolan',
		translatable: false,
		model: 'component_json',
		...overrides,
	};
}

describe('builder_json', () => {
	test('default → contains (accent/case-insensitive regex, value bound)', () => {
		const result = buildJsonFragment(['list'], '', ctx());
		expect(result).toMatchObject({
			kind: 'fragment',
			tokenValues: { _Q1_: 'list' },
		});
		expect((result as { sentence: string }).sentence).toContain(
			"jsonb_path_query(dd542.misc, '$.dd551[*]')",
		);
		// DATA-34 (2026-09-05): the operand is made literal IN SQL, on the far
		// side of f_unaccent — unaccent expands characters INTO metacharacters,
		// so an escape applied before it escapes nothing.
		expect((result as { sentence: string }).sentence).toContain(
			"f_unaccent(elem->>'value') ~* f_regex_literal(f_unaccent(_Q1_))",
		);
	});

	test("'!*' empty is the exact negation of '*' not-empty", () => {
		const { sentence } = buildJsonFragment(null, '*', ctx()) as { sentence: string };
		expect(sentence).toStartWith('EXISTS (');
		expect(buildJsonFragment(null, '!*', ctx())).toMatchObject({
			sentence: `(dd542.misc IS NULL OR NOT ${sentence})`,
		});
	});

	test("'==' exact, '!=' and '-' not-contains", () => {
		expect(buildJsonFragment(['List'], '==', ctx())).toMatchObject({
			tokenValues: { _Q1_: 'List' },
		});
		const ne = buildJsonFragment(['list'], '!=', ctx()) as { sentence: string };
		expect(ne.sentence).toContain('NOT EXISTS');
		const minus = buildJsonFragment(['list'], '-', ctx()) as { sentence: string };
		expect(minus.sentence).toContain('NOT EXISTS');
	});

	test('wildcard anchoring: begins-with vs ends-with', () => {
		const begins = buildJsonFragment(['list*'], '', ctx()) as { sentence: string };
		expect(begins.sentence).toContain("~* ('^' || f_regex_literal(f_unaccent(_Q1_)))");
		const ends = buildJsonFragment(['*list'], '', ctx()) as { sentence: string };
		expect(ends.sentence).toContain("~* (f_regex_literal(f_unaccent(_Q1_)) || '$')");
	});

	test('absent q with no operator drops the clause', () => {
		expect(buildJsonFragment(null, '', ctx())).toBe(false);
		expect(buildJsonFragment([''], '', ctx())).toBe(false);
	});
});
