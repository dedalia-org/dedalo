/**
 * SEARCH INPUT BOUNDS — the G2 class at the search door (RCX-022/023/024/044).
 *
 *  - TYPED CAP: a filter leaf's `q` is bounded at the wire (rqo schema →
 *    `request.invalid_rqo`) and at sanitize for every other client SQO
 *    (`search.invalid_sqo`) — SCALAR_BOUNDS.searchQ / searchQBytes.
 *  - TOKEN CAP: one q_split leaf fans out to at most MAX_SEARCH_TERMS tokens;
 *    past it the leaf is REFUSED (`search.invalid_sqo`), never truncated.
 *  - LINEAR: splitSearchWords, the number `!=` classifier and the match trim
 *    scale at most linearly on their adversarial inputs (N vs 4N), and the
 *    rewritten scanners give the SAME answer as the retired regexes (a seeded
 *    differential over a hostile alphabet).
 */

import { describe, expect, test } from 'bun:test';
import { MATCH_TRIM_PATTERN, trimMatchText } from '../../src/core/concepts/match_text.ts';
import { rqoSchema } from '../../src/core/concepts/rqo.ts';
import { SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import { __test as searchTerms } from '../../src/core/concepts/search_terms.ts';
import {
	sanitizeClientReferencedBySource,
	sanitizeClientSqo,
	sqoSchema,
} from '../../src/core/concepts/sqo.ts';
import {
	buildNumberFragment,
	classifyNumber,
	NUMERIC_INTEGER_DIGITS,
} from '../../src/core/search/builders/builder_number.ts';
import { MAX_SEARCH_TERMS, splitLeafUnits } from '../../src/core/search/builders/types.ts';
import {
	MAX_STATEMENT_PARAMS,
	NamedTokenCollector,
	ParamsCollector,
	substituteUsed,
} from '../../src/core/search/params.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { assertLinear } from '../helpers/linear_timing.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const { splitSearchWords } = searchTerms;

/**
 * The retired tokenizer — the differential's oracle (short inputs only). Its other half,
 * which glued a sign to the word after it, is gone (RDA-657): it cut ` - ` out of a title.
 */
function retiredSplit(q: string): string[] {
	const compacted = q.replace(/\s+(\*)/g, '$1');
	return compacted.split(/\s/).filter((token) => token.length > 0);
}

/** The retired JS match trim, verbatim. */
function retiredTrim(text: string): string {
	return text.replace(new RegExp(MATCH_TRIM_PATTERN, 'g'), '');
}

/** Deterministic PRNG (mulberry32) so a failure replays. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const HOSTILE = [' ', ' ', '\t', '\n', ' ', '　', '*', '*', '=', '!', '-', 'a', 'b', '1', ' '];

function hostile(random: () => number, length: number): string {
	let out = '';
	for (let index = 0; index < length; index += 1)
		out += HOSTILE[Math.floor(random() * HOSTILE.length)];
	return out;
}

const NUMBER_CONTEXT = { alias: 't', column: 'number', tipo: 'test1', lang: 'all' } as never;

/** The code a number q is refused with, or null when it builds. */
function refusalCode(q: string): string | null {
	try {
		buildNumberFragment(q, null, NUMBER_CONTEXT);
		return null;
	} catch (error) {
		return (error as { code: string }).code;
	}
}

describe('typed q caps', () => {
	const leafRqo = (q: unknown) => ({
		action: 'read',
		sqo: {
			section_tipo: ['test3'],
			filter: { $and: [{ q, path: [{ section_tipo: 'test3', component_tipo: 'test52' }] }] },
		},
	});

	test('wire: a q string over searchQ is refused at the parse; at the bound it passes', () => {
		expect(rqoSchema.safeParse(leafRqo('a'.repeat(SCALAR_BOUNDS.searchQ))).success).toBe(true);
		expect(rqoSchema.safeParse(leafRqo('a'.repeat(SCALAR_BOUNDS.searchQ + 1))).success).toBe(false);
	});

	test('wire: a non-string q over searchQBytes serialized is refused', () => {
		const locators = Array.from({ length: 2000 }, (_, id) => ({
			section_tipo: 'test3',
			section_id: String(id),
			from_component_tipo: 'test80',
		}));
		expect(rqoSchema.safeParse(leafRqo(locators)).success).toBe(false);
		expect(rqoSchema.safeParse(leafRqo(locators.slice(0, 50))).success).toBe(true);
	});

	test('sanitize: any string in a client SQO over searchQ is search.invalid_sqo, wherever it sits', () => {
		const nested = {
			section_tipo: ['test3'],
			filter: { $or: [{ q: [{ value: 'x'.repeat(SCALAR_BOUNDS.searchQ + 1) }] }] },
		};
		expect(() => sanitizeClientSqo(nested)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		const flat = {
			section_tipo: ['test3'],
			filter: { $or: [{ q: 'x'.repeat(SCALAR_BOUNDS.searchQ + 1) }] },
		};
		expect(() => sanitizeClientSqo(flat)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		flat.filter.$or[0] = { q: 'x'.repeat(SCALAR_BOUNDS.searchQ) };
		expect(() => sanitizeClientSqo(flat)).not.toThrow();
	});
});

describe('q_split token cap', () => {
	test(`${MAX_SEARCH_TERMS} tokens pass, one more is refused (never truncated)`, () => {
		expect(splitLeafUnits('a '.repeat(MAX_SEARCH_TERMS), null)).toHaveLength(MAX_SEARCH_TERMS);
		expect(() => splitLeafUnits('a '.repeat(MAX_SEARCH_TERMS + 1), null)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});
});

describe('splitSearchWords: same answer as the retired regex, linear time', () => {
	test('seeded differential over a hostile alphabet (5000 cases)', () => {
		const random = prng(0x5eed);
		for (let index = 0; index < 5000; index += 1) {
			const q = hostile(random, 1 + Math.floor(random() * 40));
			expect({ q, tokens: splitSearchWords(q) }).toEqual({ q, tokens: retiredSplit(q) });
		}
	});

	test('a long whitespace run with no `*` (RCX-024 shape) scales linearly', () => {
		assertLinear(
			'splitSearchWords ws-run',
			(n) => `a${' '.repeat(n)}x`,
			splitSearchWords,
			2000,
			SCALAR_BOUNDS.searchQ * 64,
		);
	});
});

describe("number '!=': one operator, linear", () => {
	test("'!=5' is a different-search; '!=!=5' is refused", () => {
		expect(classifyNumber('!=5', null).op).toBe('different');
		expect(() => classifyNumber('!=!=5', null)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		expect(() => classifyNumber('!=5', '!=')).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	test("the RCX-023 shape '!='×N+'5' (quadratic when each '!=' re-classified the rest) is refused in linear time", () => {
		const make = (n: number) => `${'!='.repeat(n)}5`;
		// the answer is judged at fixed sizes: how often the timed runs repeat is the machine's speed
		for (const n of [2, 2000, 8000]) expect(refusalCode(make(n))).toBe('search.invalid_sqo');
		assertLinear("number '!=' chain", make, refusalCode, 2000, SCALAR_BOUNDS.searchQ * 64);
	});

	test("the classify + build cost of a '!=' leaf scales linearly in q (timed inside the numeric domain)", () => {
		// maxN = the numeric domain's integer digits (RCY-156): every timed run reaches
		// the full BUILD — past it the leg is refused, and a refusal is not the build.
		assertLinear(
			"number '!=' leaf",
			(n) => `!=${'9'.repeat(n)}`,
			(q) => buildNumberFragment(q, null, NUMBER_CONTEXT),
			2000,
			NUMERIC_INTEGER_DIGITS, // the 4N run stays inside it
		);
		// the refusal: BOTH runs past the domain, the input itself ×4 (startN past it)
		const past = (n: number) => `!=${'9'.repeat(n)}`;
		for (const n of [1, 1000, 100_000]) {
			expect(refusalCode(past(NUMERIC_INTEGER_DIGITS + n))).toBe('search.invalid_sqo');
		}
		assertLinear(
			"number '!=' refusal past the domain",
			past,
			refusalCode,
			NUMERIC_INTEGER_DIGITS + 1,
			SCALAR_BOUNDS.searchQ * 64,
		);
	});
});

describe('match trim (RCX-044)', () => {
	test('same answer as the retired regex over the code-point set (5000 cases)', () => {
		const random = prng(0x7a1e);
		for (let index = 0; index < 5000; index += 1) {
			const text = hostile(random, Math.floor(random() * 30));
			expect({ text, trimmed: trimMatchText(text) }).toEqual({ text, trimmed: retiredTrim(text) });
		}
	});

	test('an interior whitespace run scales linearly', () => {
		assertLinear('trimMatchText', (n) => `a${' '.repeat(n)}b`, trimMatchText, 2000, 1 << 24);
	});
});

describe('search term budget per SQO (RCY-037)', () => {
	const words = (count: number) =>
		Array.from({ length: count }, (_, index) => `w${index}`).join(' ');
	const sqoOf = (leaves: number, wordsPerLeaf: number) => ({
		section_tipo: ['test3'],
		filter: {
			$or: Array.from({ length: leaves }, () => ({
				q: words(wordsPerLeaf),
				q_split: true,
				path: [{ section_tipo: 'test3', component_tipo: 'test52' }],
			})),
		},
	});

	test('5 leaves × 256 words (each under the per-leaf cap) is refused typed, before any builder', () => {
		expect(() => sanitizeClientSqo(sqoOf(5, MAX_SEARCH_TERMS) as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	test('exactly the budget is admitted (floor: 4 × 256 = searchTermsPerSqo)', () => {
		expect(SCALAR_BOUNDS.searchTermsPerSqo as number).toBe(4 * MAX_SEARCH_TERMS);
		expect(() => sanitizeClientSqo(sqoOf(4, MAX_SEARCH_TERMS) as never)).not.toThrow();
	});

	test('a plain leaf counts one term: a 1 025-leaf filter is refused, 1 024 admitted', () => {
		const plain = (count: number) => ({
			section_tipo: ['test3'],
			filter: {
				$or: Array.from({ length: count }, () => ({
					q: 'x',
					path: [{ section_tipo: 'test3', component_tipo: 'test52' }],
				})),
			},
		});
		expect(() => sanitizeClientSqo(plain(1025) as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		expect(() => sanitizeClientSqo(plain(1024) as never)).not.toThrow();
	});

	// The counter reads q as the BUILDERS do (one normaliser): every wire shape the
	// schema admits counts its words, a stray q beside an operator counts nothing,
	// and a referenced_by source filter counts too.
	const leafOf = (q: unknown) => ({
		q,
		q_split: true,
		path: [{ section_tipo: 'test3', component_tipo: 'test52' }],
	});
	for (const [label, wrap] of [
		['[string]', (text: string) => [text]],
		['{value}', (text: string) => ({ value: text })],
		['[{value}]', (text: string) => [{ value: text }]],
	] as const) {
		test(`q as ${label}: 5 × 256 words refused, 4 × 256 admitted`, () => {
			const sqo = (leaves: number) => ({
				section_tipo: ['test3'],
				filter: {
					$or: Array.from({ length: leaves }, () => leafOf(wrap(words(MAX_SEARCH_TERMS)))),
				},
			});
			expect(() => sanitizeClientSqo(sqo(5) as never)).toThrow(
				expect.objectContaining({ code: 'search.invalid_sqo' }),
			);
			expect(() => sanitizeClientSqo(sqo(4) as never)).not.toThrow();
		});
	}

	test('RDA-635: a listed value counts, whatever else its box carries', () => {
		const carrying = (value: string) => ({ section_tipo: 'test3', value });
		const sqo = (leaves: number, q: unknown) =>
			({
				section_tipo: ['test3'],
				filter: { $or: Array.from({ length: leaves }, () => leafOf(q)) },
			}) as never;
		const refused = expect.objectContaining({ code: 'search.invalid_sqo' });
		const many = Array.from({ length: MAX_SEARCH_TERMS }, (_, index) => carrying(`v${index}`));
		expect(() => sanitizeClientSqo(sqo(5, many))).toThrow(refused);
		expect(() => sanitizeClientSqo(sqo(4, many))).not.toThrow();
		// …and a value's words
		expect(() => sanitizeClientSqo(sqo(5, [carrying(words(MAX_SEARCH_TERMS))]))).toThrow(refused);
	});

	test("a stray q beside an operator never hides the operator's subtree", () => {
		const sqo = {
			section_tipo: ['test3'],
			filter: {
				$or: Array.from({ length: 5 }, () => leafOf(words(MAX_SEARCH_TERMS))),
				q: '',
			},
		};
		expect(() => sanitizeClientSqo(sqo as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	// RCY-037 reopened (2a586a4304 review): the counter took the FIRST operator
	// key in CLIENT order, while the schema union kept `$and` whatever the wire
	// order — `{$or:[1 leaf], $and:[5 leaves]}` was counted 256, rendered 1 280.
	// A node now holds ONE operator (RDA-191 review): the second group was dropped
	// in silence, so the shape is refused whatever it weighs.
	const bigLeaves = (count: number) =>
		Array.from({ length: count }, () => leafOf(words(MAX_SEARCH_TERMS)));
	const twoKeys = (first: string, firstLeaves: number, second: string, secondLeaves: number) => ({
		section_tipo: ['test3'],
		filter: { [first]: bigLeaves(firstLeaves), [second]: bigLeaves(secondLeaves) },
	});

	test('a node with TWO operator groups is refused whatever it weighs, in either wire order', () => {
		for (const [first, second] of [
			['$or', '$and'],
			['$and', '$or'],
		] as const) {
			for (const [one, other] of [
				[1, 5],
				[5, 1],
				[1, 1],
			] as const) {
				expect(() => sanitizeClientSqo(twoKeys(first, one, second, other) as never)).toThrow(
					expect.objectContaining({ code: 'search.invalid_sqo' }),
				);
			}
			// control: a second group holding nothing drops nothing — admitted
			expect(() => sanitizeClientSqo(twoKeys(first, 1, second, 0) as never)).not.toThrow();
		}
	});

	test('a NESTED node is judged the same: one operator, and all five are counted', () => {
		const nested = (keys: Record<string, number>) => ({
			section_tipo: ['test3'],
			filter: {
				$and: [Object.fromEntries(Object.entries(keys).map(([key, n]) => [key, bigLeaves(n)]))],
			},
		});
		expect(() => sanitizeClientSqo(nested({ $nand: 1, $nor: 5 }) as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		expect(() => sanitizeClientSqo(nested({ $or: 1, $not: 5 }) as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		expect(() => sanitizeClientSqo(nested({ $nand: 1, $nor: 1 }) as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		for (const operator of ['$and', '$or', '$not', '$nand', '$nor']) {
			expect(() => sanitizeClientSqo(nested({ [operator]: 5 }) as never)).toThrow(
				expect.objectContaining({ code: 'search.invalid_sqo' }),
			);
			expect(() => sanitizeClientSqo(nested({ [operator]: 4 }) as never)).not.toThrow();
		}
	});

	// RDA-191 — every operator but `$and`/`$or`, and every operator one level under
	// another, fell through to the leaf schema, which keeps unknown keys: nothing
	// under it was validated.
	describe('every clause is bounded at every depth, under every operator (RDA-191)', () => {
		const step = { section_tipo: 'test3', component_tipo: 'test52' };
		const good = { q: 'x', path: [step] };
		const bad: [string, Record<string, unknown>][] = [
			['a path over its step bound', { q: 'x', path: Array.from({ length: 33 }, () => step) }],
			['a path that is no list', { q: 'x', path: 'test52' }],
			['a q over its byte bound', { q: 'x'.repeat(64 * 1024 + 1), path: [step] }],
			['a lang that is no string', { ...good, lang: 5 }],
		];
		const nest = (operator: string, clause: unknown, depth: number): unknown =>
			depth === 0 ? clause : { [operator]: [nest(operator, clause, depth - 1)] };
		const door = (filter: unknown) =>
			sanitizeClientSqo({ section_tipo: ['test3'], filter } as never);

		for (const operator of ['$and', '$or', '$not', '$nand', '$nor']) {
			for (const depth of [1, 2, 3]) {
				test(`${operator} × ${depth}`, () => {
					expect(() => door(nest(operator, good, depth))).not.toThrow(); // control
					for (const [label, clause] of bad) {
						expect(() => door(nest(operator, clause, depth)), label).toThrow();
					}
					const longList = Array.from({ length: SCALAR_BOUNDS.listEntries + 1 }, () => ({}));
					expect(() => door(nest(operator, { $or: longList }, depth)), 'clause list').toThrow();
				});
			}
		}

		test('a condition beside an operator, or an unknown operator, is refused at any depth', () => {
			for (const clause of [
				{ $and: [good], q: 'dropped' },
				{ $and: [good], path: [step] },
				{ $xor: [good] },
			]) {
				for (const depth of [0, 1, 2]) {
					expect(() => door(nest('$and', clause, depth))).toThrow(
						expect.objectContaining({ code: 'search.invalid_sqo' }),
					);
				}
			}
			// control: the empty q a stored panel node carries drops nothing
			expect(() => door({ $and: [{ $or: [good], q: '' }] })).not.toThrow();
		});
	});

	test("the relation_targets door's source filter is budgeted too (sanitizeClientReferencedBySource)", () => {
		const source = (filter: Record<string, unknown>) => ({ section_tipo: ['test3'], filter });
		expect(() => sanitizeClientReferencedBySource(source({ $or: bigLeaves(5) }))).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		expect(() =>
			sanitizeClientReferencedBySource(source({ $or: bigLeaves(1), $and: bigLeaves(5) })),
		).toThrow(expect.objectContaining({ code: 'search.invalid_sqo' }));
		// control: at the budget the source is admitted (the refusal is the count's)
		expect(() => sanitizeClientReferencedBySource(source({ $or: bigLeaves(4) }))).not.toThrow();
	});

	// A JSON own key `__proto__` (JSON.parse keeps it own; structuredClone too)
	// became the stripped node's PROTOTYPE on assignment: the counter (own keys)
	// saw a leaf, zod read `$and` through the prototype and rendered it.
	const protoFilter = (leaves: number) =>
		JSON.parse(
			JSON.stringify({ $or: [leafOf('x')] }).replace(
				/}$/,
				`,"__proto__":${JSON.stringify({ $and: bigLeaves(leaves) })}}`,
			),
		) as Record<string, unknown>;

	test('a `__proto__` key is refused typed at every door — never a prototype the counter cannot see', () => {
		expect(Object.hasOwn(protoFilter(5), '__proto__')).toBe(true); // the input really carries it
		const refused = expect.objectContaining({ code: 'search.invalid_sqo' });
		// the main read's filter, nested in a node, inside a referenced_by source, and the relation_targets source
		expect(() =>
			sanitizeClientSqo({ section_tipo: ['test3'], filter: protoFilter(5) } as never),
		).toThrow(refused);
		expect(() =>
			sanitizeClientSqo({ section_tipo: ['test3'], filter: { $and: [protoFilter(5)] } } as never),
		).toThrow(refused);
		expect(() =>
			sanitizeClientSqo({
				section_tipo: ['test3'],
				filter: { $and: [{ referenced_by: { section_tipo: ['test3'], filter: protoFilter(5) } }] },
			} as never),
		).toThrow(refused);
		expect(() =>
			sanitizeClientReferencedBySource({ section_tipo: ['test3'], filter: protoFilter(5) }),
		).toThrow(refused);
		// refused by NAME, not by count: a one-leaf payload under it is refused too
		expect(() =>
			sanitizeClientSqo({ section_tipo: ['test3'], filter: protoFilter(1) } as never),
		).toThrow(refused);
	});

	test.if(DB_READY)(
		'outcome: the `__proto__` shape is refused even when its operator is read through the prototype',
		async () => {
			// what the schema reads when the own `__proto__` key is assigned as before
			const assigned: Record<string, unknown> = {};
			for (const [key, entry] of Object.entries(protoFilter(5))) assigned[key] = entry;
			expect(sqoSchema.safeParse({ section_tipo: ['test3'], filter: assigned }).success).toBe(
				false,
			);
			expect(() =>
				sanitizeClientSqo({ section_tipo: ['test3'], filter: protoFilter(5) } as never),
			).toThrow(expect.objectContaining({ code: 'search.invalid_sqo' }));
		},
	);

	// OUTCOME: one group's rendered terms, measured on the real assembler, ARE the
	// counted ones; and the assembler too refuses two groups (a server-built SQO
	// passes no client door).
	test.if(DB_READY)(
		'outcome: five 256-word leaves render 1 280 terms; two groups never reach the SQL',
		async () => {
			const reopening = twoKeys('$or', 1, '$and', 5);
			await expect(buildSearchSql(structuredClone(reopening) as never)).rejects.toMatchObject({
				code: 'search.invalid_sqo',
			});
			const oneGroup = { section_tipo: ['test3'], filter: { $and: bigLeaves(5) } };
			const rendered = await buildSearchSql(sqoSchema.parse(oneGroup));
			// one regex match per rendered term (a ≥3-char word ALSO binds a
			// search-store prefilter, so binds are not terms — the match is)
			const renderedTerms = rendered.sql.split('f_regex_literal(').length - 1;
			expect(renderedTerms).toBe(5 * MAX_SEARCH_TERMS);
			expect(renderedTerms).toBeGreaterThan(SCALAR_BOUNDS.searchTermsPerSqo);
			expect(() => sanitizeClientSqo(structuredClone(reopening) as never)).toThrow(
				expect.objectContaining({ code: 'search.invalid_sqo' }),
			);
		},
	);

	test("a referenced_by leaf's source filter is counted", () => {
		const sqo = (leaves: number) => ({
			section_tipo: ['test3'],
			filter: {
				$and: [
					{
						referenced_by: {
							section_tipo: ['test3'],
							filter: {
								$or: Array.from({ length: leaves }, () => leafOf(words(MAX_SEARCH_TERMS))),
							},
						},
					},
				],
			},
		});
		expect(() => sanitizeClientSqo(sqo(5) as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		// control: under the budget the source is admitted (the refusal is the count's)
		expect(() => sanitizeClientSqo(sqo(3) as never)).not.toThrow();
	});

	test('one statement binds at most MAX_STATEMENT_PARAMS values: past it, a typed refusal', () => {
		const params = new ParamsCollector();
		for (let index = 0; index < MAX_STATEMENT_PARAMS; index += 1) params.getPlaceholder(index);
		expect(() => params.getPlaceholder('one more')).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
		// an offset collector counts its own first placeholder
		const offset = new ParamsCollector(MAX_STATEMENT_PARAMS);
		offset.getPlaceholder('the last');
		expect(() => offset.getPlaceholder('past it')).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});
});

describe('substituteUsed is O(sentence), not O(map × sentence) (RCY-036)', () => {
	test('N leaves sharing an N-token map: linear in N', () => {
		assertLinear(
			'substituteUsed over a shared token map',
			(size) => {
				const map: Record<string, unknown> = {};
				for (let index = 0; index < size; index += 1) map[`_HA${index}_`] = index;
				return { size, map };
			},
			({ size, map }) => {
				const params = new ParamsCollector();
				for (let index = 0; index < size; index += 1) {
					substituteUsed(params, `x = _HA${index}_ AND y = _HA${index}_`, map);
				}
			},
			500,
			8_000,
		);
	});

	test('it binds exactly the tokens the sentence names, each once', () => {
		const params = new ParamsCollector();
		const out = substituteUsed(params, 'a = _RT0x1_ OR b = _RT0x1_ OR c = _HA2_', {
			_RT0x1_: 'one',
			_HA2_: 'two',
			_HA3_: 'unused',
		});
		expect(out).toBe('a = $1 OR b = $1 OR c = $2');
		expect(params.toArray()).toEqual(['one', 'two']);
	});

	test('tokens minted by EVERY real prefix family round-trip, next to identifier look-alikes', () => {
		const families = ['ACL', 'ACLr2n', 'RT0x', 'RS1n', 'Q'];
		const minted = families.map((prefix, index) => {
			const collector = new NamedTokenCollector(prefix);
			return { token: collector.getPlaceholder(`v${index}`), value: `v${index}` };
		});
		const map = Object.fromEntries(minted.map(({ token, value }) => [token, value]));
		const glued = new NamedTokenCollector('G');
		const gluedToken = glued.getPlaceholder('glued');
		map[gluedToken] = 'glued';
		// `m2_elem`, `t_ab12_` are identifiers, not tokens; a look-alike (`_x1_`) glued
		// before a real token named NOWHERE ELSE must not swallow its underscore
		const sentence = `m2_elem = t_ab12_${minted.map(({ token }) => ` AND x = ${token}`).join('')} AND y = m_x1${gluedToken}`;
		const params = new ParamsCollector();
		const out = substituteUsed(params, sentence, map);
		expect(params.toArray()).toEqual([...minted.map(({ value }) => value), 'glued']);
		expect(out).toContain('m2_elem = t_ab12_ AND');
		expect(out).toMatch(/y = m_x1\$6$/);
		expect(out).not.toContain(gluedToken);
		for (const { token } of minted) expect(out).not.toContain(token);
	});

	test('a prefix outside the token grammar is refused at the mint', () => {
		for (const prefix of ['', '1A', 'A_B', 'A-B']) {
			expect(() => new NamedTokenCollector(prefix)).toThrow(
				expect.objectContaining({ code: 'internal.invariant' }),
			);
		}
	});
});
