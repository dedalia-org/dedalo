/**
 * RCZ-179 (owner ruling 2026-12-18) — parser_map::custom is bounded by WEIGHT.
 *
 * A placeholder with ONE value is broadcast into every index of a multi-valued sibling (v6
 * parity, kept): `"${b}, ${c}"` with b = [one long surname] and c = N names builds N copies of
 * the surname, so the field's output is N × |b| — one edited record could make the runner build
 * gigabytes (OOM-killed, and the resume repeats the batch). Every part is now charged, as it is
 * built, against the FIELD's output ceiling: its MariaDB column's storage limit
 * (sql_generator.ts columnStorageBytes: TEXT 64 KiB, MEDIUMTEXT 16 MiB, VARCHAR(n) 4n bytes),
 * else MEDIUMTEXT_STORAGE_BYTES. Past it the field is refused `diffusion.value_rejected` — a
 * field failure, so the resolver HOLDS THE RECORD BACK (RCY-091), never publishes it cut.
 *
 * The resolver leg BUILDS its situation (scratch TLD zzmapw, torn down after): an sql element
 * whose map field is a VARCHAR(10) column — a 40-byte ceiling the resolver must pass to the
 * parser.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { RUNTIME_PARSERS } from '../../src/diffusion/parsers/registry.ts';
import {
	MEDIUMTEXT_STORAGE_BYTES,
	type MetaValueIR,
	type ParserContext,
} from '../../src/diffusion/parsers/types.ts';
import { compileElementPlan } from '../../src/diffusion/plan/compile.ts';
import type { FieldPlan, PublicationPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import {
	columnStorageBytes,
	fieldSqlType,
} from '../../src/diffusion/targets/mariadb/sql_generator.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOf } from '../helpers/refusal.ts';

const mapCustom = RUNTIME_PARSERS.get('parser_map::custom') as (
	values: MetaValueIR[],
	options: Record<string, unknown>,
	ctx: ParserContext,
) => MetaValueIR[];

/** One linked record's placeholder value. */
const value = (sourceId: string, text: string): MetaValueIR => ({
	kind: 'scalar',
	value: text,
	lang: null,
	meta: { sourceId, sectionId: '1', sectionTipo: 'test3' },
});

const textFormat = RUNTIME_PARSERS.get('parser_text::text_format') as typeof mapCustom;

/** b = ONE value, c = `n` values: the broadcast shape. */
const broadcast = (surname: string, n: number): MetaValueIR[] => [
	value('b', surname),
	...Array.from({ length: n }, (_, i) => value('c', `n${i}`)),
];

const AUTHOR = [{ author: '${b}, ${c}' }];

describe('mapCustom charges its output as it builds it', () => {
	// 3 parts "S, n0" "S, n1" "S, n2" (5 bytes each) + 2 joins of 2 bytes, plus the built-in
	// section ids are not template fields: 19 bytes in all
	const run = (maxBytes: number) =>
		mapCustom(
			broadcast('S', 3),
			{ map: AUTHOR },
			{ langs: [], mainLang: null, fieldOutputMaxBytes: maxBytes },
		);

	test('at the ceiling the v6 broadcast is unchanged (parity)', () => {
		const out = run(19);
		const rows = (out[0] as { value: unknown }).value as Record<string, string>[];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.author).toBe('S, n0, S, n1, S, n2');
	});

	test('one byte under it the field is refused diffusion.value_rejected, naming the limit', async () => {
		const refusal = await refusalOf(Promise.resolve().then(() => run(18)));
		expect(refusal.code).toBe('diffusion.value_rejected');
		expect(refusal.publicMessage).toContain('would pass 18 bytes');
	});

	test('the ceiling is one LANGUAGE’s cell: languages that each fit publish, one that does not is refused (RDF-29)', async () => {
		const inLang = (lang: string, text: string): MetaValueIR => ({
			kind: 'scalar',
			value: text,
			lang,
			meta: { sourceId: 'b', sectionId: '1', sectionTipo: 'test3' },
		});
		const custom = (atoms: MetaValueIR[]) =>
			mapCustom(
				atoms,
				{ map: [{ title: '${b}' }] },
				{ langs: [], mainLang: null, fieldOutputMaxBytes: 12 },
			);
		const fitting = Array.from({ length: 20 }, (_, i) => inLang(`lg-x${i}`, '0123456789'));
		expect(custom(fitting).map((atom) => [atom.lang, atom.kind])).toEqual(
			fitting.map(({ lang }) => [lang, 'json']),
		);
		const refusal = await refusalOf(
			Promise.resolve().then(() => custom([...fitting, inLang('lg-long', '0123456789abc')])),
		);
		expect(refusal.code).toBe('diffusion.value_rejected');
	});

	test('the amplification is stopped early: of 2 000 copies of a 100 KB surname, each part is charged AS IT IS BUILT and only those up to the ceiling are built', async () => {
		const surname = 's'.repeat(100_000);
		const part = Buffer.byteLength(`${surname}, n0000`);
		// every part is charged through Buffer.byteLength: record each charge and how much the
		// process had grown when it came — the outcome, never a clock
		const byteLength = Buffer.byteLength.bind(Buffer);
		const rssAtStart = process.memoryUsage.rss();
		const charges: { bytes: number; grownBy: number }[] = [];
		const spy = spyOn(Buffer, 'byteLength').mockImplementation(((
			value: string,
			encoding?: BufferEncoding,
		) => {
			const bytes = byteLength(value, encoding);
			if (bytes >= surname.length) {
				charges.push({ bytes, grownBy: process.memoryUsage.rss() - rssAtStart });
			}
			return bytes;
		}) as typeof Buffer.byteLength);
		let refusal: Awaited<ReturnType<typeof refusalOf>>;
		try {
			// no ceiling in ctx: the default (MEDIUMTEXT_STORAGE_BYTES) applies
			refusal = await refusalOf(
				Promise.resolve().then(() =>
					mapCustom(broadcast(surname, 2_000), { map: AUTHOR }, { langs: [], mainLang: null }),
				),
			);
		} finally {
			spy.mockRestore();
		}
		expect(refusal.code).toBe('diffusion.value_rejected');
		expect(refusal.publicMessage).toContain(`would pass ${MEDIUMTEXT_STORAGE_BYTES} bytes`);
		expect(charges.length).toBeGreaterThan(0);
		// one part per charge, never the joined value
		expect(Math.max(...charges.map((charge) => charge.bytes))).toBeLessThanOrEqual(part);
		// the part that crosses the ceiling is the last one built (~168 of 2 000)
		expect(charges.length).toBeLessThanOrEqual(Math.ceil(MEDIUMTEXT_STORAGE_BYTES / part) + 1);
		// charged as built: at the first charge the 2 000 parts (200 MB) do not exist yet
		expect(charges[0]?.grownBy ?? Number.POSITIVE_INFINITY).toBeLessThan(64 * 1024 * 1024);
	});

	test("the ceiling is an AMPLIFICATION bound in bytes, not the column's own fit check: 20 ASCII characters pass a VARCHAR(10) ceiling (40 bytes)", () => {
		// the column's own strict-mode check refuses it at write (WC-2026-12-18-diffusion-map-custom-weight)
		const out = mapCustom(
			[value('a', 'x'.repeat(20))],
			{ map: [{ name: '${a}' }] },
			{
				langs: [],
				mainLang: null,
				fieldOutputMaxBytes: 40,
			},
		);
		expect(((out[0] as { value: unknown }).value as Record<string, string>[])[0]?.name).toBe(
			'x'.repeat(20),
		);
	});

	test('multi-byte text is charged in UTF-8 bytes, not characters', async () => {
		// "é, n0" = 6 bytes ×3 + 4 = 22
		const ok = mapCustom(
			broadcast('é', 3),
			{ map: AUTHOR },
			{
				langs: [],
				mainLang: null,
				fieldOutputMaxBytes: 22,
			},
		);
		expect(((ok[0] as { value: unknown }).value as Record<string, string>[])[0]?.author).toBe(
			'é, n0, é, n1, é, n2',
		);
		const refusal = await refusalOf(
			Promise.resolve().then(() =>
				mapCustom(
					broadcast('é', 3),
					{ map: AUTHOR },
					{ langs: [], mainLang: null, fieldOutputMaxBytes: 21 },
				),
			),
		);
		expect(refusal.code).toBe('diffusion.value_rejected');
	});
});

/** RDA-403: the same broadcast through `${}` patterns — the sibling the first fix did not cover. */
describe('text_format charges its rows as it builds them', () => {
	const PATTERN = '${b}, ${c}';
	const run = (maxBytes: number | undefined, grouped: boolean, n = 3, surname = 'S') =>
		textFormat(
			broadcast(surname, n),
			{ pattern: PATTERN, group_by_section_id: grouped, fields_separator: '; ' },
			{
				langs: [],
				mainLang: null,
				...(maxBytes === undefined ? {} : { fieldOutputMaxBytes: maxBytes }),
			},
		);
	const texts = (out: MetaValueIR[]) =>
		out.flatMap((atom) => (atom as { value: unknown }).value as string | string[]);

	test('at the ceiling the rows are unchanged, one byte under it the field is refused — both modes', async () => {
		// "S, n0" ×3 = 15 bytes; grouped, the 19 bytes of the text it publishes (RDA-1680)
		expect(texts(run(15, false))).toEqual(['S, n0', 'S, n1', 'S, n2']);
		expect(texts(run(19, true))).toEqual(['S, n0; S, n1; S, n2']);
		for (const [ceiling, grouped] of [
			[14, false],
			[18, true],
		] as [number, boolean][]) {
			const refusal = await refusalOf(Promise.resolve().then(() => run(ceiling, grouped)));
			expect(refusal.code).toBe('diffusion.value_rejected');
			expect(refusal.publicMessage).toContain('parser_text::text_format');
			expect(refusal.publicMessage).toContain(`would pass ${ceiling} bytes`);
		}
	});

	test('RDA-1680: the charge is the byte length of the grouped text — separators between rows and between records', async () => {
		const atom = (id: string, section: number, text: string): MetaValueIR => ({
			kind: 'scalar',
			value: text,
			lang: null,
			meta: { sourceId: id, sectionId: section, sectionTipo: 'test3' },
		});
		const atoms = [1, 2, 3, 4].flatMap((section) => [
			atom('b', section, 'S'),
			atom('c', section, 'x'),
			atom('c', section, 'é'),
		]);
		const grouped = (maxBytes: number) =>
			textFormat(
				atoms,
				{ pattern: PATTERN, group_by_section_id: true, records_separator: ' ·—·—· ' },
				{ langs: [], mainLang: null, fieldOutputMaxBytes: maxBytes },
			);
		const [text] = texts(grouped(1000));
		expect(text).toBe(Array(4).fill('S, x, S, é').join(' ·—·—· '));
		const bytes = Buffer.byteLength(text as string, 'utf8');
		expect(texts(grouped(bytes))).toEqual([text as string]);
		const refusal = await refusalOf(Promise.resolve().then(() => grouped(bytes - 1)));
		expect(refusal.code).toBe('diffusion.value_rejected');
	});

	test('RDA-613: the ceiling is one LANGUAGE’s cell — many languages that each fit publish, one that does not is refused', async () => {
		const inLang = (lang: string, text: string): MetaValueIR => ({
			kind: 'scalar',
			value: text,
			lang,
			meta: { sourceId: 'b', sectionId: '1', sectionTipo: 'test3' },
		});
		const format = (atoms: MetaValueIR[], grouped: boolean) =>
			textFormat(
				atoms,
				{ pattern: '${b}', group_by_section_id: grouped },
				{ langs: [], mainLang: null, fieldOutputMaxBytes: 12 },
			);
		const fitting = Array.from({ length: 20 }, (_, i) => inLang(`lg-x${i}`, '0123456789'));
		for (const grouped of [false, true]) {
			expect(texts(format(fitting, grouped))).toEqual(fitting.map(() => '0123456789'));
			const refusal = await refusalOf(
				Promise.resolve().then(() =>
					format([...fitting, inLang('lg-long', '0123456789abc')], grouped),
				),
			);
			expect(refusal.code).toBe('diffusion.value_rejected');
		}
	});

	test('one long value beside 2 000 stops at the default ceiling, never building the 200 MB', async () => {
		for (const grouped of [false, true]) {
			const refusal = await refusalOf(
				Promise.resolve().then(() => run(undefined, grouped, 2_000, 's'.repeat(100_000))),
			);
			expect(refusal.publicMessage).toContain(`would pass ${MEDIUMTEXT_STORAGE_BYTES} bytes`);
		}
	});
});

describe("a field's ceiling is its MariaDB column's storage limit", () => {
	const fieldOf = (fieldModel: string, varcharLength?: number) =>
		({
			column: varcharLength === undefined ? { fieldModel } : { fieldModel, varcharLength },
		}) as unknown as FieldPlan;
	test('TEXT 64 KiB, MEDIUMTEXT 16 MiB, VARCHAR(n) 4n bytes; a non-text type gives none', () => {
		expect(columnStorageBytes(fieldOf('field_text'))).toBe(65_535);
		expect(columnStorageBytes(fieldOf('field_mediumtext'))).toBe(MEDIUMTEXT_STORAGE_BYTES);
		expect(columnStorageBytes(fieldOf('field_varchar', 10))).toBe(40);
		expect(columnStorageBytes(fieldOf('field_varchar'))).toBe(1_020);
		expect(columnStorageBytes(fieldOf('field_int'))).toBeNull();
		expect(columnStorageBytes(fieldOf('field_date'))).toBeNull();
	});

	test('every text type the SQL writer can declare has a storage limit, none wider than MEDIUMTEXT', () => {
		// the models sqlTypeFor switches on, read from its source, plus its default branch
		const source = readFileSync(
			join(import.meta.dir, '../../src/diffusion/targets/mariadb/sql_generator.ts'),
			'utf8',
		);
		const body = source.slice(
			source.indexOf('function sqlTypeFor('),
			source.indexOf('const TEXT_STORAGE_BYTES'),
		);
		const models = [...body.matchAll(/case '(field_\w+)':/g)].map((match) => match[1] as string);
		expect(models.length).toBeGreaterThan(8);
		const fields = [
			...models.map((model) => fieldOf(model)),
			...models.map((model) => fieldOf(model, 12)),
			{ column: { fieldModel: 'field_not_a_model' } } as unknown as FieldPlan,
			{ column: { fieldModel: 'field_not_a_model' }, outputFormat: 'int' } as unknown as FieldPlan,
		];
		const textual = fields.filter((field) => /TEXT|CHAR/.test(fieldSqlType(field)));
		expect(textual.length).toBeGreaterThan(3);
		for (const field of textual) {
			const limit = columnStorageBytes(field);
			expect(limit, fieldSqlType(field)).not.toBeNull();
			expect(limit as number, fieldSqlType(field)).toBeLessThanOrEqual(MEDIUMTEXT_STORAGE_BYTES);
		}
	});
});

// ── the resolver passes the column's ceiling, and a refused field holds the record back ──

const HOST = 'zzmapw1';
const PORTAL = 'zzmapw2';
const PERSON = 'zzmapw10';
const PERSON_NAME = 'zzmapw11';
const ELEMENT = 'zzmapw42';
const DOMAIN_NAME = 'zzmapw map weight domain';

const locator = (sectionId: number) => ({
	type: 'dd151',
	section_tipo: PERSON,
	section_id: sectionId,
	from_component_tipo: PORTAL,
	id: 1,
});
const text = (v: string) => [{ id: 1, lang: 'lg-nolan', value: v }];

const SITUATION = situation({
	name: 'zzmapw parser_map::custom weight',
	tld: 'zzmapw',
	nodes: [
		{ tipo: HOST, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzmapw host' } },
		{
			tipo: PORTAL,
			parent: HOST,
			model: 'component_portal',
			term: { 'lg-spa': 'zzmapw agents' },
			order_number: 1,
		},
		{ tipo: PERSON, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzmapw person' } },
		{
			tipo: PERSON_NAME,
			parent: PERSON,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzmapw name' },
			order_number: 1,
		},
		{
			tipo: 'zzmapw40',
			parent: 'dd1190',
			model: 'diffusion_domain',
			term: { 'lg-spa': DOMAIN_NAME },
		},
		{
			tipo: 'zzmapw41',
			parent: 'zzmapw40',
			model: 'diffusion_group',
			term: { 'lg-spa': 'zzmapw group' },
		},
		{
			tipo: ELEMENT,
			parent: 'zzmapw41',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzmapw sql element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzmapw43', parent: ELEMENT, model: 'database', term: { 'lg-spa': 'zzmapw_db' } },
		{
			tipo: 'zzmapw44',
			parent: 'zzmapw43',
			model: 'table',
			term: { 'lg-spa': 'zzmapw_host' },
			relations: [{ tipo: HOST }],
		},
		{
			// VARCHAR(10): a 40-byte column — the ceiling the resolver must hand the parser
			tipo: 'zzmapw45',
			parent: 'zzmapw44',
			model: 'field_varchar',
			term: { 'lg-spa': 'agents_map' },
			relations: [{ tipo: PORTAL }],
			properties: {
				varchar: 10,
				process: {
					output_format: 'string',
					parser: [{ fn: 'parser_map::custom', options: { map: [{ name: '${a}' }] } }],
					ddo_map: [
						{ tipo: PORTAL, section_tipo: 'self' },
						{ id: 'a', tipo: PERSON_NAME, parent: PORTAL, section_tipo: PERSON },
					],
				},
			},
			order_number: 1,
		},
	],
	records: [
		// a 41-byte name: past the column's 40, far under the 16 MiB default
		{ section_tipo: HOST, section_id: 1, columns: { relation: { [PORTAL]: [locator(3)] } } },
		// CONTROL: a short name publishes
		{ section_tipo: HOST, section_id: 2, columns: { relation: { [PORTAL]: [locator(4)] } } },
		{
			section_tipo: PERSON,
			section_id: 3,
			columns: { string: { [PERSON_NAME]: text('x'.repeat(41)) } },
		},
		{ section_tipo: PERSON, section_id: 4, columns: { string: { [PERSON_NAME]: text('Ana') } } },
	],
});

let tree: VirtualDiffusionTree;
let plan: PublicationPlan;

async function resolveHost(hostId: number) {
	let rows = 0;
	const skipped: { sectionId: unknown; reason: string }[] = [];
	const errors: { columnName: string; message: string }[] = [];
	for await (const batch of resolvePublication(plan, {
		sectionTipo: HOST,
		runStartedAt: 1_751_700_000,
		tree,
		maxLevels: 0,
		sqo: {
			section_tipo: HOST,
			filter_by_locators: [{ section_tipo: HOST, section_id: String(hostId) }],
		},
	})) {
		rows += batch.rows.length;
		skipped.push(...batch.skipped);
		errors.push(...batch.errors);
	}
	return { rows, skipped, errors };
}

describe.if(DB_READY)('through the resolver: the column ceiling, then the hold-back', () => {
	beforeAll(async () => {
		await assertTestDatabase('diffusion_map_custom_weight_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		await clearOntologyDerivedCaches();
		const built = await buildVirtualDiffusionTree(DOMAIN_NAME);
		if (built === null) throw new Error(`no dd1190 domain node is named '${DOMAIN_NAME}'`);
		tree = built;
		plan = await compileElementPlan(ELEMENT, { tree });
	}, 120_000);

	afterAll(async () => {
		await assertTestDatabase('diffusion_map_custom_weight_native');
		expect(await dropSituation(SITUATION)).toBe(0);
		await clearOntologyDerivedCaches();
	}, 120_000);

	test('a value past the VARCHAR(10) column holds the record back — nothing written, the reason named', async () => {
		const held = await resolveHost(1);
		expect(held.rows).toBe(0);
		expect(held.skipped).toHaveLength(1);
		expect(held.skipped[0]?.reason).toContain('agents_map');
		expect(held.errors.map((error) => error.message).join('\n')).toContain('would pass 40 bytes');
	});

	test('CONTROL: a short value publishes its row', async () => {
		const published = await resolveHost(2);
		expect(published.rows).toBeGreaterThan(0);
		expect(published.skipped).toEqual([]);
		expect(published.errors).toEqual([]);
	});
});
