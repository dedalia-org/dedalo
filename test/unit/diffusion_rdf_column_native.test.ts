/**
 * RDF IN A COLUMN (`parser_global::rdf_document`, WC-2026-12-28-rdf-document-column): a table
 * column holds the document the RDF element of the same domain writes to the record's file.
 *
 * THE SITUATION IS BUILT: the zzdif scratch domain (test/helpers/zzdif_diffusion_domain.ts) and its
 * publication-services record. The host is its sql element with ONE table repointed, in memory, at
 * the RDF type section: a plain title column and the RDF column. Nothing is written to the ontology.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { parserOptionProblem } from '../../src/diffusion/parsers/option_rules.ts';
import { compileElementPlan, validateElementPlan } from '../../src/diffusion/plan/compile.ts';
import { planFingerprint } from '../../src/diffusion/plan/fingerprint.ts';
import type { PublicationPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { RdfNamespaceTable } from '../../src/diffusion/resolve/rdf_graph_ir.ts';
import { type ResolvedBatch, resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import { serialiseRdfXml } from '../../src/diffusion/writers/rdf_xml_serialiser.ts';
import {
	ensureRdfServicesRecord,
	removeRdfServicesRecord,
} from '../helpers/rdf_services_fixture.ts';
import {
	dropZzdifDomain,
	ensureZzdifDomain,
	ZZDIF_CODE_COLUMN,
	ZZDIF_DOMAIN_NAME,
	ZZDIF_ELEMENT,
	ZZDIF_FILE_ELEMENT,
	ZZDIF_FILE_FORMAT,
	ZZDIF_LINKED_SECTION,
	ZZDIF_RDF_BASES,
	ZZDIF_RDF_BROKEN_ELEMENT,
	ZZDIF_RDF_ELEMENT,
	ZZDIF_RDF_REFERENCED_BY_PROPERTY,
	ZZDIF_RDF_SERVICE_TYPE,
	ZZDIF_RDF_TYPE_IDS,
	ZZDIF_RDF_TYPE_SECTION,
	ZZDIF_RDF_TYPE_TITLE,
	ZZDIF_TABLE,
	ZZDIF_TITLE_COLUMN,
} from '../helpers/zzdif_diffusion_domain.ts';

const HOST_TABLE = ZZDIF_TABLE;
const TITLE_COLUMN = ZZDIF_TITLE_COLUMN;
const RDF_COLUMN = ZZDIF_CODE_COLUMN;
/** Tipos no node of the domain has. */
const [ALIAS, OTHER_ALIAS, ABSENT] = [1, 2, 3].map((n) => `${ZZDIF_RDF_ELEMENT}${n}`) as [
	string,
	string,
	string,
];
const FULL_TYPE = ZZDIF_RDF_TYPE_IDS[0];
const RUN_STARTED_AT = 1_700_000_000;
const RDF_FN = 'parser_global::rdf_document';

type Json = Record<string, unknown>;
let domain: VirtualDiffusionTree;

const rdfStep = (elementTipo: unknown = ZZDIF_RDF_ELEMENT): Json => ({
	fn: RDF_FN,
	options: { diffusion_element_tipo: elementTipo },
});

/** The domain with the host table over the type section, holding the title and the RDF column. */
function hostTree(process: Json = { parser: [rdfStep()] }, others: Record<string, Json> = {}) {
	const processes: Record<string, Json> = {
		[TITLE_COLUMN]: {
			ddo_map: [{ tipo: ZZDIF_RDF_TYPE_TITLE, section_tipo: 'self', parent: 'self' }],
		},
		[RDF_COLUMN]: process,
		...others,
	};
	return {
		...domain,
		nodes: domain.nodes.map((node) =>
			node.tipo === HOST_TABLE
				? {
						...node,
						properties: null,
						relatedSections: [ZZDIF_RDF_TYPE_SECTION],
						directChildrenTipos: [TITLE_COLUMN, RDF_COLUMN],
					}
				: node,
		),
		index: {
			...domain.index,
			nodeOf: async (tipo: string) => {
				const node = await domain.index.nodeOf(tipo);
				const replaced = processes[tipo];
				if (node === null || replaced === undefined) return node;
				return { ...node, properties: { ...node.properties, process: replaced } };
			},
		},
	} satisfies VirtualDiffusionTree;
}

/** The tree with the RDF element published through aliases, as an installation's domain does. */
function aliased(tree: VirtualDiffusionTree, ...aliases: string[]): VirtualDiffusionTree {
	const nodes = tree.nodes.flatMap((node) => {
		const names = node.tipo === ZZDIF_RDF_ELEMENT ? aliases : [aliases[0] as string];
		return names.map((alias) => ({
			...node,
			...(node.tipo === ZZDIF_RDF_ELEMENT
				? {
						tipo: alias,
						model: 'diffusion_element_alias',
						realTipo: ZZDIF_RDF_ELEMENT,
						isAlias: true,
					}
				: {}),
			parents: node.parents.map((item) =>
				item.tipo === ZZDIF_RDF_ELEMENT
					? {
							...item,
							tipo: alias,
							model: 'diffusion_element_alias',
							realTipo: ZZDIF_RDF_ELEMENT,
						}
					: item,
			),
		}));
	});
	return { ...tree, nodes };
}

async function run(
	plan: PublicationPlan,
	tree: VirtualDiffusionTree,
	maxLevels = 1,
): Promise<ResolvedBatch[]> {
	const batches: ResolvedBatch[] = [];
	for await (const batch of resolvePublication(plan, {
		sectionTipo: ZZDIF_RDF_TYPE_SECTION,
		runStartedAt: RUN_STARTED_AT,
		tree,
		maxLevels,
	})) {
		batches.push(batch);
	}
	return batches;
}

/** The host's run: every value of a column by record, its report and its held-back records. */
async function published(tree: VirtualDiffusionTree, maxLevels = 1) {
	const plan = await compileElementPlan(ZZDIF_ELEMENT, { tree });
	const [title, rdf] = [TITLE_COLUMN, RDF_COLUMN].map(
		(tipo) => plan.sections[0]?.fields.find((field) => field.id === tipo)?.columnName ?? '',
	) as [string, string];
	const batches = await run(plan, tree, maxLevels);
	const rows = batches.flatMap((batch) => batch.rows);
	const valuesOf = (column: string, id: number) =>
		rows.filter((row) => Number(row.sectionId) === id).map((row) => row.columns[column]);
	return {
		plan,
		titles: (id: number) => valuesOf(title, id),
		documents: (id: number) => valuesOf(rdf, id),
		errors: batches.flatMap((batch) => batch.errors),
		skipped: batches.flatMap((batch) => batch.skipped).map((entry) => Number(entry.sectionId)),
	};
}

/** The document the RDF element itself writes for a record. */
async function fileDocument(tree: VirtualDiffusionTree, id: number): Promise<string> {
	const plan = await compileElementPlan(ZZDIF_RDF_ELEMENT, { tree });
	const batches = await run(plan, tree, plan.recursion.maxLevels);
	const graphs = batches.flatMap((batch) => batch.graphs ?? []);
	const document = graphs.find((entry) => Number(entry.sectionId) === id);
	if (document === undefined) throw new Error(`the rdf element publishes no document for ${id}`);
	return serialiseRdfXml(document.graph, new RdfNamespaceTable(plan.rdf?.namespaces ?? []));
}

async function errorsOf(tree: VirtualDiffusionTree): Promise<string> {
	const report = await validateElementPlan(ZZDIF_ELEMENT, { tree });
	expect(report.result).toBeNull();
	return report.errors.join('\n');
}

beforeAll(async () => {
	await ensureZzdifDomain();
	await ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES);
	const built = await buildVirtualDiffusionTree(ZZDIF_DOMAIN_NAME);
	if (built === null) throw new Error(`no dd1190 domain node is named '${ZZDIF_DOMAIN_NAME}'`);
	domain = built;
});

afterAll(async () => {
	await removeRdfServicesRecord();
	await dropZzdifDomain();
});

describe('the column holds the RDF document of the record', () => {
	test('byte for byte what the element writes to its file, the same in every language row', async () => {
		const tree = hostTree();
		const { documents, titles, errors } = await published(tree);
		const expected = await fileDocument(tree, FULL_TYPE);
		expect(expected).toContain('<nmo:TypeSeriesItem rdf:about="https://example.test/type/');
		const values = documents(FULL_TYPE);
		expect(values.length).toBeGreaterThan(1);
		expect(new Set(values)).toEqual(new Set([expected]));
		expect(titles(FULL_TYPE).some((title) => title !== null)).toBe(true);
		expect(errors).toEqual([]);
	});

	test('a shallow run does not shorten it: links go as deep as the installation says', async () => {
		const tree = hostTree();
		const { documents } = await published(tree, 0);
		expect(documents(FULL_TYPE)[0]).toBe(await fileDocument(tree, FULL_TYPE));
	});

	test('a record the RDF class does not publish leaves the column empty and the row published', async () => {
		const tree = hostTree();
		const plan = await compileElementPlan(ZZDIF_ELEMENT, { tree });
		const section = plan.embeddedRdf?.[ZZDIF_RDF_ELEMENT]?.sections.find(
			(entry) => entry.sectionTipo === ZZDIF_RDF_TYPE_SECTION,
		);
		if (section === undefined) throw new Error('the plan embeds no type section');
		section.publishable = false;
		const batches = await run(plan, tree);
		const rows = batches.flatMap((batch) => batch.rows);
		const column = plan.sections[0]?.fields[1]?.columnName ?? '';
		expect(rows.length).toBeGreaterThan(0);
		expect(new Set(rows.map((row) => row.columns[column] ?? null))).toEqual(new Set([null]));
	});

	test('the fingerprint of a resumed run ignores the embedded plan id and sees its content', async () => {
		const tree = hostTree();
		const plan = await compileElementPlan(ZZDIF_ELEMENT, { tree });
		const rdf = plan.embeddedRdf?.[ZZDIF_RDF_ELEMENT] as PublicationPlan;
		const withRdf = (changes: Partial<PublicationPlan>) =>
			planFingerprint({ ...plan, embeddedRdf: { [ZZDIF_RDF_ELEMENT]: { ...rdf, ...changes } } });
		const first = await planFingerprint(plan);
		expect(await withRdf({ planId: 'another process' })).toBe(first);
		expect(await withRdf({ recursion: { maxLevels: 9 } })).not.toBe(first);
	});
});

describe('the element the option names', () => {
	test('the real element is found through the alias the domain publishes', async () => {
		const tree = aliased(hostTree(), ALIAS);
		const plan = await compileElementPlan(ZZDIF_ELEMENT, { tree });
		expect(plan.sections[0]?.fields[1]?.rdfElementTipo).toBe(ALIAS);
		expect(Object.keys(plan.embeddedRdf ?? {})).toEqual([ALIAS]);
	});

	test('two aliases of it are ambiguous: refused, both named', async () => {
		expect(await errorsOf(aliased(hostTree(), ALIAS, OTHER_ALIAS))).toContain(
			`has several aliases in the domain (${ALIAS}, ${OTHER_ALIAS}); name one`,
		);
	});

	test('outside the domain: the column publishes empty, and the plan reports it', async () => {
		const { plan, documents, titles, skipped } = await published(
			hostTree({ parser: [rdfStep(ABSENT)] }),
		);
		expect(plan.degradations).toMatchObject([
			{ fieldId: RDF_COLUMN, reason: 'rdf_element_not_in_domain' },
		]);
		expect(documents(FULL_TYPE).every((value) => value === null || value === undefined)).toBe(true);
		expect(titles(FULL_TYPE).length).toBeGreaterThan(0);
		expect(skipped).toEqual([]);
	});

	test('one that does not compile, is no RDF element or lacks the section refuses the host', async () => {
		const broken = await errorsOf(hostTree({ parser: [rdfStep(ZZDIF_RDF_BROKEN_ELEMENT)] }));
		expect(broken).toContain(`RDF element '${ZZDIF_RDF_BROKEN_ELEMENT}' does not compile: `);
		expect(broken).toContain('undeclared:title');
		expect(await errorsOf(hostTree({ parser: [rdfStep(ZZDIF_FILE_ELEMENT)] }))).toContain(
			`element '${ZZDIF_FILE_ELEMENT}' is not an RDF element (type '${ZZDIF_FILE_FORMAT}')`,
		);
		const elsewhere = hostTree();
		const nodes = elsewhere.nodes.map((node) =>
			node.tipo === HOST_TABLE ? { ...node, relatedSections: [ZZDIF_LINKED_SECTION] } : node,
		);
		expect(await errorsOf({ ...elsewhere, nodes })).toContain(
			`has no class for the section '${ZZDIF_LINKED_SECTION}'`,
		);
	});
});

describe('the document is the column’s only source', () => {
	test('a second parser step, a ddo_map or another output format is refused, naming the field', async () => {
		const second = { fn: 'parser_text::strip_html', options: {} };
		const ddo_map = [{ tipo: ZZDIF_RDF_TYPE_TITLE, section_tipo: 'self', parent: 'self' }];
		const cases: [Json, string][] = [
			[{ parser: [rdfStep(), second] }, 'must be the only parser step'],
			[{ parser: [rdfStep()], ddo_map }, 'remove the ddo_map'],
			[{ parser: [rdfStep()], output_format: 'json' }, "'output_format' must be 'string'"],
			[{ parser: { fn: RDF_FN } }, "option 'diffusion_element_tipo'"],
			[{ parser: [rdfStep('Nomisma')] }, 'must be the tipo of an RDF element'],
		];
		for (const [process, message] of cases) {
			const errors = await errorsOf(hostTree(process));
			expect(errors).toContain(`field '${RDF_COLUMN}'`);
			expect(errors).toContain(message);
		}
	});

	test('the option is required and must be a tipo', () => {
		for (const bad of [undefined, null, '', 5, 'test', '150', 'test 150', 'test150;']) {
			expect(parserOptionProblem(RDF_FN, { diffusion_element_tipo: bad })).toContain(RDF_FN);
		}
		expect(parserOptionProblem(RDF_FN, undefined)).toContain('diffusion_element_tipo');
		expect(parserOptionProblem(RDF_FN, { diffusion_element_tipo: ZZDIF_RDF_ELEMENT })).toBeNull();
	});
});

describe('a document that cannot be built', () => {
	test('no base IRI for the record: the row publishes, the column empty and reported', async () => {
		await removeRdfServicesRecord();
		try {
			const { documents, titles, errors, skipped } = await published(hostTree());
			expect(documents(FULL_TYPE).every((value) => value === null || value === undefined)).toBe(
				true,
			);
			expect(titles(FULL_TYPE).length).toBeGreaterThan(0);
			expect(skipped).toEqual([]);
			expect(errors[0]?.message).toContain('no base IRI titled');
			expect(errors[0]?.message).toContain('EMPTY until its definition is corrected');
		} finally {
			await ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES);
		}
	});

	test('a property that fails to resolve holds the row back: the published one stays', async () => {
		const tree = hostTree();
		const plan = await compileElementPlan(ZZDIF_ELEMENT, { tree });
		const property = plan.embeddedRdf?.[ZZDIF_RDF_ELEMENT]?.sections
			.flatMap((section) => section.fields)
			.find((field) => field.id === ZZDIF_RDF_REFERENCED_BY_PROPERTY);
		const step = property?.sourceChain[0];
		if (step === undefined) throw new Error('the property has no chain');
		// a component fn nothing implements: the property throws at run time
		Object.assign(step, { kind: 'component', model: 'component_input_text', fn: 'zz_unported' });
		const batches = await run(plan, tree);
		expect(batches.flatMap((batch) => batch.rows)).toEqual([]);
		const skipped = batches.flatMap((batch) => batch.skipped);
		expect(skipped.map((entry) => Number(entry.sectionId))).toContain(FULL_TYPE);
		const message = batches.flatMap((batch) => batch.errors)[0]?.message ?? '';
		expect(message).toContain('row SKIPPED');
	});
});
