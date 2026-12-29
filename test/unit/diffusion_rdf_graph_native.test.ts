/**
 * RDF GRAPH INTERPRETATION (T1-4 / O09) — the rdf element publishes the
 * record's LINKED-DATA GRAPH, end to end on the suite database:
 * compileElementPlan → resolvePublication → the rdf writer, and `runJob` once.
 *
 * THE SITUATION IS BUILT, never read from an install: the zzdif scratch domain
 * (test/helpers/zzdif_diffusion_domain.ts) carries an rdf element with a
 * `nmo:TypeSeriesItem` class over its type section and a `nmo:NumismaticObject`
 * class over its object section, one property per process type, and the records; the
 * dd1010 publication-services record its subject IRIs come from is created by
 * test/helpers/rdf_services_fixture.ts under its own service type and swept.
 * IRIs are test IRIs (example.test / nomisma.test).
 *
 * RED ON THE PRE-T1-4 TREE: the element compiled to plain columns, the plan
 * carried no `rdf` element and no class graph, the resolver emitted rows, and
 * the writer printed `urn:dedalo:record:<tipo>:<id>` subjects with one plain
 * literal per column — no base IRI, no resource, no datatype, no nesting, no
 * linked record, no refusal.
 *
 * Deliberate divergences from PHP: WC-2026-11-12-rdf-graph-interpretation.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	activityTable,
	DIFFUSION_ACTION,
	diffusionActionContains,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	claimNextQueuedJob,
	deleteJobsForTests,
	enqueueDiffusionJob,
	getJobById,
	listActiveJobs,
} from '../../src/diffusion/jobs/queue.ts';
import { pauseScheduler, resumeScheduler } from '../../src/diffusion/jobs/scheduler.ts';
import type { MetaValueIR, ValueMeta } from '../../src/diffusion/parsers/types.ts';
import { bumpOntologyRevision } from '../../src/diffusion/plan/cache.ts';
import {
	compileElementPlan,
	PlanCompileError,
	validateElementPlan,
} from '../../src/diffusion/plan/compile.ts';
import type { PublicationPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { __test, fillTemplate } from '../../src/diffusion/resolve/rdf_graph.ts';
import { RdfNamespaceTable } from '../../src/diffusion/resolve/rdf_graph_ir.ts';
import { type ResolvedBatch, resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import { runJob } from '../../src/diffusion/runner.ts';
import { rdfRecordFileName } from '../../src/diffusion/writers/rdf.ts';
import { serialiseRdfXml } from '../../src/diffusion/writers/rdf_xml_serialiser.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import {
	ensureRdfServicesRecord,
	removeRdfServicesRecord,
} from '../helpers/rdf_services_fixture.ts';
import {
	dropZzdifDomain,
	ensureZzdifDomain,
	ZZDIF_DOMAIN_NAME,
	ZZDIF_ELEMENT,
	ZZDIF_RDF_BASES,
	ZZDIF_RDF_BROKEN_ELEMENT,
	ZZDIF_RDF_CODE_COMPONENT,
	ZZDIF_RDF_ELEMENT,
	ZZDIF_RDF_EX_NAMESPACE,
	ZZDIF_RDF_LINK_COMPONENT,
	ZZDIF_RDF_OBJECT_CLASS,
	ZZDIF_RDF_OBJECT_SECTION,
	ZZDIF_RDF_OBJECT_TITLE,
	ZZDIF_RDF_REFERENCED_BY_PROPERTY,
	ZZDIF_RDF_RELATION_LIST,
	ZZDIF_RDF_SERVICE_NAME,
	ZZDIF_RDF_SERVICE_TYPE,
	ZZDIF_RDF_TYPE_CLASS,
	ZZDIF_RDF_TYPE_IDS,
	ZZDIF_RDF_TYPE_SECTION,
	ZZDIF_RDF_TYPE_TITLE,
	ZZDIF_RDF_UNPUBLISHABLE_OBJECT,
	ZZDIF_TITLE_COLUMN,
} from '../helpers/zzdif_diffusion_domain.ts';

const RUN_STARTED_AT = 1_751_700_000;
const OWNER = -1;
const [FULL_TYPE, MINIMAL_TYPE] = ZZDIF_RDF_TYPE_IDS;

/**
 * The full type record's document, PINNED (maxLevels 1). Every rule the graph
 * builder ports has a line here — read it as the specification:
 * - subject = the dd1010 base titled with the class name + var_uri `code`;
 * - dc:title (dcterms IRI, EasyRdf's `dc` prefix) one literal PER LANG the
 *   record carries, tags stripped; ex:label text_format with the eng slot of
 *   the untranslated `${b}` filled from the main lang, its two values joined by ' | '; ex:note php_formula
 *   {type:'empty'} on an empty condition;
 * - nmo:hasMint the stored IRI CONTAINING the `nomisma` base, case-insensitively
 *   (the other IRI ignored); start/end years typed gYear in their CANONICAL
 *   lexical form (`-25` → `-0025`, `10` → `0010` — owner C12,
 *   WC-2026-11-13-rdf-canonical-xsd-lexical; PHP wrote the bare cast); the
 *   2.5 weight a decimal; ex:id the section_id; ex:seeAlso `<nomisma base><code>`;
 * - nmo:hasObverse NESTS its portal resource (`#obverse` fragment last); the
 *   empty hasReverse portal produces NOTHING;
 * - void:inDataset a standalone typed resource with an empty body, at the base IRI ALONE: one
 *   dataset for every record, never one per section_id;
 * - the `rdf` link inlines the FIRST PUBLISHABLE linked object only (941102 is
 *   unpublishable and extends the cap), whose own link back to this type is
 *   the cycle — not rebuilt;
 * - ex:referencedBy (owner C14, WC-2026-11-13-rdf-relation-list-config): the
 *   relation_list ddo with `config {section_filter:[zzdif140],
 *   component_filter:[zzdif142]}` publishes the referrers' ids as literals —
 *   941101 only (941103 points through zzdif145, filtered out); lang-tagged
 *   like every lang-null literal (divergence 3 of WC-2026-11-12-rdf-graph-interpretation).
 */
const FULL_TYPE_DOCUMENT = `<?xml version="1.0" encoding="utf-8" ?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
         xmlns:nmo="http://nomisma.org/ontology#"
         xmlns:dc="http://purl.org/dc/terms/"
         xmlns:ex="http://example.test/ex#"
         xmlns:void="http://rdfs.org/ns/void#">

  <nmo:TypeSeriesItem rdf:about="https://example.test/type/type-1">
    <dc:title xml:lang="es">Denario ibérico</dc:title>
    <dc:title xml:lang="en">Iberian denarius</dc:title>
    <ex:label xml:lang="es">Denario ibérico / Cabeza | Jinete</ex:label>
    <ex:label xml:lang="en">Iberian denarius / Cabeza | Jinete</ex:label>
    <ex:note xml:lang="es">type-1</ex:note>
    <nmo:hasMint rdf:resource="http://NOMISMA.test/id/castulo"/>
    <nmo:hasStartDate rdf:datatype="http://www.w3.org/2001/XMLSchema#gYear">-0025</nmo:hasStartDate>
    <nmo:hasEndDate rdf:datatype="http://www.w3.org/2001/XMLSchema#gYear">0010</nmo:hasEndDate>
    <nmo:hasWeight rdf:datatype="http://www.w3.org/2001/XMLSchema#decimal">2.5</nmo:hasWeight>
    <ex:id>941001</ex:id>
    <ex:seeAlso rdf:resource="http://nomisma.test/id/type-1"/>
    <nmo:hasObverse>
      <rdf:Description rdf:about="https://example.test/type/type-1#obverse">
        <ex:legend xml:lang="es">Cabeza | Jinete</ex:legend>
      </rdf:Description>
    </nmo:hasObverse>

    <ex:referencedBy xml:lang="es">941101</ex:referencedBy>
  </nmo:TypeSeriesItem>

  <void:inDataset rdf:about="https://example.test/dataset/">
  </void:inDataset>

  <nmo:NumismaticObject rdf:about="https://example.test/object/941101">
    <dc:title xml:lang="es">Moneda 941101</dc:title>
    <nmo:hasWeight rdf:datatype="http://www.w3.org/2001/XMLSchema#integer">1</nmo:hasWeight>
  </nmo:NumismaticObject>

</rdf:RDF>
`;

let tree: VirtualDiffusionTree;
let plan: PublicationPlan;
let filesRoot: string | undefined;
const savedEnv: Record<string, string | undefined> = {};
const createdJobIds: string[] = [];

function setEnv(key: string, value: string): void {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	process.env[key] = value;
}

/**
 * The shared ACL fixture's non-admin user, granted the TYPE section only (by
 * this file): it may diffuse its own types, it may NOT read the objects.
 */
const SCOPED: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};

async function grantTypeSectionToScopedProfile(): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_profiles
		 SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), '{dd774}', COALESCE(misc->'dd774', '[]'::jsonb) || $2::text::jsonb)
		 WHERE section_tipo = 'dd234' AND section_id = $1`,
		[
			ACL_NON_ADMIN_PROFILE_ID,
			encodeForJsonb([
				{ id: 90, tipo: ZZDIF_RDF_TYPE_SECTION, section_tipo: ZZDIF_RDF_TYPE_SECTION, value: 2 },
			]),
		],
	);
	clearAclIdentityCaches();
}

/** The domain tree with one node's `process` replaced, in memory only. */
function withProcess(target: string, process: Record<string, unknown>): VirtualDiffusionTree {
	return {
		...tree,
		index: {
			...tree.index,
			nodeOf: async (tipo) => {
				const node = await tree.index.nodeOf(tipo);
				if (tipo !== target || node === null) return node;
				return { ...node, properties: { ...node.properties, process } };
			},
		},
	};
}

const withReferencedBy = (ddo_map: Record<string, unknown>[]): VirtualDiffusionTree =>
	withProcess(ZZDIF_RDF_REFERENCED_BY_PROPERTY, { ddo_map });

const referencedByField = (compiled: PublicationPlan) =>
	compiled.sections
		.flatMap((section) => section.fields)
		.find((field) => field.id === ZZDIF_RDF_REFERENCED_BY_PROPERTY);

/** The objects' title component, and a relation_list ddo narrowed by a stored filter. */
const OBJECT_TITLE = ZZDIF_RDF_OBJECT_TITLE;
const SERVICE_FILTER_DDO = {
	tipo: ZZDIF_RDF_RELATION_LIST,
	section_tipo: 'self',
	parent: 'self',
	section_filter: [ZZDIF_RDF_OBJECT_SECTION],
	service_filter: { component_tipo: 'dd1578', title: 'ex:referencedBy', id: 'allowed' },
};

async function resolveTypes(
	maxLevels: number,
	principal?: Principal,
	ofPlan: PublicationPlan = plan,
	ofTree: VirtualDiffusionTree = tree,
): Promise<ResolvedBatch[]> {
	const batches: ResolvedBatch[] = [];
	for await (const batch of resolvePublication(ofPlan, {
		sectionTipo: ZZDIF_RDF_TYPE_SECTION,
		runStartedAt: RUN_STARTED_AT,
		tree: ofTree,
		maxLevels,
		...(principal !== undefined ? { principal } : {}),
	})) {
		batches.push(batch);
	}
	return batches;
}

function documentsOf(batches: ResolvedBatch[]): Map<number, string> {
	const namespaces = new RdfNamespaceTable(plan.rdf?.namespaces ?? []);
	const documents = new Map<number, string>();
	for (const batch of batches) {
		for (const document of batch.graphs ?? []) {
			documents.set(Number(document.sectionId), serialiseRdfXml(document.graph, namespaces));
		}
	}
	return documents;
}

function typeSectionPlan(): SectionPlan {
	const section = plan.sections.find((entry) => entry.sectionTipo === ZZDIF_RDF_TYPE_SECTION);
	if (section === undefined) throw new Error('the rdf plan has no type section');
	return section;
}

async function deleteActivityRows(): Promise<void> {
	await sql.unsafe(
		`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
		   AND relation->'dd1763'->0->>'section_tipo' = $1`,
		[ZZDIF_RDF_TYPE_SECTION],
	);
}

beforeAll(async () => {
	await ensureDiffusionScratchTables();
	pauseScheduler();
	await ensureZzdifDomain();
	await ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES);
	await installAclIdentityFixture();
	await grantTypeSectionToScopedProfile();
	const built = await buildVirtualDiffusionTree(ZZDIF_DOMAIN_NAME);
	if (built === null) throw new Error(`no dd1190 domain node is named '${ZZDIF_DOMAIN_NAME}'`);
	tree = built;
	plan = await compileElementPlan(ZZDIF_RDF_ELEMENT, { tree });
});

/** TOTAL teardown: every step runs; failures are rethrown together. */
afterAll(async () => {
	const failures: unknown[] = [];
	const step = async (run: () => unknown): Promise<void> => {
		try {
			await run();
		} catch (error) {
			failures.push(error);
		}
	};
	await step(() => deleteJobsForTests(createdJobIds));
	await step(() => deleteActivityRows());
	await step(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	await step(() => bumpOntologyRevision());
	await step(() => resumeScheduler());
	await step(() => {
		if (filesRoot !== undefined) rmSync(filesRoot, { recursive: true, force: true });
	});
	await step(() => removeRdfServicesRecord());
	await step(async () => {
		await removeAclIdentityFixture();
		clearAclIdentityCaches();
	});
	await step(async () => {
		const residue = await dropZzdifDomain();
		if (residue !== 0) throw new Error(`zzdif situation residue after drop: ${residue} rows`);
	});
	if (failures.length > 0) throw failures[0];
});

describe('compile: an rdf element compiles to a GRAPH plan', () => {
	test('the element carries its xmlns (properties.diffusion.xmlns) and service type', () => {
		expect(plan.format).toBe('rdf');
		// in STORED order: jsonb keeps object keys shortest-first, never the author's
		expect(plan.rdf).toEqual({
			namespaces: [
				['ex', ZZDIF_RDF_EX_NAMESPACE],
				['nmo', 'http://nomisma.org/ontology#'],
				['void', 'http://rdfs.org/ns/void#'],
			],
			serviceType: String(ZZDIF_RDF_SERVICE_TYPE),
		});
		expect(plan.warnings).toEqual([]);
	});

	test('each owl:Class is a section with its class graph; every process type compiles', () => {
		const type = typeSectionPlan();
		expect(type.tableName).toBe('nmo:TypeSeriesItem');
		expect(type.rdfClass?.classTipo).toBe(ZZDIF_RDF_TYPE_CLASS);
		expect(type.rdfClass?.typeUri).toBe('http://nomisma.org/ontology#TypeSeriesItem');
		expect(type.rdfClass?.subject).toEqual({
			baseTitle: 'nmo:TypeSeriesItem',
			baseComponentTipo: 'dd1014',
			varUri: [{ componentTipo: ZZDIF_RDF_CODE_COMPONENT, model: 'component_input_text' }],
		});
		expect(type.rdfClass?.properties.map((property) => property.kind)).toEqual([
			'literal',
			'literal',
			'literal',
			'data_uri',
			'data_date',
			'data_date',
			'data_number',
			'section_id',
			'resource_link',
			'portal',
			'portal',
			'typed_resource',
			'link',
			'literal',
		]);
		const object = plan.sections.find((entry) => entry.sectionTipo === ZZDIF_RDF_OBJECT_SECTION);
		expect(object?.rdfClass?.classTipo).toBe(ZZDIF_RDF_OBJECT_CLASS);
		expect(object?.rdfClass?.properties.map((property) => property.kind)).toEqual([
			'literal',
			'data_number',
			'link',
		]);
	});

	test('C14: a relation_list ddo `config` compiles into the hop filters (section_filter / component_filter)', () => {
		// Owner C14 (WC-2026-11-13-rdf-relation-list-config): RED before — the
		// compiler refused the element ("declares a relation_list 'config' … not ported").
		const field = typeSectionPlan().fields.find(
			(candidate) => candidate.id === ZZDIF_RDF_REFERENCED_BY_PROPERTY,
		);
		expect(field?.sourceChain).toEqual([
			{
				kind: 'relation-hop',
				tipo: ZZDIF_RDF_RELATION_LIST,
				model: 'relation_list',
				sectionTipo: ZZDIF_RDF_TYPE_SECTION,
				sectionFilter: [ZZDIF_RDF_OBJECT_SECTION],
				componentFilter: [ZZDIF_RDF_LINK_COMPONENT],
			},
		]);
	});

	test('RDA-1349: a property whose ddo hangs under a parent the map never reaches is named, as a column is', async () => {
		expect(plan.degradations).toEqual([]); // control: the shipped-shape element reports nothing
		const lost = 'zzrdfnoparent1';
		const broken: VirtualDiffusionTree = {
			...tree,
			index: {
				...tree.index,
				nodeOf: async (tipo) => {
					const node = await tree.index.nodeOf(tipo);
					if (tipo !== ZZDIF_RDF_REFERENCED_BY_PROPERTY || node === null) return node;
					const process = node.properties?.process as { ddo_map: Record<string, unknown>[] };
					const ddo_map = process.ddo_map.map((ddo) => ({ ...ddo, parent: lost }));
					return { ...node, properties: { ...node.properties, process: { ...process, ddo_map } } };
				},
			},
		};
		const compiled = await compileElementPlan(ZZDIF_RDF_ELEMENT, { tree: broken });
		expect(compiled.degradations).toMatchObject([
			{
				fieldId: ZZDIF_RDF_REFERENCED_BY_PROPERTY,
				reason: 'unreachable_ddo',
				ddoTipo: ZZDIF_RDF_RELATION_LIST,
			},
		]);
		expect(compiled.degradations[0]?.message).toContain(`parent '${lost}'`);
	});

	test('service_filter compiles into the hop; the PHP config, a wrong shape, holder or model is refused', async () => {
		const compiled = await compileElementPlan(ZZDIF_RDF_ELEMENT, {
			tree: withReferencedBy([SERVICE_FILTER_DDO]),
		});
		expect(referencedByField(compiled)?.sourceChain[0]).toMatchObject({
			kind: 'relation-hop',
			sectionFilter: [ZZDIF_RDF_OBJECT_SECTION],
			serviceFilter: { componentTipo: 'dd1578', title: 'ex:referencedBy', id: 'allowed' },
		});
		const refusal = async (ddo: Record<string, unknown>): Promise<string> => {
			const report = await validateElementPlan(ZZDIF_RDF_ELEMENT, {
				tree: withReferencedBy([ddo]),
			});
			expect(report.result).toBeNull();
			return report.errors.join('\n');
		};
		const { service_filter, ...plain } = SERVICE_FILTER_DDO;
		const php = { section_tipo: 'dd1010', process_fn: 'filter_locators', ...service_filter };
		expect(await refusal({ ...plain, config: php })).toContain("as the ddo key 'service_filter'");
		expect(await refusal({ ...plain, service_filter: { title: 'x', id: 'y' } })).toContain(
			'must be {component_tipo, title, id}',
		);
		expect(
			await refusal({ ...plain, service_filter: { ...service_filter, limit: '1' } }),
		).toContain('must be {component_tipo, title, id}');
		expect(
			await refusal({ ...plain, service_filter: { ...service_filter, component_tipo: 'dd1014' } }),
		).toContain('must be a component_json (got component_iri)');
		expect(await refusal({ ...SERVICE_FILTER_DDO, tipo: ZZDIF_RDF_TYPE_TITLE })).toContain(
			'is honoured on a relation_list ddo only',
		);
	});

	test('service_filter outside an rdf element is refused: a column has no publication service', async () => {
		const report = await validateElementPlan(ZZDIF_ELEMENT, {
			tree: withProcess(ZZDIF_TITLE_COLUMN, { ddo_map: [SERVICE_FILTER_DDO] }),
		});
		expect(report.errors.join('\n')).toContain('is honoured in an RDF element only');
	});

	test('a malformed rdf element is REFUSED, every reason named at once', async () => {
		let caught: unknown;
		try {
			await compileElementPlan(ZZDIF_RDF_BROKEN_ELEMENT, { tree });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PlanCompileError);
		const errors = (caught as PlanCompileError).compileErrors.join('\n');
		for (const reason of [
			"top-level 'xmlns' is the v6 spelling",
			'missing properties.diffusion.service_type',
			'(nmo:NoSubject) → section',
			"'undeclared:title' is not an expandable QName",
			'get_data_date needs process.get_date',
			"declares a relation_list 'config'",
			'php_formula is a bare string',
		]) {
			expect(errors, `missing refusal: ${reason}`).toContain(reason);
		}
	});
});

describe('resolve: one published record → one graph document', () => {
	let batches: ResolvedBatch[];
	let documents: Map<number, string>;

	beforeAll(async () => {
		batches = await resolveTypes(1);
		documents = documentsOf(batches);
	});

	test('the batch carries GRAPHS, no rows, no error', () => {
		expect(batches.flatMap((batch) => batch.errors)).toEqual([]);
		expect(batches.flatMap((batch) => batch.rows)).toEqual([]);
		expect([...documents.keys()].sort()).toEqual([FULL_TYPE, MINIMAL_TYPE]);
	});

	test('the pinned document is measured under the SUITE publication langs, not a developer .env (T1-4 review)', () => {
		// FULL_TYPE_DOCUMENT assumes main lang lg-spa and lg-eng published:
		// es before en, the ex:note tag, the en ex:label slot filled from spa.
		// test/helpers/suite_posture.ts pins DEDALO_DIFFUSION_LANGS for that.
		expect(plan.langPolicy.langs[0]).toBe('lg-spa');
		expect(plan.langPolicy.langs).toContain('lg-eng');
	});

	test('the full record publishes the pinned document', () => {
		expect(documents.get(FULL_TYPE)).toBe(FULL_TYPE_DOCUMENT);
	});

	test('DIFF-C: a scoped principal never inlines a linked record it cannot read — dropped, ledgered (T1-4 review)', async () => {
		const refusals: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			const line = args.map(String).join(' ');
			if (line.includes('[frontier] REFUSED')) refusals.push(line);
			originalWarn(...args);
		};
		let scoped: ResolvedBatch[];
		try {
			scoped = await resolveTypes(2, SCOPED);
		} finally {
			console.warn = originalWarn;
		}
		const scopedDocuments = documentsOf(scoped);
		// Non-degenerate: the scoped caller's OWN type is published…
		const document = scopedDocuments.get(FULL_TYPE);
		expect(document).toContain('<nmo:TypeSeriesItem rdf:about="https://example.test/type/type-1">');
		// …and the unscoped (admin-less, principal-less) run DOES inline objects.
		expect(documentsOf(await resolveTypes(2)).get(FULL_TYPE)).toContain('nmo:NumismaticObject');
		// The objects section is not the caller's: nothing of it is inlined.
		for (const published of scopedDocuments.values()) {
			expect(published).not.toContain('nmo:NumismaticObject');
			expect(published).not.toContain('https://example.test/object/');
		}
		expect(scoped.flatMap((batch) => batch.errors)).toEqual([]);
		expect(refusals.some((line) => line.includes(ZZDIF_RDF_OBJECT_SECTION))).toBe(true);
		expect(refusals.every((line) => line.includes('diffusion/diffusion.frontier'))).toBe(true);
	});

	test('a record with only a title still gets its subject; empty properties publish nothing', () => {
		const document = documents.get(MINIMAL_TYPE) as string;
		expect(document).toContain('<nmo:TypeSeriesItem rdf:about="https://example.test/type/type-2">');
		expect(document).toContain('<dc:title xml:lang="es">Segundo tipo</dc:title>');
		expect(document).not.toContain('nmo:hasMint');
		expect(document).not.toContain('nmo:hasObverse');
		expect(document).not.toContain('nmo:NumismaticObject');
		expect(document).not.toContain('urn:dedalo');
	});

	test('the link cap is the run levels: 2 levels inline the next PUBLISHABLE object too', async () => {
		const wider = documentsOf(await resolveTypes(2)).get(FULL_TYPE) as string;
		expect(wider).toContain('rdf:about="https://example.test/object/941101"');
		expect(wider).toContain('rdf:about="https://example.test/object/941103"');
		expect(wider).not.toContain(`object/${ZZDIF_RDF_UNPUBLISHABLE_OBJECT}`);
	});

	test('no publication-services record for the entity: the record is NOT written, the report names the title', async () => {
		await removeRdfServicesRecord();
		try {
			const refused = await resolveTypes(1);
			expect(refused.flatMap((batch) => batch.graphs ?? [])).toEqual([]);
			// FAIL CLOSED (T1-4 review): an unwritable record is WITHDRAWN —
			// status 'unpublish' + unpublishIds, so its previous file goes.
			const records = refused.flatMap((batch) => batch.records);
			expect(records.map((record) => record.status)).toEqual(['unpublish', 'unpublish']);
			expect(
				refused
					.flatMap((batch) => batch.unpublishIds)
					.map(Number)
					.sort(),
			).toEqual([FULL_TYPE, MINIMAL_TYPE]);
			const errors = refused.flatMap((batch) => batch.errors);
			expect(errors.map((error) => Number(error.sectionId)).sort()).toEqual([
				FULL_TYPE,
				MINIMAL_TYPE,
			]);
			for (const error of errors) {
				expect(error.message).toContain('record NOT written (REMOVED from the public site)');
				expect(error.message).toContain("no base IRI titled 'nmo:TypeSeriesItem'");
			}
		} finally {
			await ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES);
		}
	});
});

describe('service_filter: the linking records a stored filter keeps', () => {
	/** Matches the objects whose title contains one of `texts`. */
	const titled = (...texts: string[]) => ({
		$or: texts.map((q) => ({
			q,
			path: [
				{
					section_tipo: ZZDIF_RDF_OBJECT_SECTION,
					component_tipo: OBJECT_TITLE,
					model: 'component_input_text',
				},
			],
		})),
	});
	const stored = (entry: unknown) => ({ 'ex:referencedBy': [{ id: 'other' }, entry] });

	/** The ex:referencedBy literals (es) and the run's error lines, with `filters` stored. */
	async function published(
		filters: unknown,
		ddos: Record<string, unknown>[] = [SERVICE_FILTER_DDO],
	): Promise<{ values: string[]; errors: string[] }> {
		await ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES, filters);
		const filteredTree = withReferencedBy(ddos);
		const filteredPlan = await compileElementPlan(ZZDIF_RDF_ELEMENT, { tree: filteredTree });
		const batches = await resolveTypes(1, undefined, filteredPlan, filteredTree);
		const document = documentsOf(batches).get(FULL_TYPE) ?? '';
		return {
			values: [...document.matchAll(/<ex:referencedBy xml:lang="es">([^<]*)</g)].map(
				(match) => match[1] as string,
			),
			errors: batches.flatMap((batch) => batch.errors).map((error) => error.message),
		};
	}

	afterAll(() => ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES));

	const entry = (filter: unknown) => stored({ id: 'allowed', filter });
	const FIRST = { ...SERVICE_FILTER_DDO, data_slice: { offset: 0, length: 1 } };
	const TITLE = {
		tipo: OBJECT_TITLE,
		section_tipo: ZZDIF_RDF_OBJECT_SECTION,
		parent: ZZDIF_RDF_RELATION_LIST,
	};

	test('only the records the filter matches are published', async () => {
		expect(await published(entry(titled('941103')))).toEqual({ values: ['941103'], errors: [] });
		expect(await published(entry(titled('no such title')))).toEqual({ values: [], errors: [] });
	});

	test('no entry of that title and id: every published linking record is there', async () => {
		const every = { values: ['941101, 941103'], errors: [] };
		expect(await published(undefined)).toEqual(every);
		expect(await published({ 'ex:another': [] })).toEqual(every);
		expect(await published(stored({ id: 'different' }))).toEqual(every);
	});

	test('several matches and data_slice: the lowest section_id, read through a child ddo', async () => {
		const filters = entry(titled('941103', '941101'));
		expect((await published(filters, [FIRST])).values).toEqual(['941101']);
		expect((await published(filters, [FIRST, TITLE])).values).toEqual(['Moneda 941101']);
	});

	test('data_slice is applied before the publication check: an unpublished first match links nothing', async () => {
		const filters = entry(titled('941103', String(ZZDIF_RDF_UNPUBLISHABLE_OBJECT)));
		expect((await published(filters, [SERVICE_FILTER_DDO, TITLE])).values).toEqual([
			'Moneda 941103',
		]);
		expect((await published(filters, [FIRST, TITLE])).values).toEqual([]);
	});

	test('a malformed entry never means "no filter": the property is empty and reported', async () => {
		for (const filters of [
			'text',
			{ 'ex:referencedBy': 'text' },
			stored({ id: 'allowed' }),
			entry({ $or: [] }),
			entry({ $or: ['text'] }),
			entry({ $and: titled('941103').$or, ...titled('941101') }),
		]) {
			const { values, errors } = await published(filters);
			expect(values, JSON.stringify(filters)).toEqual([]);
			expect(errors.length, JSON.stringify(filters)).toBeGreaterThan(0);
			expect(errors[0]).toContain('EMPTY until its definition is corrected');
		}
	});
});

/** Enqueue the rdf element over the type section, claim it, run it once. */
async function enqueueAndRun(): Promise<string> {
	const { job, attached } = await enqueueDiffusionJob({
		ownerUserId: OWNER,
		clientProcessId: `process_diffusion_${OWNER}_${ZZDIF_RDF_ELEMENT}_${ZZDIF_RDF_TYPE_SECTION}`,
		spec: {
			diffusion_element_tipo: ZZDIF_RDF_ELEMENT,
			section_tipo: ZZDIF_RDF_TYPE_SECTION,
			type: 'rdf',
			sqo: { section_tipo: ZZDIF_RDF_TYPE_SECTION },
			estimated_total: ZZDIF_RDF_TYPE_IDS.length,
			options: {},
		},
	});
	createdJobIds.push(job.job_id);
	if (attached) throw new Error('attached to a pre-existing active rdf run');
	const claimed = await claimNextQueuedJob('diffusion_rdf_graph_native');
	if (claimed === null || claimed.job_id !== job.job_id) {
		throw new Error(`claimed ${claimed?.job_id ?? 'nothing'} instead of ${job.job_id}`);
	}
	await runJob(claimed.job_id, claimed.attempt);
	return job.job_id;
}

describe('runJob: the rdf element publishes one file per record + the merged document', () => {
	let outputDir: string;

	beforeAll(async () => {
		filesRoot = scratchMediaRoot('dedalo_diffusion_rdf_graph_');
		setEnv('DEDALO_DIFFUSION_FILES_ROOT', filesRoot);
		setEnv('DEDALO_DIFFUSION_DOMAIN', ZZDIF_DOMAIN_NAME);
		bumpOntologyRevision();
		const stale = (await listActiveJobs()).filter((row) => row.state === 'queued');
		await deleteJobsForTests(stale.map((row) => row.job_id));
		await deleteActivityRows();
		const jobId = await enqueueAndRun();
		const finished = await getJobById(jobId);
		expect(finished?.state).toBe('completed');
		expect(finished?.result?.errors).toEqual([]);
		outputDir = join(filesRoot, 'rdf', ZZDIF_RDF_SERVICE_NAME);
	}, 120_000);

	test('each published type has its own document, named by the delete-side grammar', () => {
		const section = typeSectionPlan();
		for (const id of ZZDIF_RDF_TYPE_IDS) {
			const path = join(outputDir, rdfRecordFileName(section, id));
			expect(existsSync(path), `missing ${path}`).toBe(true);
			const document = readFileSync(path, 'utf-8');
			expect(document).toContain(`rdf:about="https://example.test/type/type-${id - 941000}"`);
			expect(document).not.toContain('urn:dedalo');
		}
		// no stray artifacts: two records, the merged document, its zip
		expect(readdirSync(outputDir).sort()).toEqual(
			[
				rdfRecordFileName(section, FULL_TYPE),
				rdfRecordFileName(section, MINIMAL_TYPE),
				'diffusion_rdf.zip',
				'diffusion_rdf_merged.rdf',
			].sort(),
		);
	});

	test('the merged document is ONE envelope over every record subject', () => {
		const merged = readFileSync(join(outputDir, 'diffusion_rdf_merged.rdf'), 'utf-8');
		expect(merged.match(/<rdf:RDF/g)?.length).toBe(1);
		expect(merged).toContain('rdf:about="https://example.test/type/type-1"');
		expect(merged).toContain('rdf:about="https://example.test/type/type-2"');
		expect(merged).toContain(`xmlns:ex="${ZZDIF_RDF_EX_NAMESPACE}"`);
	});

	test('the services record is gone: the re-run WITHDRAWS every stale file and logs NO dd1758 published row (T1-4 review)', async () => {
		const section = typeSectionPlan();
		const activityCount = async (action: number): Promise<number> => {
			const params: string[] = [ZZDIF_RDF_TYPE_SECTION];
			const bind = (payload: string): string => `$${params.push(payload)}`;
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
				   AND relation->'dd1763'->0->>'section_tipo' = $1
				   AND ${diffusionActionContains('relation', action, bind)}`,
				params,
			)) as { n: number }[];
			return rows[0]?.n ?? 0;
		};
		// Non-degenerate: the first run published both files and logged them.
		const before = await activityCount(DIFFUSION_ACTION.published);
		expect(before).toBe(ZZDIF_RDF_TYPE_IDS.length);
		const withdrawnBefore = await activityCount(DIFFUSION_ACTION.unpublished);
		for (const id of ZZDIF_RDF_TYPE_IDS) {
			expect(existsSync(join(outputDir, rdfRecordFileName(section, id)))).toBe(true);
		}
		await removeRdfServicesRecord();
		try {
			const jobId = await enqueueAndRun();
			const finished = await getJobById(jobId);
			const errors = JSON.stringify(finished?.result?.errors ?? null);
			expect(errors).toContain('record NOT written (REMOVED from the public site)');
			for (const id of ZZDIF_RDF_TYPE_IDS) {
				const path = join(outputDir, rdfRecordFileName(section, id));
				expect(existsSync(path), `stale public document left live: ${path}`).toBe(false);
			}
			expect(await activityCount(DIFFUSION_ACTION.published)).toBe(before);
			// RCY-246: each proven withdrawal of a published record is ledgered.
			expect(await activityCount(DIFFUSION_ACTION.unpublished)).toBe(
				withdrawnBefore + ZZDIF_RDF_TYPE_IDS.length,
			);
		} finally {
			await ensureRdfServicesRecord(ZZDIF_RDF_SERVICE_TYPE, ZZDIF_RDF_BASES);
		}
	}, 120_000);
});

// Hermetic: which values of a literal are ONE text (WC-2026-12-28-rdf-literal-joins-component-values).
const textAtom = (
	value: string,
	meta: ValueMeta = {},
	lang: string | null = 'lg-spa',
): MetaValueIR => ({
	kind: 'scalar',
	value,
	lang,
	meta: { tipo: 'test52', sourceId: 'b', ...meta },
});
/** Read through a link to `record`, at `position` of its list. */
const through = (record: string, position: number): ValueMeta => ({
	readPath: [{ relation: 'test80', position, record }],
});
const textValues = (...atoms: MetaValueIR[]) =>
	__test.textEntriesOf(atoms, 'test').map(({ value }) => value);

describe('the values of one component are one text', () => {
	test('joined in stored order; trimmed, an empty one left out', () => {
		expect(textValues(textAtom('Turiazu '), textAtom(' '), textAtom('Turiasu'))).toEqual([
			'Turiazu | Turiasu',
		]);
	});

	test('a single value is published as stored', () => {
		expect(textValues(textAtom(' Turiazu '))).toEqual([' Turiazu ']);
	});

	test('other languages, components, placeholders and linked records stay apart', () => {
		expect(textValues(textAtom('a'), textAtom('b', {}, 'lg-eng'))).toEqual(['a', 'b']);
		expect(textValues(textAtom('a'), textAtom('b', { tipo: 'test17' }))).toEqual(['a', 'b']);
		expect(textValues(textAtom('a'), textAtom('b', { sourceId: 'c' }))).toEqual(['a', 'b']);
		expect(
			textValues(textAtom('a', through('test3_1', 0)), textAtom('b', through('test3_2', 1))),
		).toEqual(['a', 'b']);
		expect(
			textValues(textAtom('a', through('test3_1', 0)), textAtom('b', through('test3_1', 1))),
		).toEqual(['a', 'b']);
	});

	test('a template takes every value of the FIRST linked record, none of the second', () => {
		const entries = __test.textEntriesOf(
			[
				textAtom('Turiazu', through('test3_1', 0)),
				textAtom('Turiasu', through('test3_1', 0)),
				textAtom('Sesars', through('test3_2', 1)),
			],
			'test',
		);
		expect(fillTemplate('MIB, ${b}, 109', entries, '')).toBe('MIB, Turiazu | Turiasu, 109');
	});
});
