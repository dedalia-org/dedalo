/**
 * AN IMPORT CODE LOOKUP THROUGH A component_alias FINDS THE HOLDER — the gate for
 * audit finding RCX-082 (2026-11-29 RC deep audit).
 *
 * THE DEFECT. `import_code_lookup.ts` decided every lookup by a byte-exact second
 * read (`byteExactMatches` → `readItems`), and `readItems` read the component's
 * items under the ALIAS tipo. A component_alias stores nothing under its own key:
 * the data lives under its TARGET's key (the module's own `storedKeyOf` says so).
 * So with an alias as the id component every lookup answered "none", the plan
 * created a record, the executor's claim re-check answered "none" again, and each
 * re-run of the same file added another full set of duplicates. The same
 * mis-keying sat in `findSectionIdsByFoldedText`.
 *
 * THE LAW. Every reader in the lookup resolves the DATA tipo first, exactly as
 * `storedKeyOf` does: one key per component, whoever names it.
 *
 * WHAT THIS FILE BUILDS: one scratch `zzicla` alias node (box-parked under test34,
 * so test3's edit form and section walk never see it) of test162 (the
 * non-translatable input_text code carrier), and records born through the
 * engine's write path, swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { readLockedComponentItems } from '../../src/core/section_record/component_items.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	findSectionIdByCode,
	findSectionIdsByCodes,
	findSectionIdsByFoldedText,
} from '../../src/core/tools/import_code_lookup.ts';
import { lockCodeClaim } from '../../src/core/tools/import_execute.ts';
import {
	claimTermIdentifiers,
	executeRdfImport,
	type RdfImportReport,
} from '../../tools/tool_import_rdf/server/rdf_import_execute.ts';
import type { RdfImportOp } from '../../tools/tool_import_rdf/server/rdf_import_plan.ts';
import { sweepActivityRows, sweepBulkRuns } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

/** The value-claim lock's own class (src/core/db/locks.ts; SEC7-098 gave each lock family one). */
const VALUE_CLAIM_LOCK_CLASS = 17580010;

const SECTION = 'test3';
const TABLE = 'matrix_test';
/** component_input_text, NON-translatable — the code carrier. */
const CODE = 'test162';
const SCRATCH_PARENT = 'test34';
const ALIAS_TLD = 'zzicla';
/** Scratch node: a component_alias of CODE. */
const CODE_ALIAS = `${ALIAS_TLD}1`;
/** component_select → dd64 (single choice), and its alias. */
const SELECT = 'test91';
const SELECT_ALIAS = `${ALIAS_TLD}2`;
/** component_portal → test3, and its alias. */
const PORTAL = 'test80';
const PORTAL_ALIAS = `${ALIAS_TLD}3`;
/** A single choice of ONE test3 record. */
const SINGLE = `${ALIAS_TLD}4`;
/** component_iri: where an intermediate holds its resource. */
const IRI = 'test140';
const RUN = `rcx082${Date.now().toString(36)}`;

const created: number[] = [];
const bulkIds = new Set<number>();
let root: Principal;
let holder = 0;
const identifier = `${RUN}-Núñez`;

beforeAll(async () => {
	await assertTestDatabase('import_code_lookup_alias_native');
	root = await resolvePrincipal(-1);
	await deleteTldNodes(ALIAS_TLD);
	for (const [tipo, target] of [
		[CODE_ALIAS, CODE],
		[SELECT_ALIAS, SELECT],
		[PORTAL_ALIAS, PORTAL],
	] as const) {
		await upsertDdOntologyNode({
			tipo,
			parent: SCRATCH_PARENT,
			model: 'component_alias',
			tld: ALIAS_TLD,
			term: { 'lg-spa': `scratch import alias of ${target}` },
			is_model: false,
			is_translatable: false,
			is_main: false,
			properties: { alias_of: target },
		});
	}
	await upsertDdOntologyNode({
		tipo: SINGLE,
		parent: SCRATCH_PARENT,
		model: 'component_select',
		tld: ALIAS_TLD,
		term: { 'lg-spa': 'scratch single choice of records' },
		is_model: false,
		is_translatable: false,
		is_main: false,
		properties: {
			source: {
				request_config: [{ sqo: { section_tipo: [{ value: [SECTION], source: 'section' }] } }],
			},
		},
	});
	await clearOntologyDerivedCaches();
	holder = await createSectionRecord(SECTION, -1);
	created.push(holder);
	const saved = await saveComponentData({
		componentTipo: CODE,
		sectionTipo: SECTION,
		sectionId: holder,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value: identifier }] }],
		userId: -1,
	});
	expect(saved.ok).toBe(true);
}, 30000);

afterAll(async () => {
	await deleteTldNodes(ALIAS_TLD);
	await clearOntologyDerivedCaches();
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepBulkRuns(bulkIds);
	await sweepActivityRows(SECTION, created);
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${created.join(',')}}`],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
});

describe('RCX-082: the lookup reads an alias id component under its DATA tipo', () => {
	test('control: the plain code component finds the holder', async () => {
		const found = await findSectionIdByCode(
			{ sectionTipo: SECTION, componentTipo: CODE },
			identifier,
			root,
		);
		expect(found).toBe(holder);
	});

	test('the alias finds the SAME holder (was: none → a duplicate per run)', async () => {
		const target = { sectionTipo: SECTION, componentTipo: CODE_ALIAS };
		expect(await findSectionIdByCode(target, identifier, root)).toBe(holder);
		expect(await findSectionIdsByCodes(target, [identifier], root)).toEqual([holder]);
	});

	test('a code with a star at an edge is text, not a wildcard (RDA-1590 follow-up)', async () => {
		// more look-alikes than the candidate cap, then the one the code names
		const store = async (value: string): Promise<number> => {
			const id = await createSectionRecord(SECTION, -1);
			created.push(id);
			const saved = await saveComponentData({
				componentTipo: CODE,
				sectionTipo: SECTION,
				sectionId: id,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', id: null, value: [{ value }] }],
				userId: -1,
			});
			expect(saved.ok).toBe(true);
			return id;
		};
		for (let n = 0; n < 55; n++) await store(`${RUN}star${n}`);
		const starred = await store(`${RUN}star*`);
		const target = { sectionTipo: SECTION, componentTipo: CODE };
		expect(await findSectionIdsByCodes(target, [`${RUN}star*`], root)).toEqual([starred]);
	}, 60000);

	test('a look-alike spelling is still not an address through the alias', async () => {
		const target = { sectionTipo: SECTION, componentTipo: CODE_ALIAS };
		// Same call, exact spelling: the holder (so the empty answer below is a
		// verdict of the byte comparison, not a reader that saw nothing).
		expect(await findSectionIdsByCodes(target, [identifier], root)).toEqual([holder]);
		expect(await findSectionIdsByCodes(target, [`${RUN}-Nunez`], root)).toHaveLength(0);
	});

	test('the folded-text reader keys the alias by its DATA tipo too', async () => {
		const reason = 'RCX-082 gate: alias key of the folded reader';
		const plain = await findSectionIdsByFoldedText(
			{ sectionTipo: SECTION, componentTipo: CODE },
			identifier.toUpperCase(),
			reason,
		);
		expect(plain).toEqual([holder]);
		const viaAlias = await findSectionIdsByFoldedText(
			{ sectionTipo: SECTION, componentTipo: CODE_ALIAS },
			identifier.toUpperCase(),
			reason,
		);
		expect(viaAlias).toEqual([holder]);
	});
});

/**
 * Whether ANOTHER session can take the claim lock of (section, stored key, value)
 * right now — `pg_try_advisory_xact_lock` in its own autocommit statement, so a
 * free lock is taken and released at once, a held one answers false.
 */
async function claimIsFree(componentTipo: string, value: string): Promise<boolean> {
	const rows = (await sql.unsafe('SELECT pg_try_advisory_xact_lock($1::int, hashtext($2)) AS got', [
		String(VALUE_CLAIM_LOCK_CLASS),
		`claim:${SECTION}:${componentTipo}:${value}`,
	])) as { got: boolean }[];
	return rows[0]?.got === true;
}

/** The backend pid of the transaction `whileHeld` holds its claim in (0: none held). */
let holderPid = 0;

/** Runs `claim` in a transaction held open while `probe` runs outside it. */
async function whileHeld(claim: () => Promise<void>, probe: () => Promise<void>): Promise<void> {
	let held: () => void = () => {};
	let release: () => void = () => {};
	const heldNow = new Promise<void>((resolve) => {
		held = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tx = withTransaction(async () => {
		await claim();
		const pid = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		holderPid = Number(pid[0]?.pid ?? 0);
		held();
		await released;
	});
	// A claim that throws ends the transaction before holding: fail AT ONCE with its own
	// error (racing `tx`), never hang to the test timeout with a detached rejection.
	await Promise.race([
		heldNow,
		tx.then(() => {
			throw new Error('whileHeld: the claim transaction ended before holding');
		}),
	]);
	try {
		await probe();
	} finally {
		release();
		await tx;
		holderPid = 0; // the claim is released: no later probe may scope to a dead backend
	}
}

describe('RCX-082: a claim through an alias locks the STORED key (one queue per identifier)', () => {
	const value = `${RUN}-claim`;

	test('mapped importers: lockCodeClaim via the alias holds the target key', async () => {
		expect(await claimIsFree(CODE, value)).toBe(true);
		await whileHeld(
			() => lockCodeClaim({ sectionTipo: SECTION, componentTipo: CODE_ALIAS, codes: [value] }),
			async () => {
				expect(await claimIsFree(CODE, value)).toBe(false);
			},
		);
		expect(await claimIsFree(CODE, value)).toBe(true);
	});

	test('tool_import_rdf: a term claim via an alias match component holds the target key', async () => {
		const op = {
			op: 'find_or_create',
			section_tipo: SECTION,
			match_component_tipo: CODE_ALIAS,
			match_value: value,
		};
		await whileHeld(
			() => claimTermIdentifiers([op] as never),
			async () => {
				expect(await claimIsFree(CODE, value)).toBe(false);
			},
		);
	});

	test('tool_import_rdf: claims are taken in the order of the RESOLVED keys (no crossed order)', async () => {
		// v1 < v2. Named as {alias/v1, target/v2}, the UNRESOLVED order is target/v2 first
		// (test162 < zzicla1); the resolved order is v1 first. A second run naming them
		// {target/v1, alias/v2} would take v1 first: two runs locking in crossed order
		// deadlock (40P01). Deterministic probe: hold v1 elsewhere; a correct claim waits
		// on v1 holding NOTHING, so v2 stays free while it waits.
		const v1 = `${RUN}-order-a`;
		const v2 = `${RUN}-order-b`;
		const ops = [
			{
				op: 'find_or_create',
				section_tipo: SECTION,
				match_component_tipo: CODE_ALIAS,
				match_value: v1,
			},
			{ op: 'find_or_create', section_tipo: SECTION, match_component_tipo: CODE, match_value: v2 },
		];
		let run: Promise<void> | null = null;
		await whileHeld(
			() => lockCodeClaim({ sectionTipo: SECTION, componentTipo: CODE, codes: [v1] }),
			async () => {
				run = withTransaction(() => claimTermIdentifiers(ops as never));
				await waitForBlockedAdvisoryLock();
				expect(await claimIsFree(CODE, v2), 'took v2 before v1: crossed order').toBe(true);
			},
		);
		await run;
		expect(await claimIsFree(CODE, v1)).toBe(true);
		expect(await claimIsFree(CODE, v2)).toBe(true);
	});
});

/**
 * Until a session waits on an advisory lock THIS leg's claim holds — this database, the
 * key granted to `whileHeld`'s own backend (review fold 17be5efb3e..79bfb54068 #8: an
 * unrelated waiter, another lane's database included, must not satisfy the probe).
 * Bounded: 5 s, then the leg fails.
 */
async function waitForBlockedAdvisoryLock(): Promise<void> {
	expect(holderPid, 'no claim held').toBeGreaterThan(0);
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n
			   FROM pg_locks waiting
			   JOIN pg_locks holding
			     ON holding.locktype = 'advisory' AND holding.granted AND holding.pid = $1
			    AND holding.database = waiting.database AND holding.classid = waiting.classid
			    AND holding.objid = waiting.objid AND holding.objsubid = waiting.objsubid
			  WHERE waiting.locktype = 'advisory' AND NOT waiting.granted
			    AND waiting.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
			[holderPid],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return;
		await Bun.sleep(20);
	}
	throw new Error('the claim never waited on the held lock');
}

describe('RDA-085: what is stored under an alias is read before the RDF import writes', () => {
	const base = { ontology_tipo: 'zzicla9', rdf_predicate: 'zz:p', section_tipo: SECTION };
	const caller = { kind: 'caller' } as const;
	const choice = (sectionId: number) => ({
		type: 'dd151',
		section_tipo: 'dd64',
		section_id: sectionId,
		from_component_tipo: SELECT,
	});

	async function newRecord(): Promise<number> {
		const id = await createSectionRecord(SECTION, -1);
		created.push(id);
		return id;
	}

	async function curate(sectionId: number, componentTipo: string, value: unknown[]): Promise<void> {
		const saved = await saveComponentData({
			componentTipo,
			sectionTipo: SECTION,
			sectionId,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', id: null, value }],
			userId: -1,
		});
		expect(saved.ok).toBe(true);
	}

	const items = async (sectionId: number, componentTipo: string) =>
		(await withTransaction(() =>
			readLockedComponentItems({ sectionTipo: SECTION, sectionId, componentTipo }),
		)) as Record<string, unknown>[];

	async function run(sectionId: number, ops: unknown[]): Promise<RdfImportReport> {
		const report = await executeRdfImport({
			caller: { section_tipo: SECTION, section_id: sectionId },
			plans: [
				{
					subject: `http://zz.test/${RUN}`,
					class_tipo: 'zzicla9',
					section_tipo: SECTION,
					ops: ops as RdfImportOp[],
				},
			],
			principal: root,
			bulkLabel: 'import_code_lookup_alias_native',
		});
		if (report.bulk_process_id !== null) bulkIds.add(report.bulk_process_id);
		for (const born of report.created) created.push(Number(born.section_id));
		expect(report.iris[0]?.error ?? null).toBeNull();
		return report;
	}

	const set = (componentTipo: string, value: unknown) => ({
		...base,
		op: 'set',
		target: caller,
		component_tipo: componentTipo,
		model: null,
		lang: 'lg-nolan',
		value: [value],
	});

	test("a curator's single choice and text stand, named by their aliases", async () => {
		const id = await newRecord();
		await curate(id, SELECT, [choice(1)]);
		await curate(id, CODE, [{ value: 'curator', lang: 'lg-nolan' }]);
		const report = await run(id, [
			set(SELECT_ALIAS, choice(2)),
			set(CODE_ALIAS, { value: 'remote', lang: 'lg-nolan' }),
		]);
		expect(report.written).toHaveLength(0);
		expect(report.skipped.map((entry) => entry.reason)).toEqual([
			'already set (single choice) — never overwritten',
			'not empty in lg-nolan — never overwritten',
		]);
		expect((await items(id, SELECT)).map((item) => Number(item.section_id))).toEqual([1]);
		expect((await items(id, CODE)).map((item) => item.value)).toEqual(['curator']);
	});

	/** caller.`field` → a record of test3 whose IRI is `resource`. */
	const intermediateOps = (field: string, resource: string) => [
		{
			...base,
			op: 'intermediate',
			key: 'between',
			target: caller,
			component_tipo: field,
			model: null,
			intermediate_section_tipo: SECTION,
			match_value: resource,
			path: [
				{ parent: SECTION, section_tipo: SECTION, component_tipo: field },
				{ parent: field, section_tipo: SECTION, component_tipo: IRI },
			],
		},
		{
			...set(IRI, { iri: resource }),
			target: { kind: 'found_or_created', key: 'between' },
		},
	];

	test('a second run finds the intermediate the first one linked through the alias', async () => {
		const id = await newRecord();
		const ops = intermediateOps(PORTAL_ALIAS, `http://zz.test/${RUN}/resource`);
		expect((await run(id, ops)).created).toHaveLength(1);
		expect(await items(id, PORTAL)).toHaveLength(1);
		expect((await run(id, ops)).created).toHaveLength(0);
		expect(await items(id, PORTAL)).toHaveLength(1);
	});

	test('an intermediate whose link is not written is not created either', async () => {
		const id = await newRecord();
		await curate(id, SINGLE, [
			{ type: 'dd151', section_tipo: SECTION, section_id: holder, from_component_tipo: SINGLE },
		]);
		const report = await run(id, intermediateOps(SINGLE, `http://zz.test/${RUN}/unlinked`));
		expect(report.created).toHaveLength(0);
		expect(report.skipped.map((entry) => entry.reason).join(' ')).toContain(
			'already set (single choice)',
		);
		expect((await items(id, SINGLE)).map((item) => Number(item.section_id))).toEqual([holder]);
	});
});
