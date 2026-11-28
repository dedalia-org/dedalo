/**
 * THE RDF TERM IDENTIFIER IS CLAIMED UNDER LOCK, INSIDE THE IRI'S TRANSACTION —
 * the RCD-22 sibling gate for tools/tool_import_rdf (2026-11-28, RC delta).
 *
 * THE DEFECT. The executor's `find_or_create` matched a linked term by its
 * identifier (and its equivalents) with a plain search and, on "none", CREATED
 * the term — no lock on the identifier. Two imports linking one term at once
 * (two callers citing one mint, the maintenance lane running two jobs) both saw
 * "none" and both created: two records holding one IRI, and every later lookup
 * by it was a `resource.conflict` until a human merged them.
 *
 * THE LAW (the RCD-22 law of the mapped importers, import_code_claim_native):
 * FIRST in the IRI's transaction, before any op, the executor takes the value
 * claim lock (`acquireValueClaimLock(section, match component, value)`) of every
 * identifier every find_or_create of the plan names — its own and each
 * equivalent (twins included) — deduped, in ONE sorted order (deadlock-free
 * between two runs naming the same terms in different orders). The lookup then
 * runs under the lock: a term a concurrent import created is waited on, then
 * FOUND and linked, never created twice.
 *
 * Situation: test3 records created at runtime (test140 component_iri is the
 * match component), unique IRIs per process, swept with their TM, activity and
 * the dd800 runs they minted. No ontology node is created.
 *
 * Wire contract: WC-2026-11-28-rdf-term-claim.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	acquireNodeLock,
	acquireValueClaimLock,
	sql,
	withTransaction,
} from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	executeRdfImport,
	RDF_MAX_IRI_CLAIMS,
	RDF_MAX_TERM_IDENTIFIERS,
	type RdfImportReport,
} from '../../tools/tool_import_rdf/server/rdf_import_execute.ts';
import type {
	RdfDdoStep,
	RdfFindOrCreateOp,
	RdfImportOp,
	RdfImportPlan,
	RdfIntermediateOp,
	RdfLinkOp,
	RdfSetOp,
} from '../../tools/tool_import_rdf/server/rdf_import_plan.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const IRI = 'test140'; // component_iri, not translatable — the match component
const PORTAL = 'test80'; // component_portal → test3
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const RUN = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const iriOf = (name: string): string => `http://zz.test/rdfclaim/${RUN}/${name}`;
const BASE = { ontology_tipo: 'zzrdfclaim1', rdf_predicate: 'zz:predicate' } as const;
const CALLER = { kind: 'caller' } as const;

const records = new Set<number>();
const bulkIds = new Set<number>();
const touchedIris = new Set<string>();

function term(key: string, identifier: string, equivalents?: string[]): RdfFindOrCreateOp {
	touchedIris.add(identifier);
	for (const value of equivalents ?? []) touchedIris.add(value);
	return {
		...BASE,
		op: 'find_or_create',
		key,
		class_tipo: 'zzrdfclaim2',
		section_tipo: SECTION,
		match_component_tipo: IRI,
		match_model: 'component_iri',
		match_lang: 'lg-nolan',
		match_value: identifier,
		match_item: { iri: identifier },
		needs_fetch_iri: null,
		...(equivalents === undefined ? {} : { match_equivalents: equivalents }),
	};
}

function linkTo(key: string): RdfLinkOp {
	return {
		...BASE,
		op: 'link',
		target: CALLER,
		section_tipo: SECTION,
		component_tipo: PORTAL,
		model: null,
		to: { kind: 'found_or_created', key },
		to_section_tipo: SECTION,
	};
}

/** caller.test80 → intermediate (test3) .test140 = the resource IRI: a path ending in a VALUE, no term. */
const LEAF_PATH: RdfDdoStep[] = [
	{ section_tipo: SECTION, component_tipo: PORTAL, parent: SECTION },
	{ section_tipo: SECTION, component_tipo: IRI, parent: PORTAL },
];

function intermediate(key: string, resource: string): RdfIntermediateOp {
	touchedIris.add(resource);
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
		path: LEAF_PATH,
	};
}

function setIri(key: string, resource: string): RdfSetOp {
	return {
		...BASE,
		op: 'set',
		target: { kind: 'found_or_created', key },
		section_tipo: SECTION,
		component_tipo: IRI,
		model: 'component_iri',
		lang: 'lg-nolan',
		value: [{ iri: resource }],
	};
}

/** `count` distinct equivalents of `name` (each also has its twin: 2 identifiers apiece). */
function manyEquivalents(name: string, count: number): string[] {
	return Array.from({ length: count }, (_, index) => iriOf(`${name}-eq${index}`));
}

function plan(name: string, ops: RdfImportOp[]): RdfImportPlan {
	return { subject: iriOf(name), class_tipo: 'zzrdfclaim2', section_tipo: SECTION, ops };
}

async function newCaller(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	records.add(id);
	return id;
}

async function run(callerId: number, plans: RdfImportPlan[]): Promise<RdfImportReport> {
	const report = await executeRdfImport({
		caller: { section_tipo: SECTION, section_id: callerId },
		plans,
		principal: ROOT,
		bulkLabel: 'rdf_import_term_claim_native',
	});
	if (report.bulk_process_id !== null) bulkIds.add(report.bulk_process_id);
	for (const created of report.created) {
		if (created.section_tipo === SECTION) records.add(created.section_id);
	}
	return report;
}

/** Every test3 record whose test140 holds `iri` (the rows, never the report). */
async function holdersOf(iri: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM ${TABLE}
		  WHERE section_tipo = $1 AND iri -> $2::text @> $3::text::jsonb
		  ORDER BY section_id`,
		[SECTION, IRI, JSON.stringify([{ iri }])],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** The test3 ids the caller's portal links to. */
async function linkedFrom(callerId: number): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT (l ->> 'section_id')::int AS id
		   FROM ${TABLE}, jsonb_array_elements(COALESCE(relation -> $3::text, '[]'::jsonb)) AS l
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, callerId, PORTAL],
	)) as { id: number }[];
	return rows.map((row) => Number(row.id));
}

/** Does any backend wait on a lock `pid` holds? (identity, not a sleep) */
async function waitUntilBlockedBy(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity
			  WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
			[String(pid)],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
}

/** Is the claim of `value` FREE right now? (taken and released in a throwaway tx) */
async function claimIsFree(value: string): Promise<boolean> {
	const key = `claim:${SECTION}:${IRI}:${value}`;
	return withTransaction(async () => {
		const rows = (await sql.unsafe('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [
			key,
		])) as { ok: boolean }[];
		return rows[0]?.ok === true;
	});
}

/**
 * ANOTHER IMPORT, mid-flight: it holds the claim of `claimed` and has CREATED a
 * record holding `stored`, uncommitted, until `release()`.
 */
function claimingWriter(claimed: string, stored: string = claimed) {
	let release: () => void = () => {};
	const hold = new Promise<void>((resolveHold) => {
		release = resolveHold;
	});
	let signalReady: (value: { pid: number; holder: number }) => void = () => {};
	const ready = new Promise<{ pid: number; holder: number }>((resolveReady) => {
		signalReady = resolveReady;
	});
	const done = withTransaction(async () => {
		const pidRows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		await acquireValueClaimLock(SECTION, IRI, claimed);
		const holder = await createSectionRecord(SECTION, -1, new Date());
		records.add(holder);
		const saved = await saveComponentData({
			componentTipo: IRI,
			sectionTipo: SECTION,
			sectionId: holder,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', id: null, value: [{ iri: stored }] }],
			userId: -1,
		});
		expect(saved.ok).toBe(true);
		signalReady({ pid: Number(pidRows[0]?.pid ?? 0), holder });
		await hold;
	});
	return { ready, release: () => release(), done };
}

describe.if(DB_READY)('RCD-22 sibling: tool_import_rdf find_or_create claims under lock', () => {
	beforeAll(async () => {
		await assertTestDatabase('rdf_import_term_claim_native');
	});

	afterAll(async () => {
		await assertTestDatabase('rdf_import_term_claim_native');
		for (const iri of touchedIris) {
			for (const id of await holdersOf(iri)) records.add(id);
		}
		for (const id of records) await cleanScratchRecord(SECTION, id, TABLE);
		const bulkTable = (await getMatrixTableFromTipo('dd800')) ?? 'matrix_notes';
		for (const id of bulkIds) await cleanScratchRecord('dd800', id, bulkTable);
		const ours = [...records];
		await sweepActivityRows(SECTION, ours);
		await sweepActivityRows('dd800', [...bulkIds]);
		expect(await countActivityRows(SECTION, ours)).toBe(0);
		expect(await countActivityRows('dd800', [...bulkIds])).toBe(0);
		const left = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::int[])`,
			[SECTION, ours.join(',')],
		)) as { n: number }[];
		expect(left[0]?.n ?? -1).toBe(0);
	});

	test('the claim is WAITED ON: a run blocks on a concurrent import holding the term, then LINKS the record it committed', async () => {
		const mint = iriOf('waits');
		const caller = await newCaller();
		const writer = claimingWriter(mint);
		const { pid, holder } = await writer.ready;
		const importing = run(caller, [plan('waits', [term('mint', mint), linkTo('mint')])]);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		writer.release();
		await writer.done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect(report.created).toEqual([]);
		expect(await holdersOf(mint)).toEqual([holder]);
		expect(await linkedFrom(caller)).toEqual([holder]);
	});

	test('every EQUIVALENT is claimed: a writer holding the claim of an equivalent is waited on, its record linked by it', async () => {
		const own = iriOf('equiv-own');
		const equivalent = iriOf('equiv-other');
		const caller = await newCaller();
		const writer = claimingWriter(equivalent);
		const { pid, holder } = await writer.ready;
		const importing = run(caller, [
			plan('equiv', [term('mint', own, [equivalent]), linkTo('mint')]),
		]);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		writer.release();
		await writer.done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect(report.created).toEqual([]);
		expect(await linkedFrom(caller)).toEqual([holder]);
		// Found by its equivalent, the record is given the term's own identifier.
		expect(await holdersOf(own)).toEqual([holder]);
	});

	test('the http/https TWIN is claimed too: a writer holding the twin spelling is waited on', async () => {
		const own = iriOf('twin');
		const twin = own.replace('http://', 'https://');
		touchedIris.add(twin);
		const caller = await newCaller();
		const writer = claimingWriter(twin);
		const { pid, holder } = await writer.ready;
		const importing = run(caller, [plan('twin', [term('mint', own), linkTo('mint')])]);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		writer.release();
		await writer.done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect(report.created).toEqual([]);
		expect(await linkedFrom(caller)).toEqual([holder]);
	});

	test('claims are taken BEFORE any op, in ONE sorted order: blocked on the first claim, the run holds none of the later ones', async () => {
		const first = iriOf('order-a');
		const later = iriOf('order-b');
		expect(first < later).toBe(true);
		const caller = await newCaller();
		const writer = claimingWriter(first);
		const { pid, holder } = await writer.ready;
		// The plan names the LATER term first: a per-op lock would hold its claim
		// while it waits on the earlier one (the deadlock shape between two runs
		// naming the same terms in opposite orders).
		const importing = run(caller, [
			plan('order', [term('b', later), term('a', first), linkTo('a'), linkTo('b')]),
		]);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		const laterFree = await claimIsFree(later);
		const bornWhileBlocked = await holdersOf(later);
		writer.release();
		await writer.done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect(laterFree).toBe(true);
		expect(bornWhileBlocked).toEqual([]);
		expect(report.created.map((entry) => entry.label)).toEqual([later]);
		expect(await holdersOf(first)).toEqual([holder]);
		expect(await holdersOf(later)).toHaveLength(1);
	});

	test('two CONCURRENT runs linking one new term: exactly one record, both callers link it', async () => {
		const mint = iriOf('concurrent');
		const callers = [await newCaller(), await newCaller()];
		const reports = await Promise.all(
			callers.map((caller, index) =>
				run(caller, [plan(`concurrent-${index}`, [term('mint', mint), linkTo('mint')])]),
			),
		);
		expect(reports.map((report) => report.iris[0]?.error ?? null)).toEqual([null, null]);
		expect(reports.map((report) => report.created.length).sort()).toEqual([0, 1]);
		const holders = await holdersOf(mint);
		expect(holders).toHaveLength(1);
		expect(await linkedFrom(callers[0] as number)).toEqual(holders);
		expect(await linkedFrom(callers[1] as number)).toEqual(holders);
	});

	test('two concurrent runs naming two new terms in OPPOSITE orders: no deadlock, one record each', async () => {
		const a = iriOf('cross-a');
		const b = iriOf('cross-b');
		const callers = [await newCaller(), await newCaller()];
		const orders = [
			[term('a', a), term('b', b), linkTo('a'), linkTo('b')],
			[term('b', b), term('a', a), linkTo('b'), linkTo('a')],
		];
		const reports = await Promise.all(
			callers.map((caller, index) => run(caller, [plan(`cross-${index}`, orders[index] ?? [])])),
		);
		expect(reports.map((report) => report.iris[0]?.error ?? null)).toEqual([null, null]);
		expect(await holdersOf(a)).toHaveLength(1);
		expect(await holdersOf(b)).toHaveLength(1);
	});

	// --- the claim is BOUNDED: remote equivalents never exhaust the lock table ---

	test('a term naming more identifiers than one term may claim is REFUSED: never claimed, matched or created; the rest imports', async () => {
		const huge = iriOf('huge');
		const plain = iriOf('huge-plain');
		const equivalents = manyEquivalents('huge', RDF_MAX_TERM_IDENTIFIERS / 2);
		const caller = await newCaller();
		const report = await run(caller, [
			plan('huge', [
				term('huge', huge, equivalents),
				term('plain', plain),
				linkTo('huge'),
				linkTo('plain'),
			]),
		]);
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.created.map((entry) => entry.label)).toEqual([plain]);
		expect(await holdersOf(huge)).toEqual([]);
		const refused = report.skipped.filter((entry) => entry.reason.includes('identifiers'));
		expect(refused).toHaveLength(1);
		expect(refused[0]?.component_tipo).toBe(IRI);
		expect(await linkedFrom(caller)).toEqual(await holdersOf(plain));
	});

	test('a term AT the per-term bound is claimed and created (the bound is not off by one)', async () => {
		const own = iriOf('atbound');
		// own + twin + (n equivalents × 2) = the bound exactly.
		const equivalents = manyEquivalents('atbound', RDF_MAX_TERM_IDENTIFIERS / 2 - 1);
		const caller = await newCaller();
		const report = await run(caller, [plan('atbound', [term('t', own, equivalents), linkTo('t')])]);
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.created.map((entry) => entry.label)).toEqual([own]);
		expect(await holdersOf(own)).toHaveLength(1);
	});

	test('an IRI whose terms name more claims than one IRI may take FAILS CLOSED (typed, nothing written), before any claim', async () => {
		const perTerm = RDF_MAX_TERM_IDENTIFIERS / 2 - 1; // each term at its bound
		const terms = Math.floor(RDF_MAX_IRI_CLAIMS / RDF_MAX_TERM_IDENTIFIERS) + 1;
		const ops: RdfImportOp[] = [];
		const owns: string[] = [];
		for (let index = 0; index < terms; index++) {
			const own = iriOf(`iricap-${index}`);
			owns.push(own);
			ops.push(
				term(`t${index}`, own, manyEquivalents(`iricap-${index}`, perTerm)),
				linkTo(`t${index}`),
			);
		}
		const caller = await newCaller();
		const report = await run(caller, [plan('iricap', ops)]);
		const failure = report.iris[0]?.failure as
			| { code?: string; details?: { limit?: number } }
			| undefined;
		expect(failure?.code).toBe('tool.rdf_graph_too_large');
		expect(failure?.details?.limit).toBe(RDF_MAX_IRI_CLAIMS);
		expect(report.created).toEqual([]);
		for (const own of owns) expect(await holdersOf(own)).toEqual([]);
		expect(await linkedFrom(caller)).toEqual([]);
	});

	// --- the INTERMEDIATE sibling: one caller, one intermediate per resource ---

	test('an intermediate run WAITS on another import holding the caller, then FINDS the intermediate it committed', async () => {
		const resource = iriOf('inter-wait');
		const caller = await newCaller();
		let release: () => void = () => {};
		const hold = new Promise<void>((resolveHold) => {
			release = resolveHold;
		});
		let signalReady: (value: { pid: number; holder: number }) => void = () => {};
		const ready = new Promise<{ pid: number; holder: number }>((resolveReady) => {
			signalReady = resolveReady;
		});
		// ANOTHER IMPORT, mid-flight: it holds the caller and has created + linked
		// the intermediate holding the resource, uncommitted.
		const done = withTransaction(async () => {
			const pidRows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
			await acquireNodeLock(SECTION, caller);
			const holder = await createSectionRecord(SECTION, -1, new Date());
			records.add(holder);
			const leaf = await saveComponentData({
				componentTipo: IRI,
				sectionTipo: SECTION,
				sectionId: holder,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', id: null, value: [{ iri: resource }] }],
				userId: -1,
			});
			const link = await saveComponentData({
				componentTipo: PORTAL,
				sectionTipo: SECTION,
				sectionId: caller,
				lang: 'lg-nolan',
				changedData: [
					{
						action: 'set_data',
						id: null,
						value: [
							{
								type: 'dd151',
								section_tipo: SECTION,
								section_id: holder,
								from_component_tipo: PORTAL,
							},
						],
					},
				],
				userId: -1,
			});
			expect(leaf.ok && link.ok).toBe(true);
			signalReady({ pid: Number(pidRows[0]?.pid ?? 0), holder });
			await hold;
		});
		const { pid, holder } = await ready;
		const importing = run(caller, [
			plan('inter-wait', [intermediate('i', resource), setIri('i', resource)]),
		]);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		release();
		await done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.created).toEqual([]);
		expect(await linkedFrom(caller)).toEqual([holder]);
		expect(await holdersOf(resource)).toEqual([holder]);
	});

	test('two CONCURRENT runs into ONE caller, one intermediate resource: exactly one intermediate, linked once', async () => {
		const resource = iriOf('inter-concurrent');
		const caller = await newCaller();
		const reports = await Promise.all(
			[0, 1].map((index) =>
				run(caller, [
					plan(`inter-concurrent-${index}`, [intermediate('i', resource), setIri('i', resource)]),
				]),
			),
		);
		expect(reports.map((report) => report.iris[0]?.error ?? null)).toEqual([null, null]);
		const holders = await holdersOf(resource);
		expect(holders).toHaveLength(1);
		expect(await linkedFrom(caller)).toEqual(holders);
	});
});
