/**
 * RCY-247 — rdf link inlining is DEPTH-bounded by the plan's levels, and its
 * scan and document are ceiling-bounded. A self-linking class (person →
 * related persons, term → related term: ordinary heritage modelling) inlined
 * the whole connected component into every primary document: `levels` capped
 * only the BREADTH of each link. Measured as work: records loaded and subjects
 * built for one document over a long self-linked chain.
 */
import { describe, expect, test } from 'bun:test';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import type { SectionPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildRdfRecordGraph,
	RDF_DOCUMENT_RECORD_CEILING,
	RDF_LINK_SKIP_CEILING,
	type RdfGraphEnv,
} from '../../src/diffusion/resolve/rdf_graph.ts';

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
		isPublishable: async () => true,
		linkAllowed: async () => true,
		iriTitles: async () => new Map<string, string>(),
		baseMemo: new Map<string, string | null>([['zzrdlbase|self', BASE]]),
		maxLinkItems: levels.items,
		maxLinkDepth: levels.depth,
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
