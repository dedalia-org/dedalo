/**
 * P3-9 — the section_map scope chain skips a key declared EMPTY.
 *
 * `getSectionMapValue(section, scope, key)` walks the requested scope, then
 * SCOPE_FALLBACK (main → thesaurus → relation_list). A scope that declares
 * the key with `null`, `''` or `[]` names nothing, so the walk must go on to
 * the next scope. Before the fix the requested scope's empty value was
 * returned as "found" and the fallback chain never ran.
 *
 * Pure: the walk is `resolveSectionMapValue(map, scope, key)`, the same
 * function `getSectionMapValue` delegates to after reading the map.
 */

import { describe, expect, test } from 'bun:test';
import {
	namesSectionMapValue,
	resolveSectionMapValue,
} from '../../src/core/ontology/section_map.ts';

describe('namesSectionMapValue', () => {
	test.each([
		[undefined, false],
		[null, false],
		['', false],
		[[], false],
		['test16', true],
		[['test16'], true],
		[false, true],
		[0, true],
	] as const)('%p → %p', (value, expected) => {
		expect(namesSectionMapValue(value)).toBe(expected);
	});
});

describe('resolveSectionMapValue — fallback past empty declarations', () => {
	const cases: Array<{
		name: string;
		map: Record<string, unknown>;
		scope: string;
		key: string;
		expected: unknown;
	}> = [
		{
			name: 'requested scope names the key → its value',
			map: { thesaurus: { term: 'test16' }, main: { term: 'test99' } },
			scope: 'thesaurus',
			key: 'term',
			expected: 'test16',
		},
		{
			name: 'requested scope declares null → main answers',
			map: { thesaurus: { term: null }, main: { term: 'test16' } },
			scope: 'thesaurus',
			key: 'term',
			expected: 'test16',
		},
		{
			name: "requested scope declares '' → main answers",
			map: { thesaurus: { term: '' }, main: { term: 'test16' } },
			scope: 'thesaurus',
			key: 'term',
			expected: 'test16',
		},
		{
			name: 'requested scope declares [] → main answers',
			map: { thesaurus: { term: [] }, main: { term: ['test16', 'test17'] } },
			scope: 'thesaurus',
			key: 'term',
			expected: ['test16', 'test17'],
		},
		{
			name: 'a FALLBACK scope declaring null is skipped too',
			map: { main: { term: null }, thesaurus: { term: '' }, relation_list: { term: 'test16' } },
			scope: 'test_scope',
			key: 'term',
			expected: 'test16',
		},
		{
			name: 'requested scope lacks the key → fallback (unchanged)',
			map: { thesaurus: { parent: 'test48' }, main: { term: 'test16' } },
			scope: 'thesaurus',
			key: 'term',
			expected: 'test16',
		},
		{
			name: 'false is a value, not an absence (is_indexable)',
			map: { thesaurus: { is_indexable: false }, main: { is_indexable: 'test20' } },
			scope: 'thesaurus',
			key: 'is_indexable',
			expected: false,
		},
		{
			name: 'every scope empty → null',
			map: { thesaurus: { term: null }, main: { term: '' }, relation_list: { term: [] } },
			scope: 'thesaurus',
			key: 'term',
			expected: null,
		},
		{
			name: 'scope node is not an object → skipped',
			map: { thesaurus: 'test16', main: null, relation_list: { term: 'test17' } },
			scope: 'thesaurus',
			key: 'term',
			expected: 'test17',
		},
		{
			name: 'key absent everywhere → null',
			map: { main: { parent: 'test48' } },
			scope: 'main',
			key: 'term',
			expected: null,
		},
	];
	for (const c of cases) {
		test(c.name, () => {
			expect(resolveSectionMapValue(c.map, c.scope, c.key)).toEqual(c.expected);
		});
	}
});
