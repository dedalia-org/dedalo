/**
 * THE CSV APPEND MERGE IS LINEAR (Z1 sweep of the RCZ-004 class: a per-element
 * copy + scan of `stored + accepted`).
 *
 * The relation append called the length-1 insert law once per incoming
 * locator, handing it `[...stored, ...accepted]` — a copy and a full index
 * rebuild per element, O(m·(s+m)); the literal append scanned
 * `[...scope, ...accepted]` per incoming value; a duplicate's target asked
 * `accepted.includes`; a sibling id asked the pre-allocated list per item. Now:
 * ONE batch call of the law (relations/save.ts validateRelationAppendVerdicts —
 * the RCZ-004 batch door, its indexes built once), a keyed literal index, Set
 * membership.
 *
 * Legs (pure):
 *  1. relation: ONE validator call for the whole import, handed the stored
 *     slot as is and every object entry in order (non-objects never judged).
 *  2. the literal key IS each family's equality: literalKey(a) === literalKey(b)
 *     exactly when the merge's own equality (literalDuplicateIds) says equal,
 *     over a corpus of tricky values; a non-exact item (an iri that is an
 *     array) has no key and the merge still finds its equal (exact scan).
 *  3. 20,000 values appended onto 20,000 stored, 10,000 of them duplicates,
 *     finish far under the quadratic scan (~4·10^8 comparisons) — bounded,
 *     generous.
 *
 * Mutants (each red, then reverted): the merge calling the law per element → 1
 * red; the number key without the numeric branch → 2 red; LiteralIndex
 * ignoring an inexact item (no fallback) → 2b red; the index keeping the LAST
 * item of a key → 3 red (duplicate maps to the wrong id).
 */

import { expect, test } from 'bun:test';
import {
	type AppendItem,
	type AppendMergeInput,
	type LiteralEqualityFamily,
	literalDuplicateIds,
	literalKey,
	mergeAppend,
	type RelationAppendValidator,
	resolveAppendedIdMap,
} from '../../src/core/section/record/append_merge.ts';

const TIPO = 'test52';

function input(overrides: Partial<AppendMergeInput>): AppendMergeInput {
	return {
		policy: 'items',
		family: 'string',
		stored: [],
		incoming: [],
		lang: 'lg-spa',
		langSliced: false,
		componentTipo: TIPO,
		...overrides,
	};
}

test('1. the relation law is called ONCE for the whole import', async () => {
	const stored = Array.from({ length: 5000 }, (_, i) => ({
		id: i + 1,
		type: 'dd151',
		section_id: i + 1,
		section_tipo: 'test3',
	}));
	const incoming: unknown[] = Array.from({ length: 5000 }, (_, i) => ({
		id: 90_000 + i,
		section_id: 2500 + i,
		section_tipo: 'test3',
		paginated_key: i,
	}));
	incoming.splice(10, 0, 'scalar');
	const calls: { raws: readonly AppendItem[]; stored: readonly unknown[] }[] = [];
	const law: RelationAppendValidator = async (raws, storedItems) => {
		calls.push({ raws, stored: storedItems });
		const present = new Set(storedItems.map((item) => (item as AppendItem).section_id));
		return raws.map((raw) => {
			if (present.has(raw.section_id)) {
				return { value: null, code: 'duplicate', duplicateOf: stored[Number(raw.section_id) - 1] };
			}
			present.add(raw.section_id);
			return { value: { ...raw, type: 'dd151' } };
		});
	};
	const result = await mergeAppend(
		input({ family: 'relation', stored, incoming, validateRelation: law }),
	);
	expect(calls.length).toBe(1);
	expect(calls[0]?.stored).toBe(stored);
	expect(calls[0]?.raws.length).toBe(5000);
	expect(calls[0]?.raws[0]).toEqual({ section_id: 2500, section_tipo: 'test3' });
	expect(result.items.length).toBe(5000 + 2499);
	expect(result.skipped.filter((skip) => skip.reason === 'duplicate').length).toBe(2501);
	expect(result.skipped.filter((skip) => skip.reason === 'dropped')).toEqual([
		{ index: 10, reason: 'dropped' },
	]);
	expect(resolveAppendedIdMap(result.idMapPlan.slice(0, 3)).get('90000')).toBe(2500);
});

const VALUES: unknown[] = [
	5,
	'5',
	' 5',
	'5.0',
	'05',
	5.5,
	0,
	-0,
	'0',
	'',
	' ',
	null,
	undefined,
	'abc',
	'ABC',
	true,
	'true',
	[1],
	['1'],
	{ a: 1 },
	{ a: '1' },
	Number.NaN,
	'NaN',
	'1e3',
	1000,
];

function itemsOf(family: LiteralEqualityFamily): AppendItem[] {
	switch (family) {
		case 'iri': {
			const out: AppendItem[] = [];
			for (const iri of ['http://a', 'http://b', '', null, undefined, 5, '5', [], ['']]) {
				for (const title of ['x', 'y', '', null, undefined, 5, '5']) out.push({ iri, title });
			}
			return out;
		}
		case 'date':
			return [
				{ start: { year: 2000, time: 1 } },
				{ start: { year: 2000, time: 2 } },
				{ start: { year: 2001 } },
				{ period: { year: 3 } },
				{ period: { year: 4 } },
				{ start: { year: 2000 }, end: { year: 2001 } },
				{ start: { year: 2000 }, lang: 'lg-eng', id: 4 },
				{},
			];
		default:
			return VALUES.map((value) => ({ value }));
	}
}

test('2. the literal key IS each family equality; a keyless item still finds its equal', () => {
	let equalPairs = 0;
	for (const family of ['string', 'number', 'date', 'iri'] as const) {
		const items = itemsOf(family);
		for (const a of items) {
			for (const b of items) {
				const equal = literalDuplicateIds([{ ...a, lang: 'x', id: 1 }], b, family, 'x').length > 0;
				const keyA = literalKey(family, a);
				const keyB = literalKey(family, b);
				if (keyA === null || keyB === null) continue;
				expect([family, a, b, keyA === keyB]).toEqual([family, a, b, equal]);
				if (equal) equalPairs++;
			}
		}
	}
	expect(equalPairs).toBeGreaterThan(200);
	// an array iri (stringifies to '') equals EVERY blank iri whatever its title
	expect(literalKey('iri', { iri: [] })).toBeNull();
});

test('2b. the merge finds the equal of a keyless item (exact fallback)', async () => {
	const stored = [{ id: 1, iri: '', title: 'x' }];
	const result = await mergeAppend(
		input({ family: 'iri', stored, incoming: [{ id: 9, iri: [], title: 'other' }] }),
	);
	expect(result.skipped).toEqual([{ index: 0, reason: 'duplicate' }]);
	expect(resolveAppendedIdMap(result.idMapPlan).get('9')).toBe(1);
});

test('3. 20,000 values onto 20,000 stored stay far under the quadratic scan', async () => {
	const stored = Array.from({ length: 20_000 }, (_, i) => ({ id: i + 1, value: `v${i}` }));
	// first copy of each stored value is stored id i+1; plant a SECOND stored copy of v0
	stored.push({ id: 99_999, value: 'v0' });
	const incoming = Array.from({ length: 20_000 }, (_, i) => ({
		id: 50_000 + i,
		value: `v${i + 10_000}`,
	}));
	incoming.push({ id: 49_999, value: 'v0' });
	const started = performance.now();
	const result = await mergeAppend(input({ family: 'string', stored, incoming }));
	expect(performance.now() - started).toBeLessThan(1500);
	expect(result.items.length).toBe(20_001 + 10_000);
	expect(result.skipped.length).toBe(10_001);
	for (const item of result.items.slice(20_001)) (item as AppendItem).id = 0.5; // allocation stand-in
	const map = resolveAppendedIdMap(result.idMapPlan);
	expect(map.get('49999')).toBe(1); // the FIRST stored equal, never the later copy
	expect(map.get('50000')).toBe(10_001);
});
