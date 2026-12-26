/**
 * Gate RCY-052 / RCY-054 (delta re-audit 2026-12): tool_import_rdf's work per
 * IRI is bounded by the PLAN's weight, and no stage does per-op work that grows
 * with the ops before it.
 *
 * The class: one remote document chose N — the distinct resources of a ddo_map
 * property (RCY-052) or the links of a leaf property (RCY-054) — and a stage
 * did O(N) work per op: the plan re-read the predicate's whole object list per
 * intermediate child, the executor re-read the growing link list and walked
 * every candidate's path per intermediate (N² record reads) and copied its
 * whole state per op, the membership prune rebuilt a growing array per op. No
 * op-count bound covered intermediates (the term claims count identifiers
 * only).
 *
 *  P. THE PLAN (pure): past rdfPlanMaxIntermediates() / rdfPlanMaxWeight() the
 *     IRI is refused while the plan is built (`tool.rdf_graph_too_large`, bound
 *     `intermediates` / `plan_weight`); the bound itself is read; the walk reads
 *     each (subject, predicate) from the graph ONCE, however many intermediates.
 *  M. THE MEMBERSHIP PRUNE (RCY-054): pruneWritable over n ops is linear.
 *  E. THE EXECUTOR: a plan past the bounds handed to it directly fails its IRI
 *     before any write; N intermediates (created, then found again on a rerun)
 *     cost O(N) record reads, not O(N²); the links and records are right.
 *  T. THE TIME MACHINE (RCY-052 residue, C4): the N appends one IRI makes into
 *     one relation field — N intermediates, or N find_or_create → link — write
 *     that field ONCE (one bulk pair: BEFORE + after), so its history bytes
 *     grow linearly with N (4N links ≈ 4× the bytes; op-by-op saves wrote the
 *     whole growing array per link, ≈ 16×). Saved through the save door's
 *     per-item verdict (save_component.ts judgeRelationAppend + appendVerdicts):
 *     each op is judged where it runs, the field is flushed once.
 *
 * Situation: test3 records created at runtime (callers + the intermediates the
 * executor creates), dd800 runs — swept, the sweep asserted. The plan legs read
 * an in-memory ontology (no node is created anywhere).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import * as matrix from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError, isDedaloError } from '../../src/core/errors/index.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { parseRdfGraph, type RdfGraph } from '../../src/core/tools/rdf_graph.ts';
import {
	executeRdfImport,
	type RdfImportReport,
} from '../../tools/tool_import_rdf/server/rdf_import_execute.ts';
import * as membership from '../../tools/tool_import_rdf/server/rdf_import_membership.ts';
import { pruneWritable } from '../../tools/tool_import_rdf/server/rdf_import_membership.ts';
import {
	loadRdfImportOntology,
	planBoundsRefusal,
	planRdfImport,
	type RdfDdoStep,
	type RdfFindOrCreateOp,
	type RdfImportOntology,
	type RdfImportOp,
	type RdfImportPlan,
	type RdfIntermediateOp,
	type RdfLinkOp,
	type RdfOntologyReader,
	type RdfPlanLangs,
	type RdfSetOp,
	type RecordRef,
	rdfPlanMaxIntermediates,
	rdfPlanMaxWeight,
} from '../../tools/tool_import_rdf/server/rdf_import_plan.ts';
import { sweepActivityRows, sweepBulkRuns } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

/** The refusal `fn` throws, as {code, bound}; null when it does not throw. */
function refusal(fn: () => unknown): { code: string; bound: unknown } | null {
	try {
		fn();
		return null;
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		return { code: error.code, bound: error.coordinates?.bound };
	}
}

// ---------------------------------------------------------------------------
// P. the plan (pure: an in-memory ontology, never materialized)
// ---------------------------------------------------------------------------

const EX = 'http://example.org/ns#';
const LANGS: RdfPlanLangs = {
	data: [
		{ code: 'lg-spa', alpha2: 'es' },
		{ code: 'lg-eng', alpha2: 'en' },
	],
	current: 'lg-spa',
};

interface MemoryNode {
	tipo: string;
	parent: string | null;
	model: string;
	term: string;
	translatable?: boolean;
	properties?: Record<string, unknown>;
	related?: string[];
}

/** caller (zzrbd900).zzrbd903 → intermediate (zzrbd910).zzrbd911 = the resource IRI. */
const DDO_MAP: RdfDdoStep[] = [
	{ parent: 'zzrbd900', section_tipo: 'zzrbd900', component_tipo: 'zzrbd903' },
	{ parent: 'zzrbd903', section_tipo: 'zzrbd910', component_tipo: 'zzrbd911' },
];

const NODES: MemoryNode[] = [
	{
		tipo: 'zzrbd800',
		parent: null,
		model: 'external_ontology',
		term: 'x',
		properties: { xmlns: { ex: EX } },
	},
	{ tipo: 'zzrbd900', parent: null, model: 'section', term: 'zzrbd900' },
	{ tipo: 'zzrbd910', parent: null, model: 'section', term: 'zzrbd910' },
	{ tipo: 'zzrbd903', parent: 'zzrbd900', model: 'component_portal', term: 'zzrbd903' },
	{ tipo: 'zzrbd904', parent: 'zzrbd900', model: 'component_input_text', term: 'zzrbd904' },
	{ tipo: 'zzrbd906', parent: 'zzrbd900', model: 'component_iri', term: 'zzrbd906' },
	{ tipo: 'zzrbd911', parent: 'zzrbd910', model: 'component_iri', term: 'zzrbd911' },
	{
		tipo: 'zzrbd912',
		parent: 'zzrbd910',
		model: 'component_input_text',
		term: 'zzrbd912',
		translatable: true,
	},
	{ tipo: 'zzrbd913', parent: 'zzrbd910', model: 'component_date', term: 'zzrbd913' },
	{
		tipo: 'zzrbd801',
		parent: 'zzrbd800',
		model: 'owl:Class',
		term: 'ex:Thing',
		properties: { match: 'zzrbd906' },
		related: ['zzrbd900'],
	},
	// the ddo_map property and its children: a pinned IRI leaf, a literal, a date
	{
		tipo: 'zzrbd820',
		parent: 'zzrbd801',
		model: 'owl:ObjectProperty',
		term: 'ex:auth',
		properties: { ddo_map: DDO_MAP },
		related: ['zzrbd903'],
	},
	{
		tipo: 'zzrbd821',
		parent: 'zzrbd820',
		model: 'owl:ObjectProperty',
		term: 'ex:auth',
		related: ['zzrbd911'],
	},
	{
		tipo: 'zzrbd822',
		parent: 'zzrbd820',
		model: 'owl:ObjectProperty',
		term: 'ex:name',
		related: ['zzrbd912'],
	},
	{
		tipo: 'zzrbd823',
		parent: 'zzrbd820',
		model: 'owl:ObjectProperty',
		term: 'Date',
		properties: { process: { date: { start: 'ex:s' } } },
		related: ['zzrbd913'],
	},
	// a plain literal leaf on the caller (the weight leg)
	{
		tipo: 'zzrbd824',
		parent: 'zzrbd801',
		model: 'owl:ObjectProperty',
		term: 'ex:label',
		related: ['zzrbd904'],
	},
	// an IRI leaf on the caller (the weight of the IRIs one op carries)
	{
		tipo: 'zzrbd825',
		parent: 'zzrbd801',
		model: 'owl:ObjectProperty',
		term: 'ex:see',
		related: ['zzrbd906'],
	},
	// a path into a sub-resource, whose leaf links a record of the class
	{
		tipo: 'zzrbd826',
		parent: 'zzrbd801',
		model: 'owl:ObjectProperty',
		term: 'ex:part',
	},
	{
		tipo: 'zzrbd827',
		parent: 'zzrbd826',
		model: 'owl:ObjectProperty',
		term: 'ex:legend',
		related: ['zzrbd903', 'zzrbd801'],
	},
];

function memoryReader(nodes: readonly MemoryNode[]): RdfOntologyReader {
	const byTipo = new Map(nodes.map((node) => [node.tipo, node]));
	return {
		properties: async (tipo) => byTipo.get(tipo)?.properties ?? null,
		children: async (tipo) =>
			nodes
				.filter((node) => node.parent === tipo)
				.map((node) => ({
					tipo: node.tipo,
					model: node.model,
					term: { 'lg-spa': node.term },
					properties: node.properties ?? null,
					relations: (node.related ?? []).map((related) => ({ tipo: related })),
				})),
		tipoInfo: async (tipo) => ({
			model: byTipo.get(tipo)?.model ?? null,
			translatable: byTipo.get(tipo)?.translatable ?? false,
			html: false,
			number: false,
		}),
	};
}

let ONT: RdfImportOntology;

/** The subject typed ex:Thing with `resources` distinct ex:auth resources, two names, a date, `labels` labels. */
function thingDocument(resources: number, labels = 0): string {
	let body = '';
	for (let index = 0; index < resources; index += 1) {
		body += `<ex:auth rdf:resource="http://r.test/p${index}"/>`;
	}
	for (let index = 0; index < labels; index += 1) body += `<ex:label>l${index}</ex:label>`;
	body +=
		'<ex:name xml:lang="es">uno</ex:name><ex:name xml:lang="en">one</ex:name><ex:s>2020</ex:s>';
	return `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="${EX}"><ex:Thing rdf:about="${EX}a">${body}</ex:Thing></rdf:RDF>`;
}

function plan(graph: RdfGraph): readonly RdfImportOp[] {
	return planRdfImport(ONT, graph, { subject: `${EX}a`, langs: LANGS }).ops;
}

/** The graph, with every query the plan makes counted (its own internal calls are not). */
function countingGraph(graph: RdfGraph): { graph: RdfGraph; reads: () => number } {
	let reads = 0;
	const counted = new Set([
		...['objects', 'hasObjects', 'resources', 'resourceNodes', 'resource', 'literals', 'literal'],
	]);
	const proxy = new Proxy(graph, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof property !== 'string' || !counted.has(property) || typeof value !== 'function') {
				return value;
			}
			return (...args: unknown[]) => {
				reads += 1;
				return (value as (...inner: unknown[]) => unknown)(...args);
			};
		},
	});
	return { graph: proxy, reads: () => reads };
}

beforeAll(async () => {
	ONT = await loadRdfImportOntology('zzrbd800', memoryReader(NODES));
});

describe('P. the plan is bounded where it is built (RCY-052)', () => {
	test(`intermediates: ${rdfPlanMaxIntermediates()} are planned, one more refuses the IRI`, () => {
		const atBound = plan(parseRdfGraph(thingDocument(rdfPlanMaxIntermediates())));
		expect(atBound.filter((op) => op.op === 'intermediate')).toHaveLength(
			rdfPlanMaxIntermediates(),
		);
		// every intermediate's children planned: the pinned IRI, the names, the date
		expect(atBound.filter((op) => op.op === 'set')).toHaveLength(4 * rdfPlanMaxIntermediates());
		expect(
			refusal(() => plan(parseRdfGraph(thingDocument(rdfPlanMaxIntermediates() + 1)))),
		).toEqual({ code: 'tool.rdf_graph_too_large', bound: 'intermediates' });
	});

	test(`weight: a plan past ${rdfPlanMaxWeight()} units (ops + value items) is refused, plan_weight`, () => {
		// one set op of L label items weighs 1 + L
		expect(
			refusal(() => plan(parseRdfGraph(thingDocument(0, rdfPlanMaxWeight() - 10)))),
		).toBeNull();
		expect(refusal(() => plan(parseRdfGraph(thingDocument(0, rdfPlanMaxWeight()))))).toEqual({
			code: 'tool.rdf_graph_too_large',
			bound: 'plan_weight',
		});
	});

	test('weight counts the IRIs an op carries, before they are written out (RDA-076)', () => {
		// 1,000 short references under a 1 MB xml:base: 1 GB of text for one predicate
		const base = `http://r.test/${'d/'.repeat(512 * 1024)}`;
		const document = (property: string) => {
			const links = Array.from(
				{ length: 1000 },
				(_, n) => `<ex:${property} rdf:resource="p${n}"/>`,
			).join('');
			return `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="${EX}"><ex:Thing rdf:about="${EX}a" xml:base="${base}">${links}</ex:Thing></rdf:RDF>`;
		};
		for (const property of ['auth', 'see']) {
			const before = process.memoryUsage().rss;
			expect(refusal(() => plan(parseRdfGraph(document(property))))).toEqual({
				code: 'tool.rdf_graph_too_large',
				bound: 'plan_weight',
			});
			expect((process.memoryUsage().rss - before) / 1024 / 1024).toBeLessThan(300);
		}
	});

	test('N links to ONE record are charged for its identifier N times (RDA-934)', () => {
		const document = (base: string, links: number) => {
			const parts = Array.from(
				{ length: links },
				(_, n) =>
					`<ex:part><ex:Part rdf:about="${EX}p${n}"><ex:legend rdf:resource="${base}"/></ex:Part></ex:part>`,
			).join('');
			return `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="${EX}"><ex:Thing rdf:about="${EX}a">${parts}</ex:Thing></rdf:RDF>`;
		};
		const long = `http://r.test/${'d/'.repeat(16 * 1024)}`; // 32 KB, no xml:base needed
		const kilobytes = (ops: readonly RdfImportOp[]) =>
			ops.reduce(
				(sum, op) => sum + (op.op === 'link' && op.to.kind !== 'caller' ? op.to.key.length : 0),
				0,
			) / 1024;
		const few = plan(parseRdfGraph(document(long, 100)));
		expect(few.filter((op) => op.op === 'link')).toHaveLength(100);
		expect(kilobytes(few)).toBeLessThan(rdfPlanMaxWeight());
		// the same ops spliced from several plans: each LINK is weighed by the key it holds
		const links = few.filter((op) => op.op === 'link');
		expect(planBoundsRefusal(links)).toBeNull();
		expect(planBoundsRefusal(Array.from({ length: 6 }, () => links).flat())).not.toBeNull();
		// 600 links: 19 MB of one identifier, past the ~16 MB the plan may hold
		expect(refusal(() => plan(parseRdfGraph(document(long, 600))))).toEqual({
			code: 'tool.rdf_graph_too_large',
			bound: 'plan_weight',
		});
		// a normal identifier costs its links nothing beyond the op
		expect(
			plan(parseRdfGraph(document('http://r.test/legend', 600))).filter((op) => op.op === 'link'),
		).toHaveLength(600);
	});

	test('planBoundsRefusal judges a spliced list (the run) and a handed plan (the executor) alike', () => {
		const ops = plan(parseRdfGraph(thingDocument(rdfPlanMaxIntermediates())));
		expect(planBoundsRefusal(ops)).toBeNull();
		const extra = ops.find((op) => op.op === 'intermediate') as RdfIntermediateOp;
		const over = planBoundsRefusal([...ops, { ...extra, key: 'one-more' }]);
		expect(over?.code).toBe('tool.rdf_graph_too_large');
		expect(over?.coordinates?.bound).toBe('intermediates');
	});

	test('the walk reads each (subject, predicate) ONCE, however many intermediates', () => {
		const readsAt = (resources: number): number => {
			const counting = countingGraph(parseRdfGraph(thingDocument(resources)));
			plan(counting.graph);
			return counting.reads();
		};
		const few = readsAt(10);
		expect(readsAt(rdfPlanMaxIntermediates())).toBe(few);
	});
});

// ---------------------------------------------------------------------------
// M + E: the suite database (test3 records built at runtime)
// ---------------------------------------------------------------------------

const SECTION = 'test3';
const TABLE = 'matrix_test';
const CODE = 'test162'; // component_input_text, member
const IRI = 'test140'; // component_iri, member
const PORTAL = 'test80'; // component_portal → test3, member
const PARENT = 'test71'; // component_relation_parent of test3's own tree (section_map parent)
const CHILDREN = 'test201'; // component_relation_children of test3 (relation → test71)
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const RUN = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const iriOf = (name: string): string => `http://zz.test/rdf-bounds/${RUN}/${name}`;
const records = new Set<number>();
const bulkIds = new Set<number>();

const CALLER: RecordRef = { kind: 'caller' };
const ref = (key: string): RecordRef => ({ kind: 'found_or_created', key });
const BASE = { ontology_tipo: 'zzrbd90', rdf_predicate: 'zz:predicate' } as const;

function set(target: RecordRef, componentTipo: string, value: Record<string, unknown>): RdfSetOp {
	return {
		...BASE,
		op: 'set',
		target,
		section_tipo: SECTION,
		component_tipo: componentTipo,
		model: null,
		lang: 'lg-nolan',
		value: [value],
	};
}

/** caller.test80 → intermediate (test3) .test140 = the resource. */
function intermediate(key: string, resource: string): RdfIntermediateOp {
	return {
		...BASE,
		op: 'intermediate',
		key,
		target: CALLER,
		section_tipo: SECTION,
		component_tipo: PORTAL,
		model: null,
		intermediate_section_tipo: SECTION,
		match_value: resource,
		path: [
			{ section_tipo: SECTION, component_tipo: PORTAL, parent: SECTION },
			{ section_tipo: SECTION, component_tipo: IRI, parent: PORTAL },
		],
	};
}

/** N intermediates under the caller, each completed by its IRI. */
function creatorsPlan(name: string, count: number): RdfImportPlan {
	const ops: RdfImportOp[] = [];
	for (let index = 0; index < count; index += 1) {
		const resource = iriOf(`${name}/p${index}`);
		ops.push(intermediate(`k${index}`, resource), set(ref(`k${index}`), IRI, { iri: resource }));
	}
	return { subject: iriOf(name), class_tipo: 'zzrbd91', section_tipo: SECTION, ops };
}

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	records.add(id);
	return id;
}

async function rdf(callerId: number, plans: RdfImportPlan[]): Promise<RdfImportReport> {
	const report = await executeRdfImport({
		caller: { section_tipo: SECTION, section_id: callerId },
		plans,
		principal: ROOT,
		bulkLabel: 'rdf_import_bounds_native',
	});
	if (report.bulk_process_id !== null) bulkIds.add(report.bulk_process_id);
	for (const created of report.created) records.add(created.section_id);
	return report;
}

async function links(callerId: number, componentTipo: string = PORTAL): Promise<number[]> {
	const row = await matrix.readMatrixRecord(TABLE, SECTION, callerId);
	const bag = (row?.columns as Record<string, Record<string, unknown> | null> | undefined)
		?.relation;
	const items = (bag?.[componentTipo] ?? []) as ({ section_id: number | string } | null)[];
	return items.filter((item) => item !== null).map((item) => Number(item?.section_id));
}

/** How many matrix records `run` reads. */
async function recordReads(run: () => Promise<unknown>): Promise<number> {
	const spy = spyOn(matrix, 'readMatrixRecord');
	try {
		await run();
		return spy.mock.calls.length;
	} finally {
		spy.mockRestore();
	}
}

/** Remove every record and dd800 run this file created (asserted gone). Idempotent. */
async function sweepRunRecords(): Promise<void> {
	await assertTestDatabase('rdf_import_bounds_native');
	for (const id of records) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepBulkRuns(bulkIds);
	await sweepActivityRows(SECTION, [...records]);
	await sweepActivityRows('dd800', [...bulkIds]);
	const left = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::int[])`,
		[SECTION, [...records].join(',') || '0'],
	)) as { n: number }[];
	expect(left[0]?.n ?? -1).toBe(0);
}

describe.skipIf(!DB_READY)('M + E: the membership prune and the executor', () => {
	beforeAll(async () => {
		await assertTestDatabase('rdf_import_bounds_native');
	});

	afterAll(sweepRunRecords, 120_000);

	test('M (RCY-054): the membership prune over n ops is linear', async () => {
		// warm the section-member read once; the timed runs judge one section
		await pruneWritable([set(CALLER, CODE, { value: 'x' })], SECTION, ROOT);
		const ops = (n: number): RdfImportOp[] =>
			Array.from({ length: n }, (_, index) => set(CALLER, CODE, { value: `v${index}` }));
		// pruneWritable is async (assertLinear times sync runs): the same discipline
		// inline — N and 4N interleaved, the min of 5, N doubled until measurable
		const measure = async (input: RdfImportOp[]): Promise<number> => {
			const started = performance.now();
			await pruneWritable(input, SECTION, ROOT);
			return performance.now() - started;
		};
		let n = 2_000;
		let small = 0;
		let large = 0;
		for (;;) {
			small = Number.POSITIVE_INFINITY;
			large = Number.POSITIVE_INFINITY;
			const [few, many] = [ops(n), ops(4 * n)];
			for (let repeat = 0; repeat < 5; repeat += 1) {
				small = Math.min(small, await measure(few));
				large = Math.min(large, await measure(many));
			}
			if (small >= 4 || n >= 64_000) break;
			n *= 2;
		}
		const ratio = large / Math.max(small, 0.001);
		expect(ratio, `prune N=${n} ${small.toFixed(1)} ms → 4N ${large.toFixed(1)} ms`).toBeLessThan(
			8,
		);
	}, 120_000);

	test('E (RCY-052): a plan past the bounds handed to the executor fails its IRI before any write', async () => {
		const caller = await newRecord();
		const over = creatorsPlan('over', rdfPlanMaxIntermediates() + 1);
		const report = await rdf(caller, [over]);
		const failure = report.iris[0]?.failure;
		expect(isDedaloError(failure) && failure.code).toBe('tool.rdf_graph_too_large');
		expect(isDedaloError(failure) && failure.coordinates?.bound).toBe('intermediates');
		expect(report.bulk_process_id).toBeNull();
		expect(report.created).toEqual([]);
		expect(await links(caller)).toEqual([]);
	});

	test('E (RCZ-262): a run past the request budget is refused before its FIRST IRI commits', async () => {
		// The budget was charged per IRI OUTSIDE runIri's try: once IRI 1 committed,
		// IRI 2's charge threw out of executeRdfImport — IRI 1's records stayed linked
		// and created, and the caller got an error instead of the report naming them.
		// Every IRI's ops are now charged before the first one runs.
		const measure = new RequestBudget(1_000_000);
		const probeCaller = await newRecord();
		await runWithRequestBudget(measure, () => rdf(probeCaller, [creatorsPlan('budget-probe', 2)]));
		const oneIri = measure.spent;
		expect(oneIri).toBeGreaterThan(0);
		const caller = await newRecord();
		const tight = new RequestBudget(oneIri + 1); // IRI 1 alone fits; the run does not
		const refused = await runWithRequestBudget(tight, () =>
			rdf(caller, [creatorsPlan('budget-a', 2), creatorsPlan('budget-b', 2)]),
		).then(
			() => null,
			(error: unknown) => error,
		);
		expect(isDedaloError(refused) && refused.code).toBe('request.budget_exceeded');
		expect(await links(caller)).toEqual([]); // nothing of IRI 1 committed
		// control: the same run within its budget imports both IRIs
		const roomy = new RequestBudget(oneIri * 4);
		const report = await runWithRequestBudget(roomy, () =>
			rdf(caller, [creatorsPlan('budget-c', 2), creatorsPlan('budget-d', 2)]),
		);
		expect(report.iris.map((iri) => iri.failure)).toEqual([undefined, undefined]);
		expect(await links(caller)).toHaveLength(4);
	});

	test('E (RDA-1699): a fault in the target check of a LATER IRI fails that IRI; the report names what the first wrote', async () => {
		const caller = await newRecord();
		const real = membership.pruneWritable;
		let asked = 0;
		const spy = spyOn(membership, 'pruneWritable').mockImplementation(async (...args) => {
			asked += 1;
			if (asked === 2) throw new DedaloError('db.unreachable', { message: 'zz connection lost' });
			return await real(...args);
		});
		let report: RdfImportReport;
		try {
			report = await rdf(
				caller,
				['a', 'b', 'c'].map((n) => creatorsPlan(`fault-${n}`, 1)),
			);
		} finally {
			spy.mockRestore();
		}
		expect(asked).toBe(3);
		expect(report.bulk_process_id).toBeGreaterThan(0);
		expect(report.iris.map((iri) => iri.created.length > 0)).toEqual([true, false, true]);
		const failure = report.iris[1]?.failure;
		expect(isDedaloError(failure) && failure.code).toBe('db.unreachable');
	});

	test('E (RCY-052): N intermediates cost O(N) record reads — created, then found again', async () => {
		const readsFor = async (count: number) => {
			const caller = await newRecord();
			const created = await recordReads(() => rdf(caller, [creatorsPlan(`c${count}`, count)]));
			const linked = await links(caller);
			// rerun: every intermediate is FOUND through the caller's links, none created
			let rerun: RdfImportReport | null = null;
			const found = await recordReads(async () => {
				rerun = await rdf(caller, [creatorsPlan(`c${count}`, count)]);
			});
			return { created, found, linked, rerun: rerun as RdfImportReport | null };
		};
		const small = await readsFor(12);
		const large = await readsFor(48);
		// the right records: one link per resource, the rerun creates nothing and links nothing new
		expect(small.linked).toHaveLength(12);
		expect(large.linked).toHaveLength(48);
		expect(large.rerun?.created).toEqual([]);
		expect(large.rerun?.iris[0]?.error).toBeNull();
		// O(N): 4× the intermediates, at most ~4× the reads (quadratic is ~16×)
		const createdRatio = large.created / small.created;
		const foundRatio = large.found / small.found;
		const detail = `reads created ${small.created} → ${large.created}, found ${small.found} → ${large.found}`;
		expect(createdRatio, detail).toBeLessThan(6);
		expect(foundRatio, detail).toBeLessThan(6);
	}, 120_000);
});

// ---------------------------------------------------------------------------
// T: the Time Machine bytes of one field grow linearly with its appends
// ---------------------------------------------------------------------------

/** N terms found or created by their IRI, each linked from the caller's portal. */
function linksPlan(name: string, count: number, componentTipo: string = PORTAL): RdfImportPlan {
	const ops: RdfImportOp[] = [];
	for (let index = 0; index < count; index += 1) {
		const identifier = iriOf(`${name}/t${index}`);
		const term: RdfFindOrCreateOp = {
			...BASE,
			op: 'find_or_create',
			key: `t${index}`,
			class_tipo: 'zzrbd91',
			section_tipo: SECTION,
			match_component_tipo: IRI,
			match_model: 'component_iri',
			match_lang: 'lg-nolan',
			match_value: identifier,
			match_item: { iri: identifier },
			needs_fetch_iri: null,
		};
		const link: RdfLinkOp = {
			...BASE,
			op: 'link',
			target: CALLER,
			section_tipo: SECTION,
			component_tipo: componentTipo,
			model: null,
			to: ref(`t${index}`),
			to_section_tipo: SECTION,
		};
		ops.push(term, link);
	}
	return { subject: iriOf(name), class_tipo: 'zzrbd91', section_tipo: SECTION, ops };
}

/** A caller field's Time Machine rows and bytes (every row, hidden BEFORE images included). */
async function portalHistory(
	callerId: number,
	componentTipo: string = PORTAL,
): Promise<{ rows: number; bytes: number }> {
	const found = (await sql`
		SELECT count(*)::int AS rows, coalesce(sum(octet_length(data::text)), 0)::int AS bytes
		FROM matrix_time_machine
		WHERE section_tipo = ${SECTION} AND section_id = ${callerId} AND tipo = ${componentTipo}
	`) as { rows: number; bytes: number }[];
	return { rows: Number(found[0]?.rows), bytes: Number(found[0]?.bytes) };
}

describe.skipIf(!DB_READY)('T: one field, one history pair (RCY-052 residue)', () => {
	beforeAll(async () => {
		await assertTestDatabase('rdf_import_bounds_native');
	});

	// the records and their history rows (cleanScratchRecord takes both)
	afterAll(sweepRunRecords, 120_000);

	for (const [shape, planOf, field] of [
		['N intermediates', creatorsPlan, PORTAL],
		['N find_or_create → link', linksPlan, PORTAL],
		['N find_or_create → parent link', (n: string, c: number) => linksPlan(n, c, PARENT), PARENT],
	] as const) {
		test(`T (${shape}): 4N appends into one field write ~4× the history bytes, in ONE pair`, async () => {
			const measure = async (count: number) => {
				const caller = await newRecord();
				const report = await rdf(caller, [planOf(`tm-${shape.length}-${count}`, count)]);
				expect(report.iris[0]?.error ?? null).toBeNull();
				expect(await links(caller, field)).toHaveLength(count);
				return portalHistory(caller, field);
			};
			const small = await measure(12);
			const large = await measure(48);
			// one field, one unit of work → one bulk pair (the BEFORE image + the after-row)
			expect(small.rows).toBe(2);
			expect(large.rows).toBe(2);
			// linear: 4× the links ≈ 4× the bytes (op-by-op saves: Σk ≈ 15×)
			const detail = `history bytes ${small.bytes} → ${large.bytes}`;
			expect(large.bytes / small.bytes, detail).toBeLessThan(6);
		}, 120_000);
	}

	test('T: a link to a DELETED record is refused AT ITS OP (the chokepoint law, judged ahead) — a skip, the field still flushes, the IRI commits', async () => {
		const dead = await newRecord();
		await deleteSectionRecord(SECTION, dead, -1);
		const caller = await newRecord();
		const plan = linksPlan('tm-dead', 2);
		const deadLink = set(CALLER, PORTAL, {
			type: 'dd151',
			section_tipo: SECTION,
			section_id: dead,
			from_component_tipo: PORTAL,
		});
		const report = await rdf(caller, [{ ...plan, ops: [...plan.ops, deadLink] }]);
		// judged only at the final save, the refusal would fail the whole IRI
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.skipped.map((entry) => entry.code)).toContain('relation.target_deleted');
		expect(await links(caller)).toHaveLength(2);
		expect((await portalHistory(caller)).rows).toBe(2);
	}, 120_000);

	test('T (N iri sets): 4N IRIs appended into one component_iri write ~4× the history bytes, in ONE pair', async () => {
		const iriPlan = (name: string, count: number): RdfImportPlan => ({
			subject: iriOf(name),
			class_tipo: 'zzrbd91',
			section_tipo: SECTION,
			ops: Array.from({ length: count }, (_, index) =>
				set(CALLER, IRI, { iri: iriOf(`${name}/same-as-${index}`) }),
			),
		});
		const measure = async (count: number) => {
			const caller = await newRecord();
			const report = await rdf(caller, [iriPlan(`tm-iri-${count}`, count)]);
			expect(report.iris[0]?.error ?? null).toBeNull();
			const row = await matrix.readMatrixRecord(TABLE, SECTION, caller);
			const iris = (row?.columns as Record<string, Record<string, unknown[]> | null>).iri?.[IRI];
			expect(iris).toHaveLength(count);
			return portalHistory(caller, IRI);
		};
		const small = await measure(12);
		const large = await measure(48);
		expect(small.rows).toBe(2);
		expect(large.rows).toBe(2);
		expect(large.bytes / small.bytes, `history bytes ${small.bytes} → ${large.bytes}`).toBeLessThan(
			6,
		);
	}, 120_000);

	test('T: a parent link that closes a loop with a link STAGED earlier in the IRI is refused AT ITS OP (tree.cycle, judged over the staged links) — a skip, the IRI commits', async () => {
		const caller = await newRecord();
		const plan = linksPlan('tm-cycle', 2, PARENT);
		// t0 → caller closes caller → t0 (staged by the plan's first link, not stored yet)
		const back: RdfLinkOp = {
			...BASE,
			op: 'link',
			target: ref('t0'),
			section_tipo: SECTION,
			component_tipo: PARENT,
			model: null,
			to: CALLER,
			to_section_tipo: SECTION,
		};
		const report = await rdf(caller, [{ ...plan, ops: [...plan.ops, back] }]);
		// judged against the database alone, the link passes its op and the FLUSH meets the
		// loop: the whole IRI fails
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.skipped.map((entry) => entry.code)).toContain('tree.cycle');
		expect(await links(caller, PARENT)).toHaveLength(2);
		const t0 = report.created.find((entry) => entry.label.endsWith('/t0'))?.section_id;
		expect(t0).toBeGreaterThan(0);
		expect(await links(t0 as number, PARENT)).toEqual([]);
		expect((await portalHistory(caller, PARENT)).rows).toBe(2);
	}, 120_000);

	test('T: an IMMEDIATE parent-key write (a children link) sees the parent links staged before it — a loop is a skip at its op (tree.cycle), the IRI commits', async () => {
		const caller = await newRecord();
		// caller → t0 is staged (a broader link); caller.children ← t0 then writes t0's parent
		// key = caller AT ITS OP (a children write is saved, not staged): the loop
		const plan = linksPlan('tm-children-cycle', 1, PARENT);
		const narrower: RdfLinkOp = {
			...BASE,
			op: 'link',
			target: CALLER,
			section_tipo: SECTION,
			component_tipo: CHILDREN,
			model: null,
			to: ref('t0'),
			to_section_tipo: SECTION,
		};
		const report = await rdf(caller, [{ ...plan, ops: [...plan.ops, narrower] }]);
		// unseen by the children write's cycle check, the staged link met the loop at the flush:
		// the whole IRI failed
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.skipped.map((entry) => entry.code)).toContain('tree.cycle');
		expect(await links(caller, PARENT)).toHaveLength(1);
		const t0 = report.created.find((entry) => entry.label.endsWith('/t0'))?.section_id;
		expect(await links(t0 as number, PARENT)).toEqual([]);
	}, 120_000);

	test('T: an immediate children write that closes NO loop flushes the staged parent links once — the end of the IRI writes them no second time', async () => {
		const caller = await newRecord();
		const plan = linksPlan('tm-children-ok', 2, PARENT);
		// caller → t0 staged; then caller.children ← t1 (t1's parent = caller: no loop)
		const narrower: RdfLinkOp = {
			...BASE,
			op: 'link',
			target: CALLER,
			section_tipo: SECTION,
			component_tipo: CHILDREN,
			model: null,
			to: ref('t1'),
			to_section_tipo: SECTION,
		};
		const [term0, link0, term1] = plan.ops;
		const report = await rdf(caller, [
			{ ...plan, ops: [term0, link0, term1, narrower] as RdfImportOp[] },
		]);
		// re-saved at the end, the flushed links answer `duplicate`: a fault, the IRI rolls back
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(await links(caller, PARENT)).toHaveLength(1);
		const t1 = report.created.find((entry) => entry.label.endsWith('/t1'))?.section_id;
		expect(await links(t1 as number, PARENT)).toEqual([caller]);
		expect((await portalHistory(caller, PARENT)).rows).toBe(2);
	}, 120_000);

	test('T: an item the insert law DROPS (a self-link) is judged at its op — the field still flushes once, the IRI commits', async () => {
		const caller = await newRecord();
		const plan = linksPlan('tm-self', 3);
		const selfLink: RdfLinkOp = {
			...BASE,
			op: 'link',
			target: CALLER,
			section_tipo: SECTION,
			component_tipo: PORTAL,
			model: null,
			to: CALLER,
			to_section_tipo: SECTION,
		};
		const report = await rdf(caller, [{ ...plan, ops: [...plan.ops, selfLink] }]);
		// staged unjudged, the flush would meet a verdict it did not expect: the whole IRI would fail
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(await links(caller)).toHaveLength(3);
		expect((await portalHistory(caller)).rows).toBe(2);
	}, 120_000);
});
