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
 *  7. a lang-sliced append with the lookup PRODUCTION binds (mergeAppendForSave +
 *     siblingIdsByPosition): N new values onto N stored ones, other-language or
 *     same-language, cost N (RDA-864: one scan of the stored items per value).
 *  8. text_paragraphs: ParagraphPresence answers exactly `text.includes`, and N
 *     paragraphs cost N onto nothing, onto a long stored text, and as fragments
 *     of several paragraphs that all begin alike (RDA-863).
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
	literalEqualityFamilyOf,
	literalKey,
	mergeAppend,
	type RelationAppendValidator,
	resolveAppendedIdMap,
} from '../../src/core/section/record/append_merge.ts';
import { ParagraphPresence } from '../../src/core/section/record/paragraph_presence.ts';
import {
	type AppendSaveContext,
	mergeAppendForSave,
} from '../../src/core/section/record/save_append.ts';
import { __test } from '../../src/core/section/record/save_component.ts';
import {
	type DuplicateIds,
	SharedIdAgreement,
	StoredLiteralIndex,
} from '../../src/core/section/record/stored_literal_index.ts';
import { assertLinear, assertLinearAsync } from '../helpers/linear_timing.ts';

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

// ── the executor's pre-pass: shared ids against the stored slot (G2-R7-tools-servers-1) ──

test('4. the stored index answers EXACTLY the merge equality, per language', () => {
	let hits = 0;
	for (const family of ['string', 'number', 'date', 'iri'] as const) {
		const items = itemsOf(family);
		// with and without the keyless items (the exact-scan fallback)
		for (const pool of [items, items.filter((item) => literalKey(family, item) !== null)]) {
			const stored = pool.map((item, at) => ({
				...item,
				lang: at % 2 === 0 ? 'lg-spa' : 'lg-eng',
				id: at % 7 === 6 ? undefined : at + 1, // some id-less
			}));
			const index = new StoredLiteralIndex(stored, family);
			for (const raw of items) {
				for (const lang of ['lg-spa', 'lg-eng', 'lg-fra']) {
					const expected = literalDuplicateIds(stored, raw, family, lang).map(String);
					expect([family, raw, lang, [...index.duplicatesOf(raw, lang).keys()]]).toEqual([
						family,
						raw,
						lang,
						expected,
					]);
					hits += expected.length;
				}
			}
		}
	}
	expect(hits).toBeGreaterThan(100); // FLOOR: matches were compared, not only misses
});

test('5. the agreed id is the first the languages share, free where the entry is new', () => {
	/** The rule as a scan: the executor's former code. */
	const oracle = (stored: AppendItem[], matches: Map<string, string[]>): string | undefined =>
		[...new Set([...matches.values()].flat())].find((candidate) =>
			[...matches].every(([lang, ids]) =>
				ids.length > 0
					? ids.includes(candidate)
					: !stored.some((item) => item.lang === lang && String(item.id) === candidate),
			),
		);
	const LANGS = ['lg-spa', 'lg-eng', 'lg-fra'];
	let seed = 7;
	const next = (below: number): number => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return Math.floor((seed / 2147483648) * below);
	};
	const seen = { agreed: 0, none: 0 };
	for (let round = 0; round < 300; round++) {
		const stored = Array.from({ length: 12 }, () => ({
			id: 1 + next(6),
			lang: LANGS[next(3)] as string,
			value: `v${next(3)}`,
		}));
		const index = new StoredLiteralIndex(stored, 'string');
		const agreement = new SharedIdAgreement(index);
		for (let ask = 0; ask < 6; ask++) {
			const entries = LANGS.map((lang) => [lang, { value: `v${next(4)}` }] as const);
			const matches = new Map<string, DuplicateIds>(
				entries.map(([lang, raw]) => [lang, index.duplicatesOf(raw, lang)]),
			);
			const agreed = agreement.agree(matches);
			expect(agreed).toBe(
				oracle(stored, new Map([...matches].map(([lang, ids]) => [lang, [...ids.keys()]]))),
			);
			seen[agreed === undefined ? 'none' : 'agreed']++;
		}
	}
	expect(Math.min(seen.agreed, seen.none)).toBeGreaterThan(50); // FLOOR: both answers met
});

test('6. N entries against N stored items cost N, distinct or all alike', () => {
	const shapes = {
		distinct: (i: number) => `v${i}`,
		alike: () => 'same',
	};
	for (const [name, valueAt] of Object.entries(shapes)) {
		assertLinear(
			`shared ids, ${name} values`,
			(n) =>
				Array.from({ length: n }, (_, i) => ({ id: i + 1, lang: 'lg-spa', value: valueAt(i) })),
			(stored) => {
				const index = new StoredLiteralIndex(stored, 'string');
				const agreement = new SharedIdAgreement(index);
				for (const item of stored) {
					// spa a duplicate, eng new
					const matches = new Map([
						['lg-spa', index.duplicatesOf(item, 'lg-spa')],
						['lg-eng', index.duplicatesOf(item, 'lg-eng')],
					]);
					if (agreement.agree(matches) === undefined) throw new Error('no agreed id');
				}
			},
			500,
			20_000,
		);
	}
}, 60_000);

/** The append merge as a save runs it: the production sibling-id lookup bound. */
function mergeAsSaved(stored: unknown[], incoming: unknown[]) {
	return mergeAppendForSave(
		{
			request: { componentTipo: TIPO, appendImport: true },
			model: 'component_input_text',
			column: 'string',
			lang: 'lg-eng',
			langSliced: true,
			resolveSiblingId: __test.siblingIdsByPosition,
		} as unknown as AppendSaveContext,
		stored,
		incoming,
		{
			getImportAppendPolicy: () => 'items',
			mergeAppend,
			literalEqualityFamilyOf,
			validateRelationAppendVerdicts: async () => [],
		},
	);
}

test('7. a translation appended with the production sibling lookup costs N', async () => {
	const values = (n: number, lang: string, prefix = 'v') =>
		Array.from({ length: n }, (_, i) => ({ id: i + 1, lang, value: `${prefix}${i}` }));
	const translated = await mergeAsSaved(values(3, 'lg-spa'), [{ value: 'a' }, { value: 'b' }]);
	expect(translated.items.slice(3)).toEqual([
		{ id: 1, lang: 'lg-eng', value: 'a' },
		{ id: 2, lang: 'lg-eng', value: 'b' },
	]);
	for (const lang of ['lg-spa', 'lg-eng']) {
		await assertLinearAsync(
			`append onto ${lang} items`,
			async (n) => {
				const result = await mergeAsSaved(values(n, lang), values(n, 'lg-eng', 'new'));
				if (result.items.length !== 2 * n) throw new Error('values lost');
			},
			500,
			40_000,
		);
	}
}, 60_000);

test('8. paragraph presence IS text.includes, piece boundaries included', () => {
	const PIECES = [
		'<p>a</p>',
		'<p>b</p>',
		'<p class="x">a</p>',
		'loose',
		'<P>a</P>',
		'<p></p>',
		'</p>',
	];
	let seed = 11;
	const next = (below: number): number => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return Math.floor((seed / 2147483648) * below);
	};
	const pieces = (count: number) =>
		Array.from({ length: count }, () => PIECES[next(PIECES.length)] as string).join('');
	const seen = { held: 0, absent: 0 };
	for (let round = 0; round < 500; round++) {
		const fragments = Array.from({ length: 6 }, () => `<p>${pieces(next(3))}</p>`);
		let text = pieces(next(12));
		const presence = new ParagraphPresence(fragments);
		presence.extend(text);
		for (const fragment of fragments) {
			const held = text.includes(fragment);
			expect([text, fragment, presence.holds(fragment)]).toEqual([text, fragment, held]);
			seen[held ? 'held' : 'absent']++;
			if (held) continue;
			presence.extend(fragment);
			text += fragment;
		}
	}
	expect(Math.min(seen.held, seen.absent)).toBeGreaterThan(200); // FLOOR: both answers met
});

test('8b. N paragraphs appended to a text field cost N', async () => {
	const paragraphs = (n: number, prefix: string) =>
		Array.from({ length: n }, (_, i) => `<p>${prefix}${i}</p>`);
	const shapes: Record<string, (n: number) => { stored: unknown[]; incoming: string[] }> = {
		'onto nothing': (n) => ({ stored: [], incoming: paragraphs(n, 'v') }),
		'onto a long stored text': (n) => ({
			stored: [{ id: 1, lang: 'lg-spa', value: paragraphs(n, 's').join('') }],
			incoming: paragraphs(n, 'v'),
		}),
		'beside many other-language items': (n) => ({
			stored: Array.from({ length: n }, (_, i) => ({ id: i + 1, lang: 'lg-eng', value: 'x' })),
			incoming: paragraphs(n, 'v'),
		}),
		'fragments that begin alike': (n) => ({
			stored: [],
			incoming: paragraphs(n, 'v').map((last) => `<p>same</p><p>same</p>${last}`),
		}),
	};
	for (const [name, shapeOf] of Object.entries(shapes)) {
		await assertLinearAsync(
			`paragraphs ${name}`,
			async (n) => {
				const { stored, incoming } = shapeOf(n);
				const result = await mergeAppend(
					input({
						policy: 'text_paragraphs',
						langSliced: true,
						stored,
						incoming: incoming.map((value) => ({ value })),
					}),
				);
				const text = String((result.items.at(-1) as AppendItem).value);
				if (!text.endsWith(incoming.join(''))) throw new Error('paragraphs lost');
			},
			500,
			40_000,
		);
	}
}, 60_000);
