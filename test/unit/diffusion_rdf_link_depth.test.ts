/**
 * RCY-247 — rdf link inlining is DEPTH-bounded by the plan's levels, and its
 * scan and document are ceiling-bounded. A self-linking class (person →
 * related persons, term → related term: ordinary heritage modelling) inlined
 * the whole connected component into every primary document: `levels` capped
 * only the BREADTH of each link. Measured as work: records loaded and subjects
 * built for one document over a long self-linked chain.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import type { SectionPlan } from '../../src/diffusion/plan/types.ts';
import { MisconfiguredFieldError } from '../../src/diffusion/resolve/misconfigured_field.ts';
import { buildRdfRecordGraph, type RdfGraphEnv } from '../../src/diffusion/resolve/rdf_graph.ts';
import { rdfRecordOutcome } from '../../src/diffusion/resolve/resolver.ts';
import { childDriver, repoModule } from '../helpers/child_driver.ts';

/**
 * The two ceilings are operator keys (DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING /
 * _DOCUMENT_RECORD_CEILING), carried in the env: driven here at small values
 * so each bound is reached cheaply; the key → env wiring is the child leg below.
 */
const RDF_LINK_SKIP_CEILING = 37;
const RDF_DOCUMENT_RECORD_CEILING = 53;

const SECTION = 'test3';
const LINK = 'test80';
const BASE = 'https://example.test/person/';

/** record n links to the ids `links(n)` of the same section. */
function recordOf(n: number, links: (number | string)[]): MatrixRecord {
	return {
		id: n,
		section_id: n,
		section_tipo: SECTION,
		columns: {
			relation: {
				[LINK]: links.map((id) => ({ section_tipo: SECTION, section_id: id, type: 'dd151' })),
			},
		},
		rawText: {},
	};
}

const section = {
	sectionTipo: SECTION,
	tableName: 'persons',
	fields: [],
	rdfClass: {
		classTipo: 'zzrdl1',
		typeUri: 'http://example.test/ns#Person',
		subject: { baseTitle: 'self', baseComponentTipo: 'zzrdlbase' },
		properties: [
			{
				kind: 'link',
				nodeTipo: 'zzrdl2',
				componentTipo: LINK,
				componentModel: 'component_portal',
				classTipo: 'zzrdl1',
			},
		],
	},
} as unknown as SectionPlan;

function envOf(
	load: (id: number) => MatrixRecord | null,
	levels: { items: number; depth: number },
): RdfGraphEnv & { loads: number } {
	const env = {
		loads: 0,
		plan: { elementTipo: 'zzrdl0', langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' } },
		sectionPlanOfClass: () => section,
		resolveField: async () => [],
		loadRecord: async (_tipo: string, id: number | string) => {
			env.loads++;
			return load(Number(id));
		},
		componentLocators: async (record: MatrixRecord, tipo: string) =>
			(record.columns.relation as Record<string, unknown[]> | undefined)?.[tipo] ?? [],
		isPublishable: async () => true,
		linkAllowed: async () => true,
		textLinkAllowed: async () => true,
		iriTitles: async () => new Map<string, string>(),
		baseMemo: new Map<string, string | null>([['zzrdlbase|self', BASE]]),
		maxLinkItems: levels.items,
		maxLinkDepth: levels.depth,
		linkSkipCeiling: RDF_LINK_SKIP_CEILING,
		documentRecordCeiling: RDF_DOCUMENT_RECORD_CEILING,
	};
	return env as unknown as RdfGraphEnv & { loads: number };
}

const subjectsOf = (graph: { resources(): string[] }) =>
	graph.resources().filter((uri) => uri.startsWith(BASE));

describe('rdf link inlining: depth-bounded by levels (RCY-247)', () => {
	test('a self-linked chain of 200 records inlines only `levels` hops', async () => {
		const chain = (n: number) => (n >= 1 && n <= 200 ? recordOf(n, n < 200 ? [n + 1] : []) : null);
		for (const depth of [0, 1, 2, 3]) {
			const env = envOf(chain, { items: 2, depth });
			const { graph, errors } = await buildRdfRecordGraph(env, section, chain(1) as MatrixRecord);
			expect(errors).toEqual([]);
			expect(subjectsOf(graph)).toEqual(
				Array.from({ length: depth + 1 }, (_, hop) => `${BASE}${hop + 1}`),
			);
			expect(env.loads).toBe(depth);
		}
	});

	test('a cycle (1 → 2 → 1) still builds each record once', async () => {
		const cycle = (n: number) => (n === 1 ? recordOf(1, [2]) : n === 2 ? recordOf(2, [1]) : null);
		const env = envOf(cycle, { items: 2, depth: 5 });
		const { graph } = await buildRdfRecordGraph(env, section, cycle(1) as MatrixRecord);
		expect(subjectsOf(graph)).toEqual([`${BASE}1`, `${BASE}2`]);
	});

	test('RCZ-068 a DIAMOND: a record first reached on a deep path is re-expanded at its minimal hop', async () => {
		// 1 → [2, 3]; 2 → [3]; 3 → [4]. levels = 2. Depth-first, 3 is first built
		// at hop 2 (via 2), where its links are not followed; reached again at
		// hop 1 (directly from 1) it was skipped as "built", so 4 (hop 2 from 1
		// through 3) was silently left out — order-dependent, no cut reported.
		const links: Record<number, number[]> = { 1: [2, 3], 2: [3], 3: [4], 4: [] };
		const diamond = (n: number) => (links[n] === undefined ? null : recordOf(n, links[n]));
		const env = envOf(diamond, { items: 10, depth: 2 });
		const { graph, errors } = await buildRdfRecordGraph(env, section, diamond(1) as MatrixRecord);
		expect(errors).toEqual([]);
		expect(subjectsOf(graph).sort()).toEqual([1, 2, 3, 4].map((id) => `${BASE}${id}`));
		// the reverse locator order reaches the same set (order never decides)
		const reversed: Record<number, number[]> = { 1: [3, 2], 2: [3], 3: [4], 4: [] };
		const env2 = envOf((n) => (reversed[n] === undefined ? null : recordOf(n, reversed[n])), {
			items: 10,
			depth: 2,
		});
		const second = await buildRdfRecordGraph(env2, section, recordOf(1, [3, 2]));
		expect(subjectsOf(second.graph).sort()).toEqual([1, 2, 3, 4].map((id) => `${BASE}${id}`));
		// and the bound still holds: nothing past hop 2 (5 would be hop 3)
		const deeper: Record<number, number[]> = { 1: [2, 3], 2: [3], 3: [4], 4: [5], 5: [] };
		const env3 = envOf((n) => (deeper[n] === undefined ? null : recordOf(n, deeper[n])), {
			items: 10,
			depth: 2,
		});
		const third = await buildRdfRecordGraph(env3, section, recordOf(1, [2, 3]));
		expect(subjectsOf(third.graph)).not.toContain(`${BASE}5`);
	});

	test('RCZ-298 the PRODUCTION env binds both link bounds to the run levels', async () => {
		const { rdfGraphEnvOf } = await import('../../src/diffusion/resolve/resolver.ts');
		for (const maxLevels of [1, 2, 3]) {
			const env = rdfGraphEnvOf({
				plan: { sections: [] },
				maxLevels,
				rdfBaseMemo: new Map(),
			} as never);
			expect({ depth: env.maxLinkDepth, items: env.maxLinkItems }).toEqual({
				depth: maxLevels,
				items: maxLevels,
			});
		}
	});

	test('a link scanning past the skip ceiling stops LOUDLY, charged before the loads', async () => {
		const ids = Array.from({ length: RDF_LINK_SKIP_CEILING * 3 }, (_, i) => 1000 + i);
		const primary = recordOf(1, ids);
		// every linked record is missing → every locator is a skip
		const env = envOf((n) => (n === 1 ? primary : null), { items: 2, depth: 2 });
		const { errors } = await buildRdfRecordGraph(env, section, primary);
		expect(env.loads).toBe(2 + RDF_LINK_SKIP_CEILING);
		expect(errors.map((error) => error.message).join(' ')).toContain(
			`${RDF_LINK_SKIP_CEILING} skipped locators`,
		);
	});

	test('a document past the record ceiling stops LOUDLY', async () => {
		const wide = RDF_DOCUMENT_RECORD_CEILING + 50;
		const ids = Array.from({ length: wide }, (_, i) => 2 + i);
		const primary = recordOf(1, ids);
		const env = envOf((n) => (n === 1 ? primary : recordOf(n, [])), {
			items: wide,
			depth: 1,
		});
		const { graph, errors } = await buildRdfRecordGraph(env, section, primary);
		expect(subjectsOf(graph).length).toBe(RDF_DOCUMENT_RECORD_CEILING);
		expect(errors.map((error) => error.message).join(' ')).toContain(
			`${RDF_DOCUMENT_RECORD_CEILING} records inlined`,
		);
	});
});

/**
 * RCY-091 × RCY-247 (review S2): what a built document BECOMES. A bound of the
 * data (a link past its ceilings, a linked record without a subject IRI) is a
 * CUT — deterministic, so the bounded document is PUBLISHED and the cut named;
 * holding it back would keep the record unpublished on every run. A property
 * whose resolution THREW is a failure — the record is held back (the previous
 * document stays), because the new one would replace it minus a triple.
 */
describe('rdf document outcome: a cut publishes, a failure holds back', () => {
	const columnOf = (fieldId: string) => `col_${fieldId}`;

	test('a skip-ceiling cut: the bounded document is published, the cut named', async () => {
		const ids = Array.from({ length: RDF_LINK_SKIP_CEILING * 2 }, (_, i) => 5000 + i);
		const primary = recordOf(1, ids);
		const env = envOf((n) => (n === 1 ? primary : null), { items: 2, depth: 2 });
		const built = await buildRdfRecordGraph(env, section, primary);
		const outcome = rdfRecordOutcome(primary, built, null, columnOf);
		expect(outcome.skipped).toBeUndefined();
		expect(outcome.graph).toBe(built.graph);
		expect(subjectsOf(built.graph)).toEqual([`${BASE}1`]);
		expect(outcome.errors.map((line) => line.message).join(' ')).toContain('published WITHOUT it');
		expect(outcome.errors[0]?.columnName).toBe('col_zzrdl2');
	});

	test('a document-ceiling cut publishes the bounded document', async () => {
		const wide = RDF_DOCUMENT_RECORD_CEILING + 5;
		const primary = recordOf(
			1,
			Array.from({ length: wide }, (_, i) => 2 + i),
		);
		const env = envOf((n) => (n === 1 ? primary : recordOf(n, [])), { items: wide, depth: 1 });
		const built = await buildRdfRecordGraph(env, section, primary);
		const outcome = rdfRecordOutcome(primary, built, null, columnOf);
		expect(outcome.skipped).toBeUndefined();
		expect(subjectsOf(outcome.graph as typeof built.graph).length).toBe(
			RDF_DOCUMENT_RECORD_CEILING,
		);
	});

	test('a linked record with no subject IRI is a cut: omitted, the others and the document land', async () => {
		const VAR = 'zzrdlv';
		const withVar = {
			...section,
			rdfClass: {
				...section.rdfClass,
				subject: {
					...section.rdfClass?.subject,
					varUri: [{ componentTipo: VAR, model: 'component_section_id' }],
				},
			},
		} as unknown as SectionPlan;
		// The subject of record 2 cannot be built; 1, 3 and 4 can — wherever 2 stands.
		for (const links of [
			[2, 3, 4],
			[3, 2, 4],
			[3, 4, 2],
		]) {
			const primary = recordOf(1, links);
			const env = envOf((n) => recordOf(n, []), { items: 5, depth: 1 });
			env.sectionPlanOfClass = () => withVar;
			const realLoad = env.loadRecord;
			env.loadRecord = async (tipo, id) => {
				const loaded = await realLoad(tipo, id);
				if (loaded !== null && Number(id) === 2) {
					(loaded as { section_id: unknown }).section_id = '';
				}
				return loaded;
			};
			const built = await buildRdfRecordGraph(env, withVar, primary);
			const outcome = rdfRecordOutcome(primary, built, null, columnOf);
			expect(built.errors.map((report) => [report.fieldId, report.cut])).toEqual([
				['zzrdl2', true],
			]);
			expect(outcome.skipped).toBeUndefined();
			expect(outcome.graph).toBe(built.graph);
			expect(subjectsOf(built.graph).sort(), `links ${links}`).toEqual(
				[1, 3, 4].map((id) => `${BASE}${id}`),
			);
		}
	});

	test('a linked record whose build THREW for a non-subject reason is a FAILURE, not a cut: held back', async () => {
		// The linked class resolves its own base (not memoized) through the
		// services record, whose read fails transiently. Only a missing subject
		// IRI is the data's own (deterministic) cut; this is a fault, so the
		// document is NOT published smaller — the previous publication stays.
		const linkedClass = {
			...section,
			rdfClass: {
				...section.rdfClass,
				subject: { baseTitle: 'linked', baseComponentTipo: 'zzrdlbase' },
			},
		} as unknown as SectionPlan;
		const primary = recordOf(1, [2]);
		const env = envOf((n) => (n === 2 ? recordOf(2, []) : null), { items: 5, depth: 1 });
		env.sectionPlanOfClass = () => linkedClass;
		env.baseMemo.set('\u0000entity|', '77');
		const realLoad = env.loadRecord;
		env.loadRecord = async (tipo, id) => {
			if (tipo === 'dd1010') throw new Error('canceling statement due to statement timeout');
			return realLoad(tipo, id);
		};
		const built = await buildRdfRecordGraph(env, section, primary);
		expect(built.errors.length).toBe(1);
		expect(built.errors[0]?.cut).toBeUndefined();
		const outcome = rdfRecordOutcome(primary, built, null, columnOf);
		expect(outcome.graph).toBeNull();
		expect(outcome.skipped?.reason).toContain('col_zzrdl2');
	});

	test('a property whose DEFINITION can never resolve publishes the document without it, reported (RDA-118)', async () => {
		const primary = recordOf(1, []);
		const failWith = async (error: Error) => {
			const env = envOf(() => null, { items: 1, depth: 1 });
			env.componentLocators = async () => {
				throw error;
			};
			const built = await buildRdfRecordGraph(env, section, primary);
			return rdfRecordOutcome(primary, built, null, columnOf);
		};
		const misconfigured = await failWith(
			new MisconfiguredFieldError('diffusion.plan_compile_failed', { message: 'names nothing' }),
		);
		expect(misconfigured.skipped).toBeUndefined();
		expect(misconfigured.graph).not.toBeNull();
		expect(misconfigured.errors[0]?.message).toContain('published with this field EMPTY');
		// CONTROL: any other throw at the same place holds it back
		expect((await failWith(new Error('timeout'))).graph).toBeNull();
	});

	test('a linked class with NO dd1010 base is a definition error, not a cut: held back', async () => {
		// The linked class's base resolves to nothing (memoized null): every linked
		// record fails its subject for a DEFINITION reason, not its own data — the
		// document is held back (a cut would publish it without those links on
		// every run).
		const linkedClass = {
			...section,
			rdfClass: {
				...section.rdfClass,
				subject: { baseTitle: 'missing', baseComponentTipo: 'zzrdlbase' },
			},
		} as unknown as SectionPlan;
		const primary = recordOf(1, [2]);
		const env = envOf((n) => (n === 2 ? recordOf(2, []) : null), { items: 5, depth: 1 });
		env.sectionPlanOfClass = () => linkedClass;
		env.baseMemo.set('zzrdlbase|missing', null);
		const built = await buildRdfRecordGraph(env, section, primary);
		expect(built.errors.length).toBe(1);
		expect(built.errors[0]?.message).toContain("no base IRI titled 'missing'");
		expect(built.errors[0]?.cut).toBeUndefined();
		const outcome = rdfRecordOutcome(primary, built, null, columnOf);
		expect(outcome.graph).toBeNull();
		expect(outcome.skipped?.reason).toContain('col_zzrdl2');
	});

	test('a publication language with no two-letter code is tagged with its three letters; the record publishes (RDA-921)', async () => {
		const withLiteral = {
			...section,
			rdfClass: {
				...section.rdfClass,
				properties: [
					{
						kind: 'literal',
						nodeTipo: 'zzrdl3',
						fieldId: 'zzrdl3',
						predicate: 'http://example.test/ns#name',
						endDdos: [],
					},
				],
			},
		} as unknown as SectionPlan;
		const primary = recordOf(1, []);
		const build = async (langs: string[]) => {
			const env = envOf(() => null, { items: 2, depth: 1 });
			env.plan.langPolicy = { langs, mainLang: 'lg-eng' };
			env.resolveField = async () =>
				langs.map((lang) => ({ kind: 'scalar', value: `name ${lang}`, lang })) as never;
			return await buildRdfRecordGraph(env, withLiteral, primary);
		};
		// Asturian and Ladino have no ISO 639-1 code; Korean has one
		const built = await build(['lg-eng', 'lg-ast', 'lg-lad', 'lg-kor']);
		expect(built.errors).toEqual([]);
		const literals = (
			built.graph.properties(`${BASE}1`).get('http://example.test/ns#name') ?? []
		).map((term) => (term.kind === 'literal' ? term.lang : term.kind));
		expect(literals.sort()).toEqual(['ast', 'en', 'ko', 'lad']);
		// a code that is no language code is still refused, by name
		const refused = await build(['lg-eng', 'lg-nolan']);
		expect(refused.errors.map((error) => error.message).join()).toContain("'lg-nolan'");
	});

	test('a property whose resolution THREW holds the record back: no graph, skipped names the column', async () => {
		const withLiteral = {
			...section,
			rdfClass: {
				...section.rdfClass,
				properties: [
					...(section.rdfClass?.properties ?? []),
					{
						kind: 'literal',
						nodeTipo: 'zzrdl3',
						fieldId: 'zzrdl3',
						predicate: 'http://example.test/ns#name',
						endDdos: [],
					},
				],
			},
		} as unknown as SectionPlan;
		const primary = recordOf(1, []);
		const env = envOf(() => null, { items: 2, depth: 1 });
		env.sectionPlanOfClass = () => withLiteral;
		env.resolveField = async () => {
			throw new Error('canceling statement due to statement timeout');
		};
		const built = await buildRdfRecordGraph(env, withLiteral, primary);
		expect(built.errors.length).toBe(1);
		const outcome = rdfRecordOutcome(primary, built, null, columnOf);
		expect(outcome.graph).toBeNull();
		expect(outcome.skipped?.reason).toContain('col_zzrdl3');
		expect(outcome.errors[0]?.message).toContain('previous publication kept');
	});

	test('an outage with only cuts still holds back (owner C49)', () => {
		const primary = recordOf(1, []);
		const built = {
			graph: { resources: () => [] } as unknown as Parameters<typeof rdfRecordOutcome>[1]['graph'],
			errors: [{ fieldId: 'zzrdl2', message: 'cut', cut: true as const }],
		};
		const outcome = rdfRecordOutcome(
			primary,
			built,
			{ sectionId: 1, reason: 'zenon down' },
			columnOf,
		);
		expect(outcome.graph).toBeNull();
		expect(outcome.skipped?.reason).toBe('zenon down');
	});
});

describe('the rdf ceilings are operator keys (RCY-247, E2)', () => {
	const children = childDriver('dedalo-rdf-ceilings');
	afterAll(() => children.dispose());

	test('catalog: both declared, defaults 1000 / 10 000, never below 1', () => {
		expect(CONFIG_CATALOG.DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING).toMatchObject({
			type: 'number',
			default: 1000,
			clamp: { min: 1 },
		});
		expect(CONFIG_CATALOG.DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING).toMatchObject({
			type: 'number',
			default: 10_000,
			clamp: { min: 1 },
		});
	});

	test('a CHILD with both keys set: the run env (rdfGraphEnvOf) carries the configured values; 0 is clamped to 1', async () => {
		const driver = `
import { rdfGraphEnvOf } from ${repoModule('src/diffusion/resolve/resolver.ts')};
const env = rdfGraphEnvOf({ plan: { sections: [] }, maxLevels: 2, rdfBaseMemo: new Map() } as never);
console.log(JSON.stringify({ skip: env.linkSkipCeiling, doc: env.documentRecordCeiling }));
`;
		const set = await children.run('env.ts', driver, {
			DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING: '7',
			DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING: '11',
		});
		expect(set.exitCode).toBe(0);
		expect(JSON.parse(set.stdout.trim().split('\n').at(-1) as string)).toEqual({
			skip: 7,
			doc: 11,
		});
		const clamped = await children.run('env.ts', driver, {
			DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING: '0',
			DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING: '-5',
		});
		expect(JSON.parse(clamped.stdout.trim().split('\n').at(-1) as string)).toEqual({
			skip: 1,
			doc: 1,
		});
	}, 60_000);
});
