/**
 * Wire-contract gate: the REAL copied client sends explicit `null` (not absent)
 * for unset optional SQO fields. The RQO/SQO zod schemas at the API boundary
 * MUST accept these nulls, or every filtered search returns HTTP 400
 * ("Invalid RQO") and the list view breaks.
 *
 * Captured verbatim from the browser (testmint1 "Id = 5" filter, reqid=423):
 * the offending fields were `sqo.filter.$and[].q_operator = null` and
 * `sqo.filter_by_locators = null`. `limit`/`offset` null were already handled.
 */
// Migrated to the generic `test` TLD 2026-08-19 (AGENTS.md hard rules): every
// install tipo was rewritten through src/core/test_data/test_tld_tipo_map.json;
// seed-shipped ontology (dd/rsc/hierarchy/lg) stays and is spelled through `seed()`,
// which keeps it out of the install-TLD census's `<tld><digits>` token grammar.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rqoSchema } from '../../src/core/concepts/rqo.ts';
import {
	CLIENT_MAX_LIMIT,
	SERVER_ONLY_SQO_KEYS,
	sanitizeClientSqo,
	sqoFilterLeafSchema,
	sqoSchema,
} from '../../src/core/concepts/sqo.ts';
import { firstPartyClientFiles } from '../helpers/browser_corpus.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

// The exact filtered-search RQO the client emits (Id = 5 over testmint1).
const CLIENT_SEARCH_RQO = {
	id: 'section_numisdata6_numisdata6_list_lg-spa',
	action: 'read',
	source: {
		typo: 'source',
		type: 'section',
		action: 'search',
		model: 'section',
		tipo: 'testmint1',
		section_tipo: 'testmint1',
		section_id: null,
		mode: 'list',
		view: null,
		lang: 'lg-spa',
	},
	sqo: {
		section_tipo: ['testmint1'],
		limit: 10,
		offset: 0,
		filter: {
			$and: [
				{
					q: [{ id: 1, value: '5' }],
					q_operator: null,
					path: [
						{
							name: 'Id',
							model: 'component_section_id',
							section_tipo: 'testmint1',
							component_tipo: 'testmint1001',
						},
					],
					q_split: false,
					type: 'jsonb',
				},
			],
		},
		order: [],
		filter_by_locators: null,
		children_recursive: false,
	},
};

describe('SQO wire contract: client explicit nulls', () => {
	test('full RQO with null q_operator + null filter_by_locators parses (no 400)', () => {
		const parsed = rqoSchema.safeParse(CLIENT_SEARCH_RQO);
		expect(parsed.success).toBe(true);
	});

	test('filter-leaf null q_operator is accepted', () => {
		const parsed = sqoSchema.safeParse(CLIENT_SEARCH_RQO.sqo);
		expect(parsed.success).toBe(true);
	});

	test('null filter_by_locators is accepted', () => {
		const parsed = sqoSchema.safeParse({ section_tipo: ['testmint1'], filter_by_locators: null });
		expect(parsed.success).toBe(true);
	});

	test('sanitizeClientSqo passes the client SQO through (nulls survive the gate)', () => {
		const clean = sanitizeClientSqo(
			structuredClone(CLIENT_SEARCH_RQO.sqo) as Record<string, unknown>,
		);
		expect(clean.parsed).toBe(false); // gate forces re-parse
		expect(clean.filter_by_locators ?? null).toBeNull();
	});

	test('L7: a pathologically deep filter tree is rejected (no unbounded recursion)', () => {
		// Build a $and nested far past the depth ceiling.
		let deep: Record<string, unknown> = { q: 'x' };
		for (let i = 0; i < 200; i++) deep = { $and: [deep] };
		expect(() => sanitizeClientSqo({ section_tipo: ['testmint1'], filter: deep })).toThrow(
			/depth/i,
		);
	});

	test('L7: a normally-nested filter still passes the gate', () => {
		const nested = { $and: [{ $or: [{ q: 'a' }, { q: 'b' }] }, { q: 'c' }] };
		expect(() => sanitizeClientSqo({ section_tipo: ['testmint1'], filter: nested })).not.toThrow();
	});
});

/**
 * REJECTION side (test-quality audit 2026-07-07, relations cluster finding #3:
 * this file only asserted the ACCEPT side — replace the schema with z.any()
 * and every test above stays green. These cases make schema decay fail.)
 */
describe('SQO wire contract: malformed shapes are REJECTED', () => {
	test('section_tipo is mandatory and typed — missing/null/number all fail parse', () => {
		expect(sqoSchema.safeParse({}).success).toBe(false);
		expect(sqoSchema.safeParse({ section_tipo: null }).success).toBe(false);
		expect(sqoSchema.safeParse({ section_tipo: 42 }).success).toBe(false);
		expect(sqoSchema.safeParse({ section_tipo: [42] }).success).toBe(false);
	});

	test('wrong-typed structural fields fail parse', () => {
		expect(sqoSchema.safeParse({ section_tipo: 'x1', filter: 'DROP TABLE' }).success).toBe(false);
		expect(sqoSchema.safeParse({ section_tipo: 'x1', order: 'name ASC' }).success).toBe(false);
		expect(
			sqoSchema.safeParse({ section_tipo: 'x1', filter_by_locators: 'not-an-array' }).success,
		).toBe(false);
		expect(
			sqoSchema.safeParse({ section_tipo: 'x1', filter_by_locators_op: 'UNION' }).success,
		).toBe(false);
	});

	// RDA-231: 'AND' was accepted by the schema and answered as OR — a related read,
	// a related count and a list search all served every record citing EITHER pin.
	test("filter_by_locators_op: only 'OR' crosses any door that takes pins", async () => {
		const pins = [1, 2].map((section_id) => ({ section_tipo: 'test65', section_id }));
		const body = (action: string, sourceAction: string, mode: string | null, op: unknown) => ({
			dd_api: 'dd_core_api',
			action,
			source: { action: sourceAction, model: 'section', tipo: 'test3', section_tipo: 'test3' },
			sqo: {
				section_tipo: ['test3'],
				...(mode === null ? {} : { mode }),
				filter_by_locators: pins,
				filter_by_locators_op: op,
			},
		});
		for (const [action, sourceAction, mode] of [
			['read', 'related_search', 'related'],
			['count', 'related_search', 'related'],
			['read', 'search', null],
		] as const) {
			const door = (op: unknown) =>
				rqoSchema.safeParse(body(action, sourceAction, mode, op)).success;
			expect([door('OR'), door(null), door('AND')], `${action}/${sourceAction}`).toEqual([
				true,
				true,
				false,
			]);
		}
		// a server-built SQO crosses no schema: the assembler refuses it too
		await expect(
			buildSearchSql({
				section_tipo: ['test3'],
				filter_by_locators: pins,
				filter_by_locators_op: 'AND',
			} as never),
		).rejects.toMatchObject({ code: 'search.invalid_sqo' });
	});

	// RDA-143: `unaccent: false` was declared, documented and read by nothing. Its
	// outcome is measured in search_deep_semantics_native; this keeps the next key honest.
	test('every key a filter leaf declares is read by the search, or named inert', async () => {
		const INERT: Readonly<Record<string, string>> = {
			type: "accepted from old saved searches; the field's model decides how it is stored",
		};
		const keys = Object.keys(sqoFilterLeafSchema.shape);
		expect(keys.length).toBeGreaterThan(8);
		const sources = await Promise.all(
			['conform.ts', 'leaf_law.ts'].map((name) =>
				Bun.file(new URL(`../../src/core/search/${name}`, import.meta.url)).text(),
			),
		);
		const read = (key: string) =>
			new RegExp(`\\b(?:leaf|filter)\\.${key}\\b`).test(sources.join('\n'));
		expect(keys.filter((key) => !read(key))).toEqual(Object.keys(INERT));
	});

	test('sanitizeClientSqo pins the numeric coercions (INJ-06)', () => {
		const clean = sanitizeClientSqo({
			section_tipo: ['testmint1'],
			offset: 'abc' as unknown as number,
			limit: 0,
		});
		expect(clean.offset).toBe(0); // NaN offset → 0, never a raw string downstream
		expect(clean.limit).toBe(CLIENT_MAX_LIMIT); // non-positive limit → ceiling
		const negative = sanitizeClientSqo({ section_tipo: ['testmint1'], offset: -5 });
		expect(negative.offset).toBe(0); // negative offset clamped
		const huge = sanitizeClientSqo({
			section_tipo: ['testmint1'],
			limit: CLIENT_MAX_LIMIT + 1,
		});
		expect(huge.limit).toBe(CLIENT_MAX_LIMIT); // over-ceiling clamped
	});

	test('sanitizeClientSqo forces parsed=false even when the client claims true', () => {
		const clean = sanitizeClientSqo({ section_tipo: ['testmint1'], parsed: true });
		expect(clean.parsed).toBe(false); // conform can never be skipped by the client
	});

	test('INJ-03: server-only keys are stripped CASE-INSENSITIVELY, recursively', () => {
		const clean = sanitizeClientSqo({
			section_tipo: ['testmint1'],
			SENTENCE: 'DROP TABLE matrix',
			Column_Sql: 'evil',
			filter: {
				$and: [{ q: 'a', SKIP_PROJECTS_FILTER: true, sentence: 'smuggled' }],
			},
		} as Record<string, unknown>);
		const raw = JSON.stringify(clean).toLowerCase();
		expect(raw).not.toContain('sentence');
		expect(raw).not.toContain('column_sql');
		expect(raw).not.toContain('skip_projects_filter');
		// Anti-vacuity: the innocent leaf survived the strip.
		expect(raw).toContain('"q":"a"');
	});

	test('L7: the node-count ceiling rejects a WIDE tree (not just a deep one)', () => {
		const wide = { $and: Array.from({ length: 10_001 }, (_, i) => ({ q: String(i) })) };
		expect(() => sanitizeClientSqo({ section_tipo: ['testmint1'], filter: wide })).toThrow(
			/node count/i,
		);
	});
});

test('no client code sends a key the server strips without a word (RDA-1497)', () => {
	// find_equal sent `skip_projects_filter` and its header promised a search of the whole
	// installation; sanitizeClientSqo had always dropped it. Only the keys that are no
	// ordinary word can be judged by name.
	const keys = SERVER_ONLY_SQO_KEYS.filter((key) => key.includes('_'));
	expect(keys).toContain('skip_projects_filter');
	const files = firstPartyClientFiles();
	expect(files.length).toBeGreaterThan(500);
	const root = join(import.meta.dir, '../..');
	const senders = files.filter((file) => {
		const source = readFileSync(join(root, file), 'utf8');
		return keys.some((key) => source.includes(key));
	});
	expect(senders).toEqual([]);
});
