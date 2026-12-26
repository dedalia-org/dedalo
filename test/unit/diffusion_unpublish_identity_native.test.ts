/**
 * UNPUBLISH IDENTITY — the doors that prove a record left the public tier judge
 * it by the SAME identity and the SAME gate the publish side used (C6 ledger
 * cluster, delta re-audit 2026-12).
 *
 *  - RCY-089: an element ALIAS publishes under its own tipo; the target map
 *    named the real node, so an alias-keyed pending row found no target and
 *    went terminal while the copy stayed public.
 *  - RCY-095: the delete door and the reconcile read the REAL node's
 *    service_name; an alias declaring its own published elsewhere.
 *  - RCY-090: a per-record file unlinked while the directory's merged
 *    document + zip still carried the record — 'unpublished' was false.
 *  - RCY-092: a publish superseded only its OWN element's runner debt; another
 *    element writing the same table kept a debt that deleted the fresh row.
 *  - RCY-099: a record re-born at the same address (explicit-id create) read
 *    'live' for the dead generation's debt — the debt was superseded unpaid.
 *  - RCY-093: the plan's table-level is_publishable (the runner's FIRST gate)
 *    was ignored by the settle and the reconcile.
 *  - RCY-251: the reconcile apply removed what the scan judged a ghost without
 *    re-asking under the fence — a record republished meanwhile was removed.
 *  - RCY-246: a confirmed runner withdrawal wrote no ledger row: the record's
 *    publication history kept saying 'published'.
 *  - RCX-204: the retry window was caller-sized (no upper bound).
 *
 * The situation is BUILT (zzui scratch TLD under the configured domain name,
 * torn down after); records are created at runtime in matrix_test; the dd1758
 * ledger is this file's own scratch table; the files root is a marked scratch.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import { existsSync, fstatSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readEnv } from '../../src/config/env.ts';
import { deleteDdOntologyNode, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import {
	insertMatrixRecordWithCounter,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { recordTimeMachine } from '../../src/core/db/time_machine.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { spyOnListings } from '../helpers/directory_listing_spy.ts';
import { spyFileHandleSync } from '../helpers/file_handle_sync_spy.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const SCRATCH_ACTIVITY_TABLE = 'dedalo_ts_test_zzui_activity';
const PRELOAD_ACTIVITY_TABLE = process.env.DIFFUSION_ACTIVITY_TABLE;
process.env.DIFFUSION_ACTIVITY_TABLE = SCRATCH_ACTIVITY_TABLE;
const ROOT = scratchDir('ts_zzui_unpublish_identity');
const PRELOAD_FILES_ROOT = process.env.DEDALO_DIFFUSION_FILES_ROOT;

import { openEpochIfReborn, recordEpoch } from '../../src/core/db/record_generation.ts';
import {
	assertPublicationsKnown,
	DECIDED_BY_KEY,
	DECIDED_BY_RECONCILE,
	DECIDED_BY_RUNNER,
	DIFFUSION_ACTION,
	EPOCH_KEY,
	getNativeMediaIndexOps,
	ledgerUnpublishIntent,
	logDiffusionActivity,
	MAX_RETRY_WINDOW,
	pruneSettledLedgerRows,
	RETRY_STAMP_KEY,
	ROLLED_BACK_REASON,
	rebuildMediaIndex,
	registerNativeDiffusionSqlDelete,
	registerNativeMediaIndex,
	resetNativeDiffusionSqlDeleteForTests,
	resetNativeMediaIndexForTests,
	resolvePublishedFilePath,
	retryWindow,
	type SettleProbes,
	settlePendingRowForTests,
	supersedeOwedUnpublishesOnPublish,
	unlinkPublishedFiles,
	withdrawUnpublishIntent,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	clearDiffusionTargetsCache,
	type DiffusionSqlTarget,
	getAllSectionDiffusionTargets,
	getSectionDiffusionTargets,
	haveSectionDiffusion,
} from '../../src/core/diffusion_bridge/diffusion_map.ts';
import { readPublicationHistory } from '../../src/core/diffusion_bridge/publication_history.ts';
import {
	type MatrixVerdict,
	recordPublicationVerdicts,
} from '../../src/core/diffusion_bridge/record_verdict.ts';
import {
	DIFFUSION_TARGET_LOCK_CLASS,
	fileTargetLockKey,
} from '../../src/core/diffusion_bridge/target_lock.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import * as mountedTree from '../../src/core/media/mounted_tree.ts';
import {
	getMatrixTableFromTipo,
	getSectionTableVerdict,
} from '../../src/core/ontology/resolver.ts';
import { sectionPublishableOverride } from '../../src/diffusion/api/publication_override.ts';
import { getCompiledPlan } from '../../src/diffusion/plan/cache.ts';
import type { FieldPlan, PublicationPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	getDatabaseNameForElement,
	getSectionNodeForElement,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { removeOrLedgerDebt } from '../../src/diffusion/runner.ts';
import { auditPublishedLangs } from '../../src/diffusion/targets/mariadb/lang_sweep.ts';
import {
	combineOverrides,
	ghostRecheck,
	isUnjudgeable,
	overrideLookup,
	type PublicTierGhost,
	scanPublicTier,
	type TargetPoolOf,
	unpublishGhosts,
} from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import * as mediaIndexStore from '../../src/diffusion/targets/mediastore/media_index.ts';
import { overrideMediaIndexBaseForTests } from '../../src/diffusion/targets/mediastore/media_index.ts';
import { localCloseContext } from '../../src/diffusion/writers/files.ts';
import { xmlWriter } from '../../src/diffusion/writers/xml.ts';

/** The record section of the sql legs (matrix_test). */
const SQL_SECTION = 'test3';
const TABLE = 'matrix_test';
/** The scratch section of the file legs (no records needed: the doors take ids). */
const FILE_SECTION = 'zzui1';
/** The second section the same xml elements publish (RDA-792). */
const FILE_SECTION_TWO = 'zzui28';
/**
 * RDF-2: a section on the shipped matrix_table node 'matrix_structurations', a table this version
 * does not hold. Its own test writes it: a situation refuses a section whose table is unknown.
 */
const MISDECLARED_SECTION = 'zzui29';
const FOREIGN_TABLE_NODE = 'dd489';
/** The MariaDB table an element publishes that section to. */
const MISDECLARED_TABLE_NODE = 'zzui30';
/** The real xml element and its alias (the alias declares its OWN service). */
const REAL_XML = 'zzui2';
const ALIAS_XML = 'zzui4';
const REAL_SERVICE = 'uisvc_real';
const ALIAS_SERVICE = 'uisvc_alias';
/** Two sql elements writing ONE table (zzui_db.zzui_shared) of test3. */
const SQL_ELEMENT_A = 'zzui5';
const SQL_ELEMENT_B = 'zzui8';
/** An rdf element whose class relates TWO sections: it publishes the first (RDA-553). */
const RDF_ELEMENT = 'zzui11';
const RDF_FIRST = 'zzui13';
const RDF_SECOND = 'zzui14';
/** Two aliases of ONE sql element, the first before it and with its own table_alias (RDA-618). */
const ALIASED_SECTION = 'zzui20';
const TABLE_ALIAS_ELEMENT = 'zzui21';
const ALIASED_REAL = 'zzui22';
const PLAIN_ALIAS_ELEMENT = 'zzui23';
/** The merged document + zip the xml close lands next to the record files. */
const XML_CONSOLIDATED = ['diffusion_xml_merged.xml', 'diffusion_xml.zip'] as const;

function buildSituation() {
	const domainName = readEnv('DEDALO_DIFFUSION_DOMAIN');
	if (domainName === undefined || domainName === '') {
		throw new Error(
			'DEDALO_DIFFUSION_DOMAIN is unset — the unpublish identity gate cannot be built',
		);
	}
	const sqlElement = { diffusion: { type: 'sql' } };
	return situation({
		name: 'zzui unpublish identity',
		tld: 'zzui',
		nodes: [
			{
				tipo: 'zzui0',
				parent: 'dd1190',
				model: 'diffusion_domain',
				term: { 'lg-spa': domainName },
			},
			{
				tipo: FILE_SECTION,
				parent: 'test1',
				model: 'section',
				term: { 'lg-spa': 'zzui file section' },
			},
			{
				tipo: REAL_XML,
				parent: 'zzui0',
				model: 'diffusion_element',
				term: { 'lg-spa': 'zzui real xml element' },
				properties: { diffusion: { type: 'xml', service_name: REAL_SERVICE } },
			},
			{
				tipo: 'zzui3',
				parent: REAL_XML,
				model: 'owl:Class',
				term: { 'lg-spa': 'nmo:ZzuiClass' },
				relations: [{ tipo: FILE_SECTION }],
			},
			{
				tipo: 'zzui27',
				parent: REAL_XML,
				model: 'owl:Class',
				term: { 'lg-spa': 'nmo:ZzuiSecond' },
				relations: [{ tipo: FILE_SECTION_TWO }],
			},
			{
				tipo: FILE_SECTION_TWO,
				parent: 'test1',
				model: 'section',
				term: { 'lg-spa': 'zzui second file section' },
			},
			{
				tipo: ALIAS_XML,
				parent: 'zzui0',
				model: 'diffusion_element_alias',
				term: { 'lg-spa': 'zzui alias xml element' },
				relations: [{ tipo: REAL_XML }],
				properties: { diffusion: { type: 'xml', service_name: ALIAS_SERVICE } },
			},
			{
				tipo: SQL_ELEMENT_A,
				parent: 'zzui0',
				model: 'diffusion_element',
				term: { 'lg-spa': 'zzui sql element a' },
				properties: sqlElement,
			},
			{ tipo: 'zzui6', parent: SQL_ELEMENT_A, model: 'database', term: { 'lg-spa': 'zzui_db' } },
			{
				tipo: 'zzui7',
				parent: SQL_ELEMENT_A,
				model: 'table',
				term: { 'lg-spa': 'zzui_shared' },
				relations: [{ tipo: SQL_SECTION }],
				// RCY-093: the table-level override the runner's gate asks FIRST.
				properties: { is_publishable: true },
			},
			{
				tipo: SQL_ELEMENT_B,
				parent: 'zzui0',
				model: 'diffusion_element',
				term: { 'lg-spa': 'zzui sql element b' },
				properties: sqlElement,
			},
			{ tipo: 'zzui9', parent: SQL_ELEMENT_B, model: 'database', term: { 'lg-spa': 'zzui_db' } },
			{
				tipo: 'zzui10',
				parent: SQL_ELEMENT_B,
				model: 'table',
				term: { 'lg-spa': 'zzui_shared' },
				relations: [{ tipo: SQL_SECTION }],
			},
			...[RDF_FIRST, RDF_SECOND].map((tipo) => ({
				tipo,
				parent: 'test1',
				model: 'section',
				term: { 'lg-spa': `${tipo} section` },
			})),
			{
				tipo: RDF_ELEMENT,
				parent: 'zzui0',
				model: 'diffusion_element',
				term: { 'lg-spa': 'zzui rdf element' },
				properties: { diffusion: { type: 'rdf', service_name: 'uisvc_rdf' } },
			},
			{
				tipo: 'zzui12',
				parent: RDF_ELEMENT,
				model: 'owl:Class',
				term: { 'lg-spa': 'nmo:TypeSeriesItem' },
				relations: [{ tipo: RDF_FIRST }, { tipo: RDF_SECOND }],
			},
			{
				tipo: ALIASED_SECTION,
				parent: 'test1',
				model: 'section',
				term: { 'lg-spa': 'zzui aliased section' },
			},
			{
				tipo: TABLE_ALIAS_ELEMENT,
				parent: 'zzui0',
				model: 'diffusion_element_alias',
				term: { 'lg-spa': 'zzui alias with its own table' },
				relations: [{ tipo: ALIASED_REAL }],
			},
			{
				tipo: 'zzui24',
				parent: TABLE_ALIAS_ELEMENT,
				model: 'table_alias',
				term: { 'lg-spa': 'zzui_table_alias' },
				relations: [{ tipo: 'zzui26' }],
			},
			{
				tipo: ALIASED_REAL,
				parent: 'zzui0',
				model: 'diffusion_element',
				term: { 'lg-spa': 'zzui aliased element' },
				properties: sqlElement,
			},
			{ tipo: 'zzui25', parent: ALIASED_REAL, model: 'database', term: { 'lg-spa': 'zzui_db' } },
			{
				tipo: 'zzui26',
				parent: 'zzui25',
				model: 'table',
				term: { 'lg-spa': 'zzui_table_real' },
				relations: [{ tipo: ALIASED_SECTION }],
			},
			{
				tipo: PLAIN_ALIAS_ELEMENT,
				parent: 'zzui0',
				model: 'diffusion_element_alias',
				term: { 'lg-spa': 'zzui alias without tables' },
				relations: [{ tipo: ALIASED_REAL }],
			},
		],
	});
}

/** Hold a target fence's advisory lock from ANOTHER session (what a writing runner does). */
async function holdFence(key: string): Promise<{ release: () => Promise<void> }> {
	const connection = await sql.reserve();
	await connection.unsafe('SELECT pg_advisory_lock($1::int, hashtext($2))', [
		DIFFUSION_TARGET_LOCK_CLASS,
		key,
	]);
	return {
		release: async () => {
			try {
				await connection.unsafe('SELECT pg_advisory_unlock($1::int, hashtext($2))', [
					DIFFUSION_TARGET_LOCK_CLASS,
					key,
				]);
			} finally {
				connection.release();
			}
		},
	};
}

const scratchRecords: number[] = [];

/** A test3 record that exists (no publication flag). */
async function liveRecord(): Promise<number> {
	const id = await insertMatrixRecordWithCounter(TABLE, SQL_SECTION, {
		data: { label: 'zzui unpublish identity: live record' },
	});
	scratchRecords.push(id);
	return id;
}

/** A test3 id whose record was created and deleted (an absent address). */
async function absentRecord(): Promise<number> {
	const id = await liveRecord();
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		SQL_SECTION,
		id,
	]);
	return id;
}

async function ledgerMisc(rowId: number): Promise<Record<string, unknown>> {
	const rows = (await sql.unsafe(
		`SELECT misc FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758' AND section_id = $1`,
		[rowId],
	)) as { misc: Record<string, unknown> | string | null }[];
	const misc = rows[0]?.misc ?? null;
	return (typeof misc === 'string' ? JSON.parse(misc) : misc) ?? {};
}

/** A pending row for (section, id) addressed to `elementTipo`, as the settle reads it. */
async function pendingRow(
	sectionTipo: string,
	sectionId: number,
	elementTipo: string,
	extra: { decidedBy?: typeof DECIDED_BY_RUNNER; epoch?: number } = {},
) {
	const rowId = await logDiffusionActivity({
		sectionTipo,
		sectionId,
		elementTipo,
		action: DIFFUSION_ACTION.unpublishPending,
		...extra,
	});
	return {
		section_id: rowId,
		target_section: sectionTipo,
		target_id: String(sectionId),
		element_section: elementTipo.replace(/[0-9]+$/, '0'),
		element_id: elementTipo.match(/[0-9]+$/)?.[0] as string,
		...(extra.decidedBy === undefined ? {} : { decided_by: extra.decidedBy }),
		...(extra.epoch === undefined ? {} : { epoch: String(extra.epoch) }),
	};
}

/** Every sql delete the settle sends, answered `confirm`. */
function recordingExecutor(): unknown[] {
	const calls: unknown[] = [];
	registerNativeDiffusionSqlDelete(async (targets) => {
		calls.push(targets);
		return {
			deleted: targets.map((target) => `${target.database_name}|${target.table_name}`),
			errors: [],
		};
	});
	return calls;
}

const verdictsAre =
	(verdict: MatrixVerdict): SettleProbes['verdicts'] =>
	async (_sectionTipo, ids) =>
		new Map(ids.map((id) => [id, verdict]));

function xmlField(columnName: string): FieldPlan {
	return {
		id: `zzui_${columnName}`,
		columnName,
		sourceChain: [],
		transform: [],
		column: { fieldModel: 'field_text' },
		policy: {},
		excludeColumn: false,
	};
}

/** Land two records + the consolidated set through the REAL xml writer's fenced close. */
async function publishXml(serviceName: string, ids: readonly number[]): Promise<string> {
	const section: SectionPlan = {
		sectionTipo: FILE_SECTION,
		tableName: 'objects',
		tableTipo: 'zzui3',
		fields: [xmlField('title')],
	};
	const plan: PublicationPlan = {
		planId: 'zzui_identity_xml',
		elementTipo: ALIAS_XML,
		format: 'xml',
		serviceName,
		target: { kind: 'files', serviceName },
		sections: [section],
		recursion: { maxLevels: 2 },
		langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' },
		warnings: [],
	};
	const session = await xmlWriter.open(plan);
	await session.ensureSchema();
	await session.writeRows(
		section,
		ids.map((sectionId) => ({
			sectionId,
			lang: 'lg-eng',
			columns: { title: `zzui ${sectionId}` },
		})),
	);
	const summary = await session.close({
		...localCloseContext(session.takeArtifacts?.() ?? []),
		fenced: true,
	});
	expect(summary.errors).toEqual([]);
	return `${ROOT}/xml/${serviceName}`;
}

describe.if(DB_READY)('unpublish identity — one identity, one gate (C6 ledger cluster)', () => {
	let quiet: ReturnType<typeof spyOn>[] = [];

	beforeAll(async () => {
		await ensureDiffusionScratchTables();
		await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`);
		const s = buildSituation();
		await dropSituation(s);
		expect(await residueOf(s)).toBe(0);
		await ensureSituation(s);
		process.env.DEDALO_DIFFUSION_FILES_ROOT = ROOT;
		markMediaRoot(ROOT);
	}, 120_000);

	afterEach(() => {
		resetNativeDiffusionSqlDeleteForTests();
		for (const spy of quiet.splice(0)) spy.mockRestore();
	});

	afterAll(async () => {
		resetNativeDiffusionSqlDeleteForTests();
		await sql.unsafe(`DROP TABLE IF EXISTS "${SCRATCH_ACTIVITY_TABLE}"`);
		for (const id of scratchRecords.splice(0)) {
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SQL_SECTION,
				id,
			]);
		}
		const s = buildSituation();
		await dropSituation(s);
		expect(await residueOf(s)).toBe(0);
		rmSync(ROOT, { recursive: true, force: true });
		if (PRELOAD_FILES_ROOT === undefined) delete process.env.DEDALO_DIFFUSION_FILES_ROOT;
		else process.env.DEDALO_DIFFUSION_FILES_ROOT = PRELOAD_FILES_ROOT;
		if (PRELOAD_ACTIVITY_TABLE === undefined) delete process.env.DIFFUSION_ACTIVITY_TABLE;
		else process.env.DIFFUSION_ACTIVITY_TABLE = PRELOAD_ACTIVITY_TABLE;
	}, 120_000);

	function silence(): void {
		quiet = [
			spyOn(console, 'error').mockImplementation(() => {}),
			spyOn(console, 'warn').mockImplementation(() => {}),
		];
	}

	test('RCY-089: the target map names the PUBLISHING element (the alias), the real node rides along', async () => {
		const targets = await getSectionDiffusionTargets(FILE_SECTION);
		const alias = targets.filter((target) => target.element_tipo === ALIAS_XML);
		expect(alias).toHaveLength(1);
		expect(alias[0]?.element_real_tipo).toBe(REAL_XML);
	});

	test('RCY-089: an alias-keyed pending row SETTLES (its target is found) — never terminal', async () => {
		const row = await pendingRow(FILE_SECTION, 901, ALIAS_XML);
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictsAre('absent'),
			targets: getSectionDiffusionTargets,
		});
		expect(settled).toBe(true);
		const misc = await ledgerMisc(row.section_id);
		expect((misc[RETRY_STAMP_KEY] as { terminal?: unknown } | undefined)?.terminal).toBeUndefined();
	});

	test("RCY-095: the delete door resolves the ALIAS's own service directory", async () => {
		expect(await resolvePublishedFilePath(ALIAS_XML, 'xml', FILE_SECTION, 7, ROOT)).toBe(
			`${ROOT}/xml/${ALIAS_SERVICE}/${FILE_SECTION}_7.xml`,
		);
		expect(await resolvePublishedFilePath(REAL_XML, 'xml', FILE_SECTION, 7, ROOT)).toBe(
			`${ROOT}/xml/${REAL_SERVICE}/${FILE_SECTION}_7.xml`,
		);
	});

	test('RCY-090: the delete door withdraws the merged document + zip with the record file', async () => {
		const dir = await publishXml(ALIAS_SERVICE, [11, 12]);
		for (const name of XML_CONSOLIDATED) expect(existsSync(`${dir}/${name}`)).toBe(true);
		expect(await unlinkPublishedFiles(ALIAS_XML, 'xml', FILE_SECTION, 11, ROOT)).toEqual({
			kind: 'unpublished',
		});
		expect(existsSync(`${dir}/${FILE_SECTION}_11.xml`)).toBe(false);
		for (const name of XML_CONSOLIDATED) {
			expect(existsSync(`${dir}/${name}`), `${name} still carries the unpublished record`).toBe(
				false,
			);
		}
		// The other record's own file is untouched; the next run re-renders the set.
		expect(existsSync(`${dir}/${FILE_SECTION}_12.xml`)).toBe(true);
		rmSync(dir, { recursive: true, force: true });
	});

	test('RCY-090: a never-published record withdraws nothing shared', async () => {
		const dir = await publishXml(ALIAS_SERVICE, [13]);
		expect(await unlinkPublishedFiles(ALIAS_XML, 'xml', FILE_SECTION, 14, ROOT)).toEqual({
			kind: 'unpublished',
		});
		for (const name of XML_CONSOLIDATED) expect(existsSync(`${dir}/${name}`)).toBe(true);
		rmSync(dir, { recursive: true, force: true });
	});

	test('RCY-092: a publish supersedes the runner debt of ANOTHER element writing the same table', async () => {
		const sectionId = await absentRecord();
		const row = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_A, {
			decidedBy: DECIDED_BY_RUNNER,
		});
		expect(await supersedeOwedUnpublishesOnPublish(SQL_SECTION, [sectionId], SQL_ELEMENT_B)).toBe(
			1,
		);
		const stamp = (await ledgerMisc(row.section_id))[RETRY_STAMP_KEY] as { superseded?: string };
		expect(typeof stamp?.superseded).toBe('string');
	});

	test('RCY-099: the intent row is stamped with the generation it was written for', async () => {
		const sectionId = await liveRecord();
		const intent = await ledgerUnpublishIntent(SQL_SECTION, sectionId, 77);
		expect(intent.rows.length).toBeGreaterThan(0);
		const epoch = await recordEpoch(SQL_SECTION, sectionId);
		expect(intent.epoch).toBe(epoch);
		for (const { rowId } of intent.rows) expect((await ledgerMisc(rowId))[EPOCH_KEY]).toBe(epoch);
	});

	test('RCY-099: a record RE-BORN at the address does not pay the dead generation’s debt — it executes', async () => {
		const sectionId = await liveRecord();
		const row = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B, { epoch: 3 });
		const calls = recordingExecutor();
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictsAre('publishable'),
			targets: getSectionDiffusionTargets,
			epoch: async () => 7,
		});
		expect(settled).toBe(true);
		expect(calls).toHaveLength(1);
		// Control: the SAME generation is the record the row was written for → superseded, nothing run.
		const same = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B, { epoch: 7 });
		const before = calls.length;
		await settlePendingRowForTests(same, {
			verdicts: verdictsAre('publishable'),
			targets: getSectionDiffusionTargets,
			epoch: async () => 7,
		});
		expect(calls).toHaveLength(before);
	});

	test('RCY-099 review: a publish of the REBORN record supersedes the dead generation’s door row — not the current one’s', async () => {
		const sectionId = await liveRecord();
		const dead = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B, { epoch: 3 });
		const current = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B, { epoch: 7 });
		const unstamped = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B);
		expect(
			await supersedeOwedUnpublishesOnPublish(
				SQL_SECTION,
				[sectionId],
				SQL_ELEMENT_B,
				async () => 7,
			),
		).toBe(1);
		const stampOf = async (rowId: number) =>
			((await ledgerMisc(rowId))[RETRY_STAMP_KEY] as { superseded?: string } | undefined)
				?.superseded;
		expect(typeof (await stampOf(dead.section_id))).toBe('string');
		// The door committing beside the unit carries the CURRENT epoch: still owed.
		expect(await stampOf(current.section_id)).toBeUndefined();
		// A row with no generation stamp is not provably dead: still owed.
		expect(await stampOf(unstamped.section_id)).toBeUndefined();
		// Control: an address never reborn (epoch 0) discharges no door row.
		const fresh = await liveRecord();
		const older = await pendingRow(SQL_SECTION, fresh, SQL_ELEMENT_B, { epoch: 0 });
		expect(
			await supersedeOwedUnpublishesOnPublish(SQL_SECTION, [fresh], SQL_ELEMENT_B, async () => 0),
		).toBe(0);
		expect(await stampOf(older.section_id)).toBeUndefined();
	});

	test('RCY-099 review: a REAL rebirth (delete + explicit-id re-create) — the default epoch source supersedes the dead row only', async () => {
		const sectionId = await liveRecord();
		try {
			// History at the address, then the record dies and is born again there.
			await recordTimeMachine(
				{
					sectionTipo: SQL_SECTION,
					sectionId,
					componentTipo: 'zzui_tm',
					lang: 'lg-nolan',
					userId: 1,
					data: { value: 'dead generation' },
				},
				'2026-12-11 10:00:00',
			);
			const deadEpoch = await recordEpoch(SQL_SECTION, sectionId);
			const dead = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B, { epoch: deadEpoch });
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SQL_SECTION,
				sectionId,
			]);
			await insertMatrixRecordWithExplicitId(TABLE, SQL_SECTION, sectionId, {
				data: { label: 'zzui unpublish identity: reborn record' },
			});
			// What create_record does for an explicit id (the import / restore rebirth door).
			await openEpochIfReborn(SQL_SECTION, sectionId);
			const bornEpoch = await recordEpoch(SQL_SECTION, sectionId);
			expect(bornEpoch).toBeGreaterThan(deadEpoch);
			const current = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B, {
				epoch: bornEpoch,
			});
			// No epochOf injected: the production generation read decides.
			expect(await supersedeOwedUnpublishesOnPublish(SQL_SECTION, [sectionId], SQL_ELEMENT_B)).toBe(
				1,
			);
			const stampOf = async (rowId: number) =>
				((await ledgerMisc(rowId))[RETRY_STAMP_KEY] as { superseded?: string } | undefined)
					?.superseded;
			expect(typeof (await stampOf(dead.section_id))).toBe('string');
			expect(await stampOf(current.section_id)).toBeUndefined();
		} finally {
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[SQL_SECTION, sectionId],
			);
			await sql.unsafe(
				'DELETE FROM dedalo_ts_record_generation WHERE section_tipo = $1 AND section_id = $2',
				[SQL_SECTION, sectionId],
			);
		}
	});

	test('RCY-056 review: a rolled-back delete WITHDRAWS its intent as rolled back; a stamped row keeps its stamp', async () => {
		const sectionId = await liveRecord();
		const owed = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_A);
		const stamped = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_B);
		expect(await supersedeOwedUnpublishesOnPublish(SQL_SECTION, [sectionId], SQL_ELEMENT_B)).toBe(
			0,
		); // control: a door row of a never-reborn record is not the publish's to settle
		await sql.unsafe(
			`UPDATE "${SCRATCH_ACTIVITY_TABLE}" SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), '{${RETRY_STAMP_KEY}}', '{"superseded":"drained first"}'::jsonb) WHERE section_id = $1`,
			[stamped.section_id],
		);
		const withdrawn = await withdrawUnpublishIntent({
			sectionTipo: SQL_SECTION,
			sectionId,
			epoch: 0,
			rows: [
				{ rowId: owed.section_id, elementTipo: SQL_ELEMENT_A },
				{ rowId: stamped.section_id, elementTipo: SQL_ELEMENT_B },
			],
		});
		expect(withdrawn).toBe(1);
		const stampOf = async (rowId: number) =>
			((await ledgerMisc(rowId))[RETRY_STAMP_KEY] as { superseded?: string } | undefined)
				?.superseded;
		expect(await stampOf(owed.section_id)).toBe(ROLLED_BACK_REASON);
		expect(await stampOf(stamped.section_id)).toBe('drained first');
	});

	test("RCY-093: the compiled table override (is_publishable: true) keeps a flagless record's copy — nothing removed", async () => {
		expect(await sectionPublishableOverride(SQL_ELEMENT_A, SQL_SECTION)).toBe(true);
		const sectionId = await liveRecord();
		// The per-record flag alone says unpublishable (no component_publication value).
		expect((await recordPublicationVerdicts(SQL_SECTION, [sectionId])).get(sectionId)).not.toBe(
			'publishable',
		);
		expect((await recordPublicationVerdicts(SQL_SECTION, [sectionId], true)).get(sectionId)).toBe(
			'publishable',
		);
		const row = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_A);
		const calls = recordingExecutor();
		await settlePendingRowForTests(row, {
			verdicts: recordPublicationVerdicts,
			targets: getSectionDiffusionTargets,
			override: sectionPublishableOverride,
			epoch: recordEpoch,
		});
		expect(calls).toEqual([]);
		const stamp = (await ledgerMisc(row.section_id))[RETRY_STAMP_KEY] as { superseded?: string };
		expect(typeof stamp?.superseded).toBe('string');
	});

	test('RCY-093/095: the reconcile SCAN judges a marker under the table override and a file under the alias’s own service', async () => {
		const live = await liveRecord();
		const markerBase = `${ROOT}/markers_scan`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		writeFileSync(`${markerDir}/${SQL_SECTION}_${live}`, '');
		// Positive control in the SAME directory: an absent id IS a marker ghost.
		const gone = await absentRecord();
		writeFileSync(`${markerDir}/${SQL_SECTION}_${gone}`, '');
		const aliasDir = `${ROOT}/xml/${ALIAS_SERVICE}`;
		mkdirSync(aliasDir, { recursive: true });
		// zzui1 holds no records: 424242 is absent → a ghost, found only in the ALIAS's directory.
		writeFileSync(`${aliasDir}/${FILE_SECTION}_424242.xml`, '<x/>');
		overrideMediaIndexBaseForTests(markerBase);
		try {
			// The sql tier is not what this leg judges (markers + files are), and zzui_db
			// is no suite MariaDB target: a recording fake pool answers "nothing published"
			// so the scan never contacts a server (mariadb_tier's unarmed-contact law).
			const asked: string[] = [];
			const poolOf = ((database: string) => {
				asked.push(database);
				return { unsafe: async () => [] };
			}) as unknown as TargetPoolOf;
			const scan = await scanPublicTier([SQL_SECTION, FILE_SECTION], { poolOf });
			expect(asked).toContain('zzui_db');
			// The marker store was read (floor), and the planted absent id was judged a ghost …
			expect(scan.examined.markers).toBeGreaterThanOrEqual(2);
			expect(
				scan.ghosts.filter((ghost) => ghost.store === 'marker' && ghost.section_id === gone),
			).toHaveLength(1);
			// … so RCY-093: the flagless record is kept public by zzui7's is_publishable — no marker ghost.
			expect(
				scan.ghosts.filter((ghost) => ghost.store === 'marker' && ghost.section_id === live),
			).toEqual([]);
			// RCY-095: the alias's file is judged where the alias publishes.
			expect(
				scan.ghosts
					.filter((ghost) => ghost.store === 'file' && ghost.section_tipo === FILE_SECTION)
					.map((ghost) => [ghost.target, ghost.section_id, ghost.path]),
			).toEqual([[`xml:${ALIAS_SERVICE}`, 424242, `${aliasDir}/${FILE_SECTION}_424242.xml`]]);
		} finally {
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
			rmSync(aliasDir, { recursive: true, force: true });
		}
	}, 120_000);

	test('an unmounted media volume: its stores are listed unreachable and the MariaDB ghosts are still reported', async () => {
		const gone = await absentRecord();
		const poolOf = (() => ({
			unsafe: async () => [{ section_id: gone }],
		})) as unknown as TargetPoolOf;
		silence();
		const volume = spyOn(mountedTree, 'assertMediaMounted').mockImplementation(() => {
			throw new DedaloError('media.not_configured');
		});
		let scan: Awaited<ReturnType<typeof scanPublicTier>>;
		try {
			scan = await scanPublicTier([SQL_SECTION], { poolOf });
		} finally {
			volume.mockRestore();
		}
		expect(scan.unreachable).toEqual(['media marker store', 'published files']);
		expect(scan.examined.mariadb_rows).toBeGreaterThan(0);
		expect(
			scan.ghosts.filter((ghost) => ghost.store === 'mariadb' && ghost.section_id === gone).length,
		).toBeGreaterThan(0);
	}, 120_000);

	test('RCY-093: the reconcile combines the overrides of every element writing a store target', () => {
		expect(combineOverrides([undefined, true, false])).toBe(true);
		expect(combineOverrides([false, false])).toBe(false);
		expect(combineOverrides([false, undefined])).toBeUndefined();
		expect(combineOverrides([])).toBeUndefined();
	});

	test('RCY-093: the reconcile reads the REAL compiled plans of the elements writing a table', async () => {
		const targets = await getSectionDiffusionTargets(SQL_SECTION);
		const lookup = overrideLookup(new Map([[SQL_SECTION, targets]]), async (elementTipo) =>
			getCompiledPlan(elementTipo),
		);
		const writes = (element: string) => (target: DiffusionSqlTarget) =>
			target.element_tipo === element && target.table_name === 'zzui_shared';
		// A declares is_publishable: true; B declares nothing; together A wins.
		expect(await lookup(SQL_SECTION, writes(SQL_ELEMENT_A))).toBe(true);
		expect(await lookup(SQL_SECTION, writes(SQL_ELEMENT_B))).toBeUndefined();
		expect(await lookup(SQL_SECTION, (target) => target.table_name === 'zzui_shared')).toBe(true);
	});

	test('RCZ-178: an element whose plan does not compile makes its targets UNJUDGEABLE — another element’s compiled true still wins', async () => {
		const targets = await getSectionDiffusionTargets(SQL_SECTION);
		const brokenA = async (elementTipo: string) =>
			elementTipo === SQL_ELEMENT_A ? null : getCompiledPlan(elementTipo);
		const lookup = overrideLookup(new Map([[SQL_SECTION, targets]]), brokenA);
		const writes = (element: string) => (target: DiffusionSqlTarget) =>
			target.element_tipo === element && target.table_name === 'zzui_shared';
		const verdict = await lookup(SQL_SECTION, writes(SQL_ELEMENT_A));
		expect(isUnjudgeable(verdict) ? verdict.unjudgeable : verdict).toBe(SQL_ELEMENT_A);
		// B (compiles, declares nothing) + A (broken): the flag must not decide alone
		expect(isUnjudgeable(await lookup(SQL_SECTION, (t) => t.table_name === 'zzui_shared'))).toBe(
			true,
		);
		// B broken, A compiles with is_publishable true: A's true publishes the record there
		const brokenB = overrideLookup(new Map([[SQL_SECTION, targets]]), async (elementTipo) =>
			elementTipo === SQL_ELEMENT_B ? null : getCompiledPlan(elementTipo),
		);
		expect(await brokenB(SQL_SECTION, (t) => t.table_name === 'zzui_shared')).toBe(true);
	});

	test('RCZ-178: the settle leaves the row pending when the plan cannot be read — never an unpublish by the flag alone', async () => {
		silence();
		const sectionId = await liveRecord(); // flagless: the flag alone says unpublishable
		const row = await pendingRow(SQL_SECTION, sectionId, SQL_ELEMENT_A);
		const calls = recordingExecutor();
		await settlePendingRowForTests(row, {
			verdicts: recordPublicationVerdicts,
			targets: getSectionDiffusionTargets,
			override: async () => {
				throw new Error('injected: PlanCompileError for the whole element');
			},
			epoch: recordEpoch,
		});
		expect(calls).toEqual([]); // nothing removed
		// still owed: an ATTEMPT is counted (retried later), never settled as superseded
		const stamp = (await ledgerMisc(row.section_id))[RETRY_STAMP_KEY] as {
			attempts?: number;
			superseded?: string;
		};
		expect(stamp?.attempts).toBe(1);
		expect(stamp?.superseded).toBeUndefined();
	});

	test('RCZ-178: the SCAN lists the target unjudgeable (no ghost), the apply re-check removes nothing', async () => {
		silence();
		const live = await liveRecord();
		const markerBase = `${ROOT}/markers_rcz178`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		writeFileSync(`${markerDir}/${SQL_SECTION}_${live}`, '');
		overrideMediaIndexBaseForTests(markerBase);
		const brokenA = async (elementTipo: string) =>
			elementTipo === SQL_ELEMENT_A ? null : getCompiledPlan(elementTipo);
		try {
			const poolOf = (() => ({ unsafe: async () => [] })) as unknown as TargetPoolOf;
			const scan = await scanPublicTier([SQL_SECTION], { poolOf, planOf: brokenA });
			expect(scan.examined.markers).toBeGreaterThanOrEqual(1); // floor: the marker was read
			expect(
				scan.ghosts.filter((ghost) => ghost.section_tipo === SQL_SECTION),
				'a record the plan publishes, judged by the flag alone',
			).toEqual([]);
			expect(scan.unjudgeable).toContain(
				`marker zzui_db|zzui_shared ${SQL_SECTION}: element ${SQL_ELEMENT_A} does not compile`,
			);
			// the apply's re-check under the fence: same rule, fail closed, reported
			const ghost: PublicTierGhost = {
				store: 'marker',
				target: 'zzui_db|zzui_shared',
				section_tipo: SQL_SECTION,
				section_id: live,
				reason: 'unpublishable',
				path: `${markerDir}/${SQL_SECTION}_${live}`,
			};
			const outcome = await unpublishGhosts([ghost], {
				recheck: ghostRecheck(await getAllSectionDiffusionTargets(), brokenA),
			});
			expect(outcome.removed).toBe(0);
			expect(outcome.failed.join(' ')).toContain(`element ${SQL_ELEMENT_A} does not compile`);
			expect(existsSync(ghost.path as string)).toBe(true);
		} finally {
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
		}
	}, 120_000);

	test('RCY-251 + RCY-090: the reconcile apply re-asks under the fence; a still-ghost file takes the consolidated set with it', async () => {
		silence();
		const dir = `${ROOT}/xml/${ALIAS_SERVICE}`;
		mkdirSync(dir, { recursive: true });
		const plant = (id: number): PublicTierGhost => {
			const path = `${dir}/${FILE_SECTION}_${id}.xml`;
			writeFileSync(path, '<r/>');
			return {
				store: 'file',
				target: `xml:${ALIAS_SERVICE}`,
				section_tipo: FILE_SECTION,
				section_id: id,
				reason: 'record_absent',
				path,
			};
		};
		for (const name of XML_CONSOLIDATED) writeFileSync(`${dir}/${name}`, 'merged');

		// Republished between the scan and the apply: nothing removed.
		const republished = plant(21);
		const kept = await unpublishGhosts([republished], {
			recheck: async (_s, ids) => new Map(ids.map((id) => [id, 'publishable' as MatrixVerdict])),
		});
		expect(kept).toEqual({ removed: 0, failed: [] });
		expect(existsSync(republished.path as string)).toBe(true);

		// A re-check that cannot be read removes nothing (fail closed, reported).
		const unreadable = await unpublishGhosts([republished], {
			recheck: async () => {
				throw new Error('injected: verdict read failed');
			},
		});
		expect(unreadable.removed).toBe(0);
		expect(unreadable.failed).toHaveLength(1);
		expect(existsSync(republished.path as string)).toBe(true);
		for (const name of XML_CONSOLIDATED) expect(existsSync(`${dir}/${name}`)).toBe(true);

		// Still a ghost: the file AND the merged document + zip go.
		const gone = await unpublishGhosts([republished], {
			recheck: async (_s, ids) => new Map(ids.map((id) => [id, 'absent' as MatrixVerdict])),
		});
		expect(gone).toEqual({ removed: 1, failed: [] });
		expect(existsSync(republished.path as string)).toBe(false);
		for (const name of XML_CONSOLIDATED) expect(existsSync(`${dir}/${name}`)).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	test('review of RCZ-046: many file ghosts of one directory cost ONE directory fsync, after the loop', async () => {
		silence();
		const dir = `${ROOT}/xml/${ALIAS_SERVICE}`;
		mkdirSync(dir, { recursive: true });
		const ghosts: PublicTierGhost[] = [31, 32, 33, 34, 35].map((id) => {
			const path = `${dir}/${FILE_SECTION}_${id}.xml`;
			writeFileSync(path, '<r/>');
			return {
				store: 'file',
				target: `xml:${ALIAS_SERVICE}`,
				section_tipo: FILE_SECTION,
				section_id: id,
				reason: 'record_absent',
				path,
			};
		});
		// each fsync records WHICH directory it flushed (the ghosts' own: same inode) and whether
		// EVERY ghost was already unlinked when it ran (after the loop)
		const ghostDirIno = statSync(dir).ino;
		const calls: { ghostDir: boolean; allGone: boolean }[] = [];
		const fsyncs = await spyFileHandleSync((fd) => {
			const stat = fstatSync(fd);
			calls.push({
				ghostDir: stat.isDirectory() && stat.ino === ghostDirIno,
				allGone: ghosts.every((ghost) => !existsSync(ghost.path as string)),
			});
		});
		try {
			const outcome = await unpublishGhosts(ghosts, {
				recheck: async (_s, ids) => new Map(ids.map((id) => [id, 'absent' as MatrixVerdict])),
			});
			expect(outcome).toEqual({ removed: 5, failed: [] });
			for (const ghost of ghosts) expect(existsSync(ghost.path as string)).toBe(false);
			// durable (floor: the directory WAS fsynced) — once, not once per ghost, AFTER every unlink
			expect(calls).toEqual([{ ghostDir: true, allGone: true }]);
		} finally {
			fsyncs.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('RDA-615: the apply lists a target directory once for all its ghosts, and serves the event loop between them', async () => {
		silence();
		const flat = `${ROOT}/xml`;
		const dir = `${flat}/${ALIAS_SERVICE}`;
		mkdirSync(dir, { recursive: true });
		const listed: string[] = [];
		const spies = spyOnListings((path) => listed.push(path));
		/** How many listings `count` ghosts cost, and whether anything else ran while they went. */
		const apply = async (firstId: number, count: number) => {
			const files = Array.from(
				{ length: count },
				(_, i) => `${dir}/${FILE_SECTION}_${firstId + i}.xml`,
			);
			// v6's own name for the first record, in the directory above
			const earlier = `${flat}/${FILE_SECTION}_${firstId}_1_2024-03-01.xml`;
			for (const path of [...files, earlier]) writeFileSync(path, '<r/>');
			const ghosts = files.map(
				(path, i): PublicTierGhost => ({
					store: 'file',
					target: `xml:${ALIAS_SERVICE}`,
					section_tipo: FILE_SECTION,
					section_id: firstId + i,
					reason: 'record_absent',
					path,
				}),
			);
			let servedMidway = false;
			const other = setInterval(() => {
				servedMidway ||= !existsSync(files[0] as string) && existsSync(files.at(-1) as string);
			}, 0);
			listed.length = 0;
			try {
				expect(await unpublishGhosts(ghosts, absentRecheck)).toEqual({
					removed: count,
					failed: [],
				});
			} finally {
				clearInterval(other);
			}
			for (const path of [...files, earlier]) expect(existsSync(path)).toBe(false);
			return { listings: listed.length, servedMidway };
		};
		try {
			const few = await apply(500_000, 2);
			const many = await apply(510_000, 400);
			expect(few.listings).toBeGreaterThan(0);
			expect(many).toEqual({ listings: few.listings, servedMidway: true });
		} finally {
			spies.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('review 2 of RCZ-046: a directory whose fsync fails is its own failure line; every other directory is still attempted', async () => {
		silence();
		const dirs = [`${ROOT}/xml/${ALIAS_SERVICE}`, `${ROOT}/xml/${ALIAS_SERVICE}_b`];
		const ghosts: PublicTierGhost[] = dirs.map((dir, index) => {
			mkdirSync(dir, { recursive: true });
			const path = `${dir}/${FILE_SECTION}_${41 + index}.xml`;
			writeFileSync(path, '<r/>');
			return {
				store: 'file',
				target: `xml:${ALIAS_SERVICE}`,
				section_tipo: FILE_SECTION,
				section_id: 41 + index,
				reason: 'record_absent',
				path,
			};
		});
		const fsyncs = await spyFileHandleSync(() => {}, { fail: true });
		try {
			const outcome = await unpublishGhosts(ghosts, {
				recheck: async (_s, ids) => new Map(ids.map((id) => [id, 'absent' as MatrixVerdict])),
			});
			expect(outcome.removed).toBe(2); // the unlinks happened
			expect(outcome.failed).toHaveLength(2); // one line per directory, both attempted
			for (const dir of dirs) {
				expect(outcome.failed.some((line) => line.includes(`directory fsync ${dir}:`))).toBe(true);
			}
		} finally {
			fsyncs.mockRestore();
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		}
	});

	test('RCZ-289 (RCY-251 gate): the DEFAULT recheck re-reads under the fence — a record republished while the apply waits is kept; still absent → removed', async () => {
		silence();
		const table = (await getMatrixTableFromTipo(FILE_SECTION)) as string;
		expect(table).toBeTruthy();
		const dir = `${ROOT}/xml/${ALIAS_SERVICE}`;
		mkdirSync(dir, { recursive: true });
		const id = await insertMatrixRecordWithCounter(table, FILE_SECTION, {
			data: { label: 'zzui RCZ-289: republished while the apply waits' },
		});
		const PARKED = 'zzui_parked';
		// absent / present again: the row moved out of the section and back (no flag on zzui1:
		// an existing record is publishable, an absent one is a ghost)
		const move = (from: string, to: string) =>
			sql.unsafe(
				`UPDATE "${table}" SET section_tipo = $1 WHERE section_tipo = $2 AND section_id = $3`,
				[to, from, id],
			);
		const path = `${dir}/${FILE_SECTION}_${id}.xml`;
		const ghost: PublicTierGhost = {
			store: 'file',
			target: `xml:${ALIAS_SERVICE}`,
			section_tipo: FILE_SECTION,
			section_id: id,
			reason: 'record_absent',
			path,
		};
		/** The apply, started while ANOTHER session holds the target fence; `meanwhile` runs while it waits. */
		const applyBehindFence = async (meanwhile: () => Promise<unknown>) => {
			const hold = await holdFence(fileTargetLockKey('xml', ALIAS_SERVICE));
			let pending: ReturnType<typeof unpublishGhosts> | null = null;
			try {
				pending = unpublishGhosts([ghost]); // the PRODUCTION recheck (no injection)
				await Bun.sleep(400);
				expect(existsSync(path)).toBe(true); // floor: it is waiting at the fence
				await meanwhile();
			} finally {
				await hold.release();
			}
			return pending;
		};
		try {
			writeFileSync(path, '<r/>');
			await move(FILE_SECTION, PARKED); // the scan saw it absent
			const republished = await applyBehindFence(() => move(PARKED, FILE_SECTION));
			expect(republished).toEqual({ removed: 0, failed: [] });
			expect(existsSync(path)).toBe(true);

			// control: still absent when the fence is granted → the ghost goes
			await move(FILE_SECTION, PARKED);
			const gone = await applyBehindFence(async () => {});
			expect(gone).toEqual({ removed: 1, failed: [] });
			expect(existsSync(path)).toBe(false);
		} finally {
			await sql.unsafe(
				`DELETE FROM "${table}" WHERE section_tipo IN ($1, $2) AND section_id = $3`,
				[FILE_SECTION, PARKED, id],
			);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test('RCZ-289: the DEFAULT recheck asks the compiled table override first (RCY-093) — a flagless record under is_publishable is kept', async () => {
		silence();
		const live = await liveRecord();
		// floor: the flag alone calls it unpublishable — only the override keeps it
		expect((await recordPublicationVerdicts(SQL_SECTION, [live])).get(live)).toBe('unpublishable');
		const markerBase = `${ROOT}/markers_rcz289`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		const marker = `${markerDir}/${SQL_SECTION}_${live}`;
		writeFileSync(marker, '');
		overrideMediaIndexBaseForTests(markerBase);
		try {
			const outcome = await unpublishGhosts([
				{
					store: 'marker',
					target: 'zzui_db|zzui_shared',
					section_tipo: SQL_SECTION,
					section_id: live,
					reason: 'unpublishable',
					path: marker,
				},
			]); // the PRODUCTION recheck
			expect(outcome).toEqual({ removed: 0, failed: [] });
			expect(existsSync(marker)).toBe(true);
		} finally {
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
		}
	}, 60_000);

	test("RCY-246: a confirmed runner withdrawal is ledgered — the record's history says 'unpublished'", async () => {
		const published = await absentRecord();
		const neverPublished = await absentRecord();
		const unconfirmed = await absentRecord();
		for (const sectionId of [published, unconfirmed]) {
			await logDiffusionActivity({
				sectionTipo: SQL_SECTION,
				sectionId,
				elementTipo: SQL_ELEMENT_A,
				action: DIFFUSION_ACTION.published,
			});
		}
		await removeOrLedgerDebt(
			{
				removeRecords: async () => ({
					written: 0,
					deleted: 2,
					unconfirmed: { sectionIds: [unconfirmed], reason: 'planted' },
				}),
			},
			{ sectionTipo: SQL_SECTION } as Parameters<typeof removeOrLedgerDebt>[1],
			[published, neverPublished, unconfirmed],
			{ elementTipo: SQL_ELEMENT_A, userId: 77, errorLines: [] },
		);
		expect((await readPublicationHistory(SQL_SECTION, published)).state).toBe('unpublished');
		expect((await readPublicationHistory(SQL_SECTION, unconfirmed)).state).toBe('pending');
		const never = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_id' = $1`,
			[String(neverPublished)],
		)) as { n: number }[];
		expect(never[0]?.n).toBe(0);
	});

	// ------------------------------------------------ RC deep audit C2 (RDA-)

	const brokenPlan = async (): Promise<never> => {
		throw new Error('injected: PlanCompileError for the whole element');
	};
	const absentRecheck = {
		recheck: async (_s: string, ids: readonly number[]) =>
			new Map(ids.map((id) => [id, 'absent' as MatrixVerdict])),
	};

	test('RDA-402: a DELETED record is withdrawn although its element does not compile', async () => {
		silence();
		const row = await pendingRow(SQL_SECTION, await absentRecord(), SQL_ELEMENT_A);
		const calls = recordingExecutor();
		await settlePendingRowForTests(row, {
			verdicts: recordPublicationVerdicts,
			targets: getSectionDiffusionTargets,
			override: brokenPlan,
			epoch: recordEpoch,
		});
		expect(calls).toHaveLength(1);
	});

	test('RDA-402: the reconcile reports and removes the absent record of an unjudgeable target, and only it', async () => {
		silence();
		const live = await liveRecord();
		const gone = await absentRecord();
		const markerBase = `${ROOT}/markers_rda402`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		for (const id of [live, gone]) writeFileSync(`${markerDir}/${SQL_SECTION}_${id}`, '');
		overrideMediaIndexBaseForTests(markerBase);
		const brokenA = async (elementTipo: string) =>
			elementTipo === SQL_ELEMENT_A ? null : getCompiledPlan(elementTipo);
		try {
			const poolOf = (() => ({ unsafe: async () => [] })) as unknown as TargetPoolOf;
			const scan = await scanPublicTier([SQL_SECTION], { poolOf, planOf: brokenA });
			const markers = scan.ghosts.filter((ghost) => ghost.store === 'marker');
			expect(markers.map((ghost) => [ghost.section_id, ghost.reason])).toEqual([
				[gone, 'record_absent'],
			]);
			expect(scan.unjudgeable.join(' ')).toContain('does not compile'); // the live one: said, not judged
			const outcome = await unpublishGhosts(markers, {
				recheck: ghostRecheck(await getAllSectionDiffusionTargets(), brokenA),
			});
			expect(outcome).toEqual({ removed: 1, failed: [] });
			expect(existsSync(`${markerDir}/${SQL_SECTION}_${gone}`)).toBe(false);
			expect(existsSync(`${markerDir}/${SQL_SECTION}_${live}`)).toBe(true);
		} finally {
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
		}
	}, 120_000);

	test('RDA-533: a debt of an element that left the domain and no longer compiles is TERMINAL, never retried for ever', async () => {
		silence();
		const row = await pendingRow(SQL_SECTION, await liveRecord(), 'zzui99');
		const calls = recordingExecutor();
		await settlePendingRowForTests(row, {
			verdicts: recordPublicationVerdicts,
			targets: getSectionDiffusionTargets,
			override: brokenPlan,
			epoch: recordEpoch,
		});
		expect(calls).toEqual([]);
		const stamp = (await ledgerMisc(row.section_id))[RETRY_STAMP_KEY] as { terminal?: string };
		expect(String(stamp?.terminal)).toContain('no longer publishes section');
	});

	test('RDA-407: withdrawing many markers costs the flushes of withdrawing few', async () => {
		silence();
		const markerBase = `${ROOT}/markers_rda407`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		overrideMediaIndexBaseForTests(markerBase);
		const flushesFor = async (firstId: number, count: number): Promise<number> => {
			const ghosts = Array.from({ length: count }, (_, index): PublicTierGhost => {
				const markerPath = `${markerDir}/${SQL_SECTION}_${firstId + index}`;
				writeFileSync(markerPath, '');
				return {
					store: 'marker',
					target: 'zzui_db|zzui_shared',
					section_tipo: SQL_SECTION,
					section_id: firstId + index,
					reason: 'record_absent',
					path: markerPath,
				};
			});
			let flushes = 0;
			const realSync = nodeFs.fsyncSync;
			const spy = spyOn(nodeFs, 'fsyncSync').mockImplementation(((fd: number) => {
				flushes++;
				realSync(fd);
			}) as typeof nodeFs.fsyncSync);
			try {
				expect(await unpublishGhosts(ghosts, absentRecheck)).toEqual({
					removed: count,
					failed: [],
				});
			} finally {
				spy.mockRestore();
			}
			for (const ghost of ghosts) expect(existsSync(ghost.path as string)).toBe(false);
			return flushes;
		};
		try {
			await flushesFor(690_000, 1); // the store's own directories are made here
			const few = await flushesFor(700_000, 2);
			expect(few).toBeGreaterThan(0);
			expect(await flushesFor(710_000, 40)).toBe(few);
		} finally {
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
		}
	});

	test('RDA-488: the files v6 published under its own names are found by the scan and leave with the record', async () => {
		silence();
		const xmlRoot = `${ROOT}/xml`;
		mkdirSync(`${xmlRoot}/${ALIAS_SERVICE}`, { recursive: true });
		const v6 = `${xmlRoot}/${FILE_SECTION}_515151_5_2024-03-01.xml`;
		const another = `${xmlRoot}/${FILE_SECTION}_5151519_5_2024-03-01.xml`;
		const rdfDir = `${ROOT}/rdf/uisvc_rdf`;
		mkdirSync(rdfDir, { recursive: true });
		const v6Rdf = `${rdfDir}/nmo:TypeSeriesItem_${RDF_FIRST}_7_-1_2024-03-01 12_30_00.rdf`;
		for (const file of [v6, another, v6Rdf]) writeFileSync(file, '<r/>');
		try {
			const poolOf = (() => ({ unsafe: async () => [] })) as unknown as TargetPoolOf;
			const scan = await scanPublicTier([FILE_SECTION, RDF_FIRST], { poolOf });
			expect([...new Set(scan.ghosts.map((ghost) => ghost.path as string))].sort()).toEqual(
				[v6, another, v6Rdf].sort(),
			);
			// the delete door
			expect(await unlinkPublishedFiles(RDF_ELEMENT, 'rdf', RDF_FIRST, 7, ROOT)).toEqual({
				kind: 'unpublished',
			});
			expect(existsSync(v6Rdf)).toBe(false);
			expect(await unlinkPublishedFiles(ALIAS_XML, 'xml', FILE_SECTION, 515_151, ROOT)).toEqual({
				kind: 'unpublished',
			});
			expect(existsSync(v6)).toBe(false);
			expect(existsSync(another)).toBe(true); // a longer id is another record
			// the reconcile's apply
			const ghosts = scan.ghosts.filter(
				(ghost) => ghost.path === another && ghost.target === `xml:${ALIAS_SERVICE}`,
			);
			expect(await unpublishGhosts(ghosts, absentRecheck)).toEqual({ removed: 1, failed: [] });
			expect(existsSync(another)).toBe(false);
		} finally {
			for (const file of [v6, another, v6Rdf]) rmSync(file, { force: true });
			rmSync(rdfDir, { recursive: true, force: true });
		}
	}, 120_000);

	test('RDA-792: an element of two sections, one scan — the v6 files of BOTH are found', async () => {
		silence();
		mkdirSync(`${ROOT}/xml`, { recursive: true });
		const files = [FILE_SECTION, FILE_SECTION_TWO].map(
			(tipo) => `${ROOT}/xml/${tipo}_525252_5_2024-03-01.xml`,
		);
		for (const file of files) writeFileSync(file, '<r/>');
		try {
			const scan = await scanPublicTier([FILE_SECTION, FILE_SECTION_TWO]);
			const found = scan.ghosts.filter((ghost) => ghost.target === `xml:${ALIAS_SERVICE}`);
			expect(found.map((ghost) => ghost.path as string).sort()).toEqual(files);
		} finally {
			for (const file of files) rmSync(file, { force: true });
		}
	}, 120_000);

	test('RDA-1237: v6 files of a section no element publishes any more are found, scoped or not', async () => {
		silence();
		mkdirSync(`${ROOT}/xml/${ALIAS_SERVICE}`, { recursive: true });
		// a real section with no xml target, and one the ontology does not know at all
		const files = ['test3_525253_5_2024-03-01', 'zzui999_7_5_2024-03-01'].map(
			(name) => `${ROOT}/xml/${name}.xml`,
		);
		const inService = `${ROOT}/xml/${ALIAS_SERVICE}/zzui999_8.xml`;
		for (const file of [...files, inService]) writeFileSync(file, '<r/>');
		const poolOf = (() => ({ unsafe: async () => [] })) as unknown as TargetPoolOf;
		try {
			for (const scope of [undefined, ['test3', 'zzui999']]) {
				const scan = await scanPublicTier(scope, { poolOf });
				const ghosts = scan.ghosts.filter(({ path }) => [...files, inService].includes(path ?? ''));
				// each once, whoever shares the directory
				expect(new Set(ghosts.map((ghost) => `${ghost.path} ${ghost.reason}`))).toEqual(
					new Set([
						`${files[0]} record_absent`,
						`${files[1]} unknown_section`,
						`${inService} unknown_section`,
					]),
				);
				expect(ghosts).toHaveLength(3);
				if (scope === undefined) continue;
				expect(await unpublishGhosts(ghosts, absentRecheck)).toEqual({ removed: 3, failed: [] });
				for (const file of [...files, inService]) expect(existsSync(file)).toBe(false);
			}
		} finally {
			for (const file of [...files, inService]) rmSync(file, { force: true });
		}
	}, 120_000);

	test('RDF-2: a section on a table this version does not hold is named unjudgeable; the scan still finds the rest', async () => {
		silence();
		await assertTestDatabase('diffusion_unpublish_identity_native RDF-2');
		mkdirSync(`${ROOT}/xml/${ALIAS_SERVICE}`, { recursive: true });
		const markerBase = `${ROOT}/markers_rdf2`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		const gone = await absentRecord();
		const misdeclared = [
			`${ROOT}/xml/${MISDECLARED_SECTION}_7_5_2024-03-01.xml`,
			`${ROOT}/xml/${ALIAS_SERVICE}/${MISDECLARED_SECTION}_8.xml`,
			`${markerDir}/${MISDECLARED_SECTION}_9`,
		];
		const ghostPaths = [
			`${ROOT}/xml/${SQL_SECTION}_${gone}_5_2024-03-01.xml`,
			`${markerDir}/${SQL_SECTION}_${gone}`,
		];
		for (const file of [...misdeclared, ...ghostPaths]) writeFileSync(file, '<r/>');
		overrideMediaIndexBaseForTests(markerBase);
		const poolOf = (() => ({
			unsafe: async (query: string) =>
				query.includes('zzui_misdeclared') ? [{ section_id: 10 }] : [],
		})) as unknown as TargetPoolOf;
		try {
			await upsertDdOntologyNode({
				tipo: MISDECLARED_SECTION,
				parent: 'test1',
				model: 'section',
				tld: 'zzui',
				term: { 'lg-spa': 'zzui misdeclared section' },
				relations: [{ tipo: FOREIGN_TABLE_NODE }],
			});
			await upsertDdOntologyNode({
				tipo: MISDECLARED_TABLE_NODE,
				parent: 'zzui9',
				model: 'table',
				tld: 'zzui',
				term: { 'lg-spa': 'zzui_misdeclared' },
				relations: [{ tipo: MISDECLARED_SECTION }],
			});
			expect(await getSectionTableVerdict(MISDECLARED_SECTION)).toEqual({
				kind: 'unrecognized',
				name: 'matrix_structurations',
			}); // non-vacuity
			for (const scope of [undefined, [MISDECLARED_SECTION, SQL_SECTION]]) {
				const scan = await scanPublicTier(scope, { poolOf });
				const paths = scan.ghosts.map((ghost) => ghost.path);
				expect(paths).toEqual(expect.arrayContaining(ghostPaths));
				expect(scan.ghosts.filter((one) => one.section_tipo === MISDECLARED_SECTION)).toEqual([]);
				const named = scan.unjudgeable.filter((line) => line.includes(MISDECLARED_SECTION));
				expect(named.some((line) => line.startsWith('marker zzui_db|zzui_shared '))).toBe(true);
				expect(named.some((line) => line.startsWith('file xml:'))).toBe(true);
				expect(named.some((line) => line.startsWith('mariadb zzui_db|zzui_misdeclared '))).toBe(
					true,
				);
				expect(scan.examined.mariadb_rows).toBe(1); // floor: its row was read
				expect(scan.missing.filter((one) => one.section_tipo === MISDECLARED_SECTION)).toEqual([]);
				for (const line of named) expect(line).toContain("'matrix_structurations'");
			}
			// the apply's re-check: such a ghost is reported, never removed
			const outcome = await unpublishGhosts([
				{
					store: 'file',
					target: `xml:${ALIAS_SERVICE}`,
					section_tipo: MISDECLARED_SECTION,
					section_id: 8,
					reason: 'record_absent',
					path: misdeclared[1] as string,
				},
			]);
			expect(outcome.removed).toBe(0);
			expect(outcome.failed).toHaveLength(1);
			expect(outcome.failed[0]).toContain("'matrix_structurations'"); // the line says what to repair
			for (const file of misdeclared) expect(existsSync(file)).toBe(true);
		} finally {
			await deleteDdOntologyNode(MISDECLARED_TABLE_NODE);
			await deleteDdOntologyNode(MISDECLARED_SECTION);
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
			for (const file of [...misdeclared, ...ghostPaths]) rmSync(file, { force: true });
		}
	}, 120_000);

	test("RDA-522: what the reconcile withdraws is written to the record's publication history", async () => {
		silence();
		const dir = `${ROOT}/xml/${ALIAS_SERVICE}`;
		mkdirSync(dir, { recursive: true });
		const ids = [616_161, 616_162];
		for (const sectionId of ids) {
			await logDiffusionActivity({
				sectionTipo: FILE_SECTION,
				sectionId,
				elementTipo: ALIAS_XML,
				action: DIFFUSION_ACTION.published,
			});
		}
		const [gone, kept] = ids as [number, number];
		const path = `${dir}/${FILE_SECTION}_${gone}.xml`;
		writeFileSync(path, '<r/>');
		const outcome = await unpublishGhosts(
			[
				{
					store: 'file',
					target: `xml:${ALIAS_SERVICE}`,
					section_tipo: FILE_SECTION,
					section_id: gone,
					reason: 'record_absent',
					path,
				},
			],
			absentRecheck,
		);
		expect(outcome).toEqual({ removed: 1, failed: [] });
		expect((await readPublicationHistory(FILE_SECTION, gone)).state).toBe('unpublished');
		expect((await readPublicationHistory(FILE_SECTION, kept)).state).toBe('published');
		const [row] = (await sql.unsafe(
			`SELECT section_id AS id FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_id' = $1 ORDER BY section_id DESC LIMIT 1`,
			[String(gone)],
		)) as { id: number }[];
		expect((await ledgerMisc(row?.id as number))[DECIDED_BY_KEY]).toBe(DECIDED_BY_RECONCILE);
		rmSync(dir, { recursive: true, force: true });
	});

	test('RDA-523/534: a domain that resolves to nothing is not "nothing is published"', async () => {
		silence();
		await logDiffusionActivity({
			sectionTipo: SQL_SECTION,
			sectionId: await absentRecord(),
			elementTipo: SQL_ELEMENT_A,
			action: DIFFUSION_ACTION.published,
		});
		const markerBase = `${ROOT}/markers_rda523`;
		const markerDir = `${markerBase}/dbs/zzui_db/zzui_shared`;
		mkdirSync(markerDir, { recursive: true });
		const live = await liveRecord();
		const marker = `${markerDir}/${SQL_SECTION}_${live}`;
		writeFileSync(marker, '');
		overrideMediaIndexBaseForTests(markerBase);
		const ops = getNativeMediaIndexOps();
		const rebuilds: unknown[] = [];
		registerNativeMediaIndex({
			getStatus: mediaIndexStore.getMediaIndexStatus,
			reconcile: mediaIndexStore.reconcileMediaIndex,
			rebuild: async (targets: unknown) => {
				rebuilds.push(targets);
				return { ok: true, message: 'rebuilt', markers: 0 };
			},
		} as unknown as Parameters<typeof registerNativeMediaIndex>[0]);
		try {
			for (const domain of ['zzui_no_such_domain', '']) {
				await underDomain(domain, async () => {
					// the delete's debt survives as ONE record-level row…
					const intent = await ledgerUnpublishIntent(SQL_SECTION, await absentRecord());
					expect(intent.rows.map((row) => row.elementTipo)).toEqual([null]);
					// …a thesaurus reset is refused…
					await expect(assertPublicationsKnown()).rejects.toThrow('DEDALO_DIFFUSION_DOMAIN');
					// …the rebuild does not empty the marker store…
					await expect(rebuildMediaIndex()).rejects.toThrow('DEDALO_DIFFUSION_DOMAIN');
					expect(rebuilds).toEqual([]);
					// …and the reconcile does not call an existing record's marker a ghost.
					const scan = await scanPublicTier([SQL_SECTION], {
						poolOf: (() => ({ unsafe: async () => [] })) as unknown as TargetPoolOf,
					});
					expect(scan.examined.markers).toBeGreaterThanOrEqual(1);
					expect(scan.ghosts.filter((ghost) => ghost.section_id === live)).toEqual([]);
					expect(scan.unjudgeable.join(' ')).toContain('DEDALO_DIFFUSION_DOMAIN');
					// RDA-815: with no marker to judge either, the scan still says it compared nothing…
					const unmarked = await scanPublicTier([FILE_SECTION]);
					expect(unmarked.examined.markers).toBe(0);
					expect(unmarked.unjudgeable.join(' ')).toMatch(
						/every MariaDB and file target: DEDALO_DIFFUSION_DOMAIN/,
					);
					// …and the language audit is not a clean "not applicable".
					const langs = await auditPublishedLangs();
					expect(langs.complete).toBe(false);
					expect(langs.errors.join(' ')).toContain('DEDALO_DIFFUSION_DOMAIN');
				});
			}
			// CONTROL: resolved, a section no element publishes owes nothing
			expect((await ledgerUnpublishIntent(RDF_SECOND, 5)).rows).toEqual([]);
			await assertPublicationsKnown();
			expect((await scanPublicTier([FILE_SECTION])).unjudgeable).toEqual([]);
		} finally {
			if (ops === null) resetNativeMediaIndexForTests();
			else registerNativeMediaIndex(ops);
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
		}
	}, 120_000);

	test('RDA-1195: the retention window never removes the proof that this installation published', async () => {
		silence();
		for (let run = 0; run < 2; run++) {
			await logDiffusionActivity({
				sectionTipo: SQL_SECTION,
				sectionId: await absentRecord(),
				elementTipo: SQL_ELEMENT_A,
				action: DIFFUSION_ACTION.published,
			});
		}
		const inTwoYears = new Date(Date.now() + 730 * 86_400_000);
		const pruned = await pruneSettledLedgerRows({ windowDays: 365, now: inTwoYears, apply: true });
		expect(pruned.deleted, 'the prune removed the older rows').toBeGreaterThan(0);

		const markerBase = `${ROOT}/markers_rda1195`;
		const ops = getNativeMediaIndexOps();
		const owed = async (): Promise<number> =>
			(await ledgerUnpublishIntent(SQL_SECTION, await absentRecord())).rows.length;
		try {
			// proof 1, the ledger alone (no marker store): its newest 'published' row was kept
			resetNativeMediaIndexForTests();
			await underDomain('', async () => {
				expect(await owed()).toBe(1);
				await expect(assertPublicationsKnown()).rejects.toThrow('DEDALO_DIFFUSION_DOMAIN');
			});
			// proof 2, the marker store alone: an installation an earlier prune left with no row
			await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}"`, []);
			await underDomain('', async () => {
				expect(await owed(), 'CONTROL: no proof, never published').toBe(0);
			});
			mkdirSync(`${markerBase}/dbs/zzui_db/zzui_shared`, { recursive: true });
			overrideMediaIndexBaseForTests(markerBase);
			registerNativeMediaIndex({
				getStatus: mediaIndexStore.getMediaIndexStatus,
				reconcile: mediaIndexStore.reconcileMediaIndex,
				rebuild: async () => ({ ok: true, message: 'rebuilt', markers: 0 }),
			});
			await underDomain('', async () => {
				expect(await owed()).toBe(1);
			});
		} finally {
			if (ops === null) resetNativeMediaIndexForTests();
			else registerNativeMediaIndex(ops);
			overrideMediaIndexBaseForTests(null);
			rmSync(markerBase, { recursive: true, force: true });
		}
	}, 120_000);

	test('RDA-553: a node relating two sections publishes the FIRST — every door says the same', async () => {
		const tree = (await buildVirtualDiffusionTree(
			readEnv('DEDALO_DIFFUSION_DOMAIN') as string,
		)) as VirtualDiffusionTree;
		expect(getSectionNodeForElement(tree, RDF_ELEMENT, RDF_FIRST)?.tipo).toBe('zzui12');
		expect(getSectionNodeForElement(tree, RDF_ELEMENT, RDF_SECOND)).toBeNull();
		expect(await haveSectionDiffusion(RDF_FIRST)).toBe(true);
		expect(await haveSectionDiffusion(RDF_SECOND)).toBe(false);
		expect(await getSectionDiffusionTargets(RDF_SECOND)).toEqual([]);
		expect(await resolvePublishedFilePath(RDF_ELEMENT, 'rdf', RDF_FIRST, 7, ROOT)).toContain(
			`-${RDF_FIRST}-7.rdf`,
		);
		expect(await resolvePublishedFilePath(RDF_ELEMENT, 'rdf', RDF_SECOND, 7, ROOT)).toBeNull();
	});

	test('RDA-618: a delete addresses, per element, the table the compile writes — aliases of one element included', async () => {
		const tree = (await buildVirtualDiffusionTree(
			readEnv('DEDALO_DIFFUSION_DOMAIN') as string,
		)) as VirtualDiffusionTree;
		const written = [TABLE_ALIAS_ELEMENT, PLAIN_ALIAS_ELEMENT].map((element) => [
			element,
			getDatabaseNameForElement(tree, element),
			getSectionNodeForElement(tree, element, ALIASED_SECTION)?.label ?? null,
		]);
		expect(written).toEqual([
			[TABLE_ALIAS_ELEMENT, 'zzui_db', 'zzui_table_alias'],
			[PLAIN_ALIAS_ELEMENT, 'zzui_db', 'zzui_table_real'],
		]);
		const addressed = (await getSectionDiffusionTargets(ALIASED_SECTION)).map((target) => [
			target.element_tipo,
			target.database_name,
			target.table_name,
		]);
		expect(addressed).toEqual(written as string[][]);
	});
});

/** Run with DEDALO_DIFFUSION_DOMAIN set to `name` ('' = unset), the target map rebuilt both ways. */
async function underDomain<T>(name: string, run: () => Promise<T>): Promise<T> {
	const saved = process.env.DEDALO_DIFFUSION_DOMAIN;
	process.env.DEDALO_DIFFUSION_DOMAIN = name;
	clearDiffusionTargetsCache();
	try {
		return await run();
	} finally {
		if (saved === undefined) delete process.env.DEDALO_DIFFUSION_DOMAIN;
		else process.env.DEDALO_DIFFUSION_DOMAIN = saved;
		clearDiffusionTargetsCache();
	}
}

describe('RCX-204: the retry window is bounded', () => {
	test('clamped to [1, MAX_RETRY_WINDOW]; a non-number is the default', () => {
		expect(retryWindow(10 ** 9)).toBe(MAX_RETRY_WINDOW);
		expect(retryWindow(Number.POSITIVE_INFINITY)).toBe(100);
		expect(retryWindow(0)).toBe(1);
		expect(retryWindow(-5)).toBe(1);
		expect(retryWindow(50)).toBe(50);
		expect(retryWindow(Number.NaN)).toBe(100);
		expect(retryWindow('500')).toBe(100);
	});
});
