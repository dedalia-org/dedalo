/**
 * A THESAURUS RESET OWES THE PUBLIC TIER THE UNPUBLISH OF WHAT IT REMOVES (RCY-056).
 *
 * THE DEFECT. Reset (Maintenance › Install hierarchies, a re-import) deleted every
 * `<tld>N` record through psql — never through the delete door — so a published term
 * it removed and did not re-create got no unpublish and no dd1758 debt: its row,
 * markers and files stayed public under their stable URLs, and the remedy the reset
 * printed ("re-publish") only upserts, so it withdrew nothing.
 *
 * THE LAW, measured through the REAL reset (importHierarchyRows, replace) on the
 * lane SUITE database, a scratch thesaurus `zzrud` whose terms section `zzrud1` an sql
 * element of the configured diffusion domain publishes (zzrud3 has no target), and
 * a private dd1758 seam table:
 *  (a) DEBT: with the publication executor down, the reset leaves an OWED
 *      unpublish_pending row for EXACTLY the removed records it did not re-create
 *      in the published section — none for a re-created term, none for a section
 *      nothing publishes — and reports them pending;
 *  (b) SETTLED: with the executor up, the same reset hands exactly those records
 *      to it, ledgers them unpublished, and reports them withdrawn;
 *  (c) FAIL CLOSED: the unit itself refuses to COMMIT a removal whose debt is not
 *      on the ledger (a caller that wrote none) — rolled back, every term intact;
 *  (d) a reset of a published thesaurus into another database is refused before
 *      anything is written (its debt can only be ledgered in the engine's database);
 *  (e) NO STALE SUPERSEDE: a pending-unpublish drain that read the reset's rows
 *      while their records were live cannot stamp them superseded after the guard
 *      — the unit holds the drain's own lock (it waits out a running drain, whose
 *      stamp the guard then sees: refused, every term intact). Measured: a drain
 *      holds the lock while the reset starts; once the unit waits on it (or the
 *      reset already ended), the drain's settle stamps every row with a 'live'
 *      read. The law after: no removed term without an owed or unpublished row;
 *  (f) a diffusion map that cannot be resolved refuses the reset before anything
 *      is written — and a direct unit with no scope from step 1 too;
 *  (g) the unit never resolves the map again: a map that answers step 1 and then
 *      fails does not turn the reset into an exception;
 *  (h) a killed unit whose outcome could not be read settles nothing;
 *  (i) the file scan that drops re-created records reads row heads split across
 *      gunzip chunks, and rows longer than 64 KiB.
 *  (j) a unit KNOWN not to have committed (here: the drain held past the lock
 *      bound — the refusal names the drain's lock) WITHDRAWS step 1's rows with
 *      the ledger's ROLLED_BACK_REASON, never the restore verdict;
 *  (k) a step 1 that fails part-way withdraws the rows it wrote and refuses;
 *  (l) the guard counts only the rows step 1 wrote: a dead generation's terminal
 *      owed row at the address does not let a removal commit;
 *  (m) THE WIRE: the add_hierarchy batch door answers exactly {tld, ok, msg},
 *      the owed-unpublish clause between the activation line and the follow-up.
 *
 * SURFACES. assertTestDatabase first; the `zzrud` situation (dd_ontology), its
 * matrix_hierarchy / counter / Time Machine / generation rows and the private
 * ledger table, swept before and after; the data file in a mkdtemp dir.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip, gzipSync } from 'node:zlib';
import { readEnv } from '../../src/config/env.ts';
import { encodeCopyField } from '../../src/core/db/copy_text.ts';
import { MATRIX_COPY_COLUMNS } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ensureRecordGenerationTable } from '../../src/core/db/record_generation.ts';
import * as hierarchyActivate from '../../src/core/install/hierarchy_activate.ts';
import {
	importHierarchyRows,
	installHierarchies,
	runImportUnit,
	settleUnlessUnknown,
} from '../../src/core/install/hierarchy_import.ts';
import * as hierarchyMeta from '../../src/core/install/hierarchy_meta.ts';
import {
	copyRowAddresses,
	resetDebtSentence,
} from '../../src/core/install/hierarchy_reset_debt.ts';
import * as pgExec from '../../src/core/install/pg_exec.ts';
import { connFromConfig } from '../../src/core/install/pg_exec.ts';
import { sha256Hex } from '../../src/core/ontology/hierarchy_manifest_format.ts';
import * as saveEvent from '../../src/core/section_record/save_event.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

// The dd1758 seam: a table PRIVATE to this file, handed back in afterAll.
const SCRATCH_ACTIVITY_TABLE = 'dedalo_ts_test_zzhr_debt';
const PRELOAD_ACTIVITY_TABLE = process.env.DIFFUSION_ACTIVITY_TABLE;
process.env.DIFFUSION_ACTIVITY_TABLE = SCRATCH_ACTIVITY_TABLE;

import * as diffusionDelete from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	activityTable,
	ledgerUnpublishIntent,
	type PendingRow,
	ROLLED_BACK_REASON,
	registerNativeDiffusionSqlDelete,
	resetNativeDiffusionSqlDeleteForTests,
	settlePendingRowForTests,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import * as diffusionMap from '../../src/core/diffusion_bridge/diffusion_map.ts';
import { getSectionDiffusionTargets } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import { PENDING_RETRY_LOCK_KEY } from '../../src/diffusion/jobs/pending_retry.ts';

const TLD = 'zzrud';
const PUBLISHED = `${TLD}1`;
const UNPUBLISHED = `${TLD}3`;
const ACTOR = 77;
const conn = connFromConfig();
let importDir = '';

/** zzrud0 = a domain named after the configured one; zzrud2 → database, zzrud4 → table publishing zzrud1. */
function buildSituation() {
	return situation({
		name: 'hierarchy reset unpublish debt',
		tld: TLD,
		nodes: [
			{
				tipo: `${TLD}0`,
				parent: 'dd1190',
				model: 'diffusion_domain',
				term: { 'lg-spa': readEnv('DEDALO_DIFFUSION_DOMAIN') ?? '' },
			},
			{
				tipo: PUBLISHED,
				parent: 'test1',
				model: 'section',
				term: { 'lg-spa': 'zzrud published terms' },
				relations: [{ tipo: 'dd425' }], // → matrix_hierarchy, as a thesaurus terms section
			},
			{
				tipo: `${TLD}5`,
				parent: `${TLD}0`,
				model: 'diffusion_element',
				term: { 'lg-spa': 'zzrud sql element' },
				properties: { diffusion: { type: 'sql' } },
			},
			{ tipo: `${TLD}2`, parent: `${TLD}5`, model: 'database', term: { 'lg-spa': 'zzrud_db' } },
			{
				tipo: `${TLD}4`,
				parent: `${TLD}5`,
				model: 'table',
				term: { 'lg-spa': 'zzrud_terms' },
				relations: [{ tipo: PUBLISHED }],
			},
		],
	});
}

/** One COPY row (MATRIX_COPY_COLUMNS order), data only. */
function copyRow(sectionTipo: string, sectionId: number): string {
	return MATRIX_COPY_COLUMNS.map((column) => {
		if (column === 'section_id') return String(sectionId);
		if (column === 'section_tipo') return sectionTipo;
		return encodeCopyField(
			column === 'data' ? JSON.stringify({ label: `term ${sectionId}` }) : null,
		);
	}).join('\t');
}

/** The shipped terms file: zzrud1/1 and zzrud1/2 (re-created by the reset). */
function writeTermsFile(): { file: string; sha256: string; path: string; rows: number } {
	const bytes = gzipSync(
		Buffer.from(`${[copyRow(PUBLISHED, 1), copyRow(PUBLISHED, 2)].join('\n')}\n`),
	);
	const path = join(importDir, `${PUBLISHED}.copy.gz`);
	writeFileSync(path, bytes);
	return { file: `${PUBLISHED}.copy.gz`, sha256: sha256Hex(bytes), path, rows: 2 };
}

/** The live terms before the reset: shipped 1, 2 + operator additions 7, 8; zzrud3/5 in an unpublished section. */
async function seedLiveTerms(): Promise<void> {
	await sql.unsafe(
		`INSERT INTO matrix_hierarchy (section_id, section_tipo, data) VALUES
		   (1, '${PUBLISHED}', '{}'), (2, '${PUBLISHED}', '{}'), (7, '${PUBLISHED}', '{}'),
		   (8, '${PUBLISHED}', '{}'), (5, '${UNPUBLISHED}', '{}')`,
		[],
	);
}

interface LedgerRow {
	section_tipo: string;
	section_id: number;
	action: number;
	superseded: boolean;
}

/** Every ledger row of the scratch tld: whose unpublish, which action, superseded? */
async function ledgerRows(): Promise<LedgerRow[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->'dd1763'->0->>'section_tipo' AS section_tipo,
		        (relation->'dd1763'->0->>'section_id')::int AS section_id,
		        (relation->'dd1767'->0->>'diffusion_action')::int AS action,
		        (misc->'dd1758_retry'->>'superseded') IS NOT NULL AS superseded
		   FROM "${SCRATCH_ACTIVITY_TABLE}"
		  WHERE section_tipo = 'dd1758' AND relation->'dd1763'->0->>'section_tipo' ~ '^${TLD}[0-9]+$'
		  ORDER BY 1, 2`,
		[],
	)) as LedgerRow[];
	return rows.map((row) => ({ ...row, section_id: Number(row.section_id) }));
}

/** Every scratch ledger row's superseded reason (null = not superseded), by record id. */
async function supersededReasons(): Promise<{ section_id: number; reason: string | null }[]> {
	const rows = (await sql.unsafe(
		`SELECT (relation->'dd1763'->0->>'section_id')::int AS section_id,
		        misc->'dd1758_retry'->>'superseded' AS reason
		   FROM "${SCRATCH_ACTIVITY_TABLE}"
		  WHERE section_tipo = 'dd1758' AND relation->'dd1763'->0->>'section_tipo' ~ '^${TLD}[0-9]+$'
		  ORDER BY 1, section_id`,
		[],
	)) as { section_id: number; reason: string | null }[];
	return rows.map((row) => ({ ...row, section_id: Number(row.section_id) }));
}

/** The section_ids now live in matrix_hierarchy for a section. */
async function liveIds(sectionTipo: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM matrix_hierarchy WHERE section_tipo = $1 ORDER BY section_id`,
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** Every section tipo the situation can hold (zzrud0…zzrud9): an index lookup, never a regex scan. */
const SCRATCH_SECTIONS = Array.from({ length: 10 }, (_, n) => `${TLD}${n}`);

async function sweepRows(): Promise<void> {
	for (const table of ['matrix_hierarchy', 'matrix_time_machine', 'dedalo_ts_record_generation']) {
		await sql.unsafe(`DELETE FROM ${table} WHERE section_tipo = ANY($1::text[])`, [
			`{${SCRATCH_SECTIONS.join(',')}}`,
		]);
	}
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = ANY($1::text[])', [
		`{${SCRATCH_SECTIONS.join(',')}}`,
	]);
	await sql.unsafe(
		`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE relation->'dd1763'->0->>'section_tipo' ~ '^${TLD}[0-9]+$'`,
		[],
	);
}

/** The executor up: records what it was asked to remove, confirms it. */
function executorUp(asked: string[]): void {
	registerNativeDiffusionSqlDelete(async (targets) => {
		for (const target of targets) {
			for (const id of target.section_ids) asked.push(`${target.section_tipo}/${id}`);
		}
		return { deleted: targets.map((t) => `${t.database_name}|${t.table_name}`), errors: [] };
	});
}

/** The scratch tld's dd1758 rows as the retry queue reads them (diffusion_delete PENDING_ROW_PROJECTION). */
async function pendingRows(): Promise<
	(PendingRow & { target_section: string; target_id: string })[]
> {
	return (await sql.unsafe(
		`SELECT section_id, misc->>'dd1758_decided_by' AS decided_by, misc->>'dd1758_epoch' AS epoch,
		        relation->'dd1763'->0->>'section_tipo' AS target_section,
		        relation->'dd1763'->0->>'section_id' AS target_id,
		        relation->'dd1766'->0->>'section_tipo' AS element_section,
		        relation->'dd1766'->0->>'section_id' AS element_id
		   FROM "${SCRATCH_ACTIVITY_TABLE}"
		  WHERE section_tipo = 'dd1758' AND relation->'dd1763'->0->>'section_tipo' ~ '^${TLD}[0-9]+$'`,
		[],
	)) as (PendingRow & { target_section: string; target_id: string })[];
}

/**
 * A drain's settle of `row` on a STALE read: the record reads publishable, its
 * generation the row's own — what the queue's probe read before the unit's COMMIT.
 */
function staleLiveSettle(row: PendingRow & { target_section: string; target_id: string }) {
	return settlePendingRowForTests(row, {
		verdicts: async (_section, ids) => new Map(ids.map((id) => [id, 'publishable' as const])),
		targets: getSectionDiffusionTargets,
		epoch: async () => Number(row.epoch),
	});
}

/** Is a backend waiting on the drain's advisory lock (one bigint key: classid 0, objid = key)? */
async function unitWaitsOnDrain(): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 0 AND objid = $1 AND objsubid = 1`,
		[PENDING_RETRY_LOCK_KEY],
	)) as unknown[];
	return rows.length > 0;
}

/** Poll `probe` every 50 ms until it holds (true) or `ms` ran out (false). */
async function eventually(probe: () => Promise<boolean>, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await probe()) return true;
		await Bun.sleep(50);
	}
	return false;
}

/** The terms file of (i): heads straddling 16 KiB gunzip chunks, and one row over 64 KiB. */
function writeChunkedTermsFile(): { path: string; ids: number[]; starts: number[] } {
	const ids = [1, 2, 3, 4, 5, 6];
	const lines: string[] = [];
	const starts: number[] = [];
	let offset = 0;
	for (const [index, id] of ids.entries()) {
		starts.push(offset);
		const head = `${id}\t${PUBLISHED}\t`;
		// Row k ends 3 bytes before a 16 KiB boundary, so row k+1's head straddles it;
		// row 3 is 4 chunks + change long (> 64 KiB).
		const chunks = index === 2 ? 5 : 1;
		const end = (Math.floor((offset + 3) / 16384) + chunks) * 16384 - 3;
		const line = `${head}${'x'.repeat(end - offset - head.length - 1)}`;
		lines.push(line);
		offset = end;
	}
	const path = join(importDir, 'chunked.copy.gz');
	writeFileSync(path, gzipSync(Buffer.from(`${lines.join('\n')}\n`)));
	return { path, ids, starts };
}

/** The decompressed offsets where the importer's gunzip stream starts a new chunk. */
async function gunzipChunkStarts(path: string): Promise<number[]> {
	const starts: number[] = [];
	let at = 0;
	for await (const chunk of createReadStream(path).pipe(createGunzip()) as AsyncIterable<Buffer>) {
		starts.push(at);
		at += chunk.length;
	}
	return starts;
}

describe.if(DB_READY)('a thesaurus reset owes the unpublish of what it removes (RCY-056)', () => {
	beforeAll(async () => {
		await assertTestDatabase('hierarchy_reset_unpublish_debt_native');
		expect(activityTable()).toBe(SCRATCH_ACTIVITY_TABLE);
		await ensureDiffusionScratchTables();
		await ensureRecordGenerationTable();
		const s = buildSituation();
		await dropSituation(s);
		await ensureSituation(s);
		// The situation IS what the gate says: zzrud1 published by one sql target, zzrud3 by none.
		expect((await getSectionDiffusionTargets(PUBLISHED)).length).toBe(1);
		expect(await getSectionDiffusionTargets(UNPUBLISHED)).toEqual([]);
		importDir = mkdtempSync(join(tmpdir(), 'dedalo-hierarchy-reset-debt-'));
	}, 120_000);

	beforeEach(async () => {
		resetNativeDiffusionSqlDeleteForTests();
		await sweepRows();
	});

	afterAll(async () => {
		resetNativeDiffusionSqlDeleteForTests();
		await sweepRows();
		// The seam table is this file's alone: handed back whole (table + its sequence).
		await sql.unsafe(`DROP TABLE IF EXISTS "${SCRATCH_ACTIVITY_TABLE}"`, []);
		await sql.unsafe(`DROP SEQUENCE IF EXISTS "${SCRATCH_ACTIVITY_TABLE}_section_id_seq"`, []);
		const s = buildSituation();
		await dropSituation(s);
		expect(await residueOf(s)).toBe(0);
		rmSync(importDir, { recursive: true, force: true });
		if (PRELOAD_ACTIVITY_TABLE === undefined) delete process.env.DIFFUSION_ACTIVITY_TABLE;
		else process.env.DIFFUSION_ACTIVITY_TABLE = PRELOAD_ACTIVITY_TABLE;
	});

	test('(a) executor down: an OWED row for exactly the removed, not re-created, published records', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const result = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: ACTOR,
			importDir,
			dataFiles: [{ file, sha256 }],
		});
		expect(result, JSON.stringify(result)).toMatchObject({
			ok: true,
			unpublish: { records: 2, withdrawn: 0, pending: 2 },
		});
		expect(await liveIds(PUBLISHED)).toEqual([1, 2]);
		expect(await liveIds(UNPUBLISHED)).toEqual([]);
		expect(await ledgerRows()).toEqual([
			{ section_tipo: PUBLISHED, section_id: 7, action: 3, superseded: false },
			{ section_tipo: PUBLISHED, section_id: 8, action: 3, superseded: false },
		]);
	}, 120_000);

	test('(b) executor up: exactly those records are handed to it and ledgered unpublished', async () => {
		await seedLiveTerms();
		const asked: string[] = [];
		executorUp(asked);
		const { file, sha256 } = writeTermsFile();
		const result = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: ACTOR,
			importDir,
			dataFiles: [{ file, sha256 }],
		});
		expect(result, JSON.stringify(result)).toMatchObject({
			ok: true,
			unpublish: { records: 2, withdrawn: 2, pending: 0 },
		});
		expect(asked.sort()).toEqual([`${PUBLISHED}/7`, `${PUBLISHED}/8`]);
		expect((await ledgerRows()).map((row) => [row.section_id, row.action])).toEqual([
			[7, 2],
			[8, 2],
		]);
	}, 120_000);

	test('(c) fail closed: a unit whose removals have no owed row refuses to COMMIT — every term intact', async () => {
		await seedLiveTerms();
		const verified = writeTermsFile();
		const res = await runImportUnit(
			conn,
			TLD,
			true,
			{
				files: [{ ...verified, section: PUBLISHED }],
				dataRows: new Map([[PUBLISHED, verified.rows]]),
			},
			{ actorId: ACTOR },
		);
		expect(res.exitCode).not.toBe(0);
		expect(res.stderr).toContain('publication ledger');
		expect(res.stderr).toContain(`${PUBLISHED}/7, ${PUBLISHED}/8`);
		expect(await liveIds(PUBLISHED)).toEqual([1, 2, 7, 8]);
		expect(await liveIds(UNPUBLISHED)).toEqual([5]);
	}, 120_000);

	test('(d) a published thesaurus reset into another database is refused before anything is written', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const result = await importHierarchyRows(
			{ ...conn, database: `${conn.database}_not_the_engine` },
			TLD,
			{ replace: true, actorId: ACTOR, importDir, dataFiles: [{ file, sha256 }] },
		);
		expect(result.ok).toBe(false);
		expect(result.msg).toContain("recorded in the engine's database");
		expect(await liveIds(PUBLISHED)).toEqual([1, 2, 7, 8]);
		expect(await ledgerRows()).toEqual([]);
	}, 120_000);
	test('(e) no stale supersede: a drain that read the rows while their records were live cannot lose the debt', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const drain = await sql.reserve();
		let reset: Promise<Awaited<ReturnType<typeof importHierarchyRows>>> | null = null;
		let resetEnded = false;
		try {
			// A drain is running: it holds its single-flight lock (pending_retry.ts).
			await drain.unsafe('SELECT pg_advisory_lock($1)', [PENDING_RETRY_LOCK_KEY]);
			reset = importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
				lockRetryDelaysMs: [500, 500, 500, 500, 500, 500],
			});
			void reset.then(() => {
				resetEnded = true;
			});
			// Step 1 wrote its rows; then the unit waits on the drain — or (an engine
			// that does not take the drain's lock) the whole reset ends.
			expect(await eventually(async () => (await pendingRows()).length === 2, 60_000)).toBe(true);
			expect(await eventually(async () => resetEnded || (await unitWaitsOnDrain()), 60_000)).toBe(
				true,
			);
			// The drain read the rows' records live (before the unit's COMMIT): it stamps them.
			for (const row of await pendingRows()) await staleLiveSettle(row);
		} finally {
			await drain.unsafe('SELECT pg_advisory_unlock($1)', [PENDING_RETRY_LOCK_KEY]);
			drain.release();
		}
		const result = await reset;
		const live = await liveIds(PUBLISHED);
		const rows = await ledgerRows();
		// THE LAW: a removed term is never left without its debt (owed) or its unpublish.
		const ghosts = [7, 8].filter(
			(id) =>
				!live.includes(id) &&
				!rows.some((row) => row.section_id === id && (row.action === 2 || !row.superseded)),
		);
		expect(ghosts, JSON.stringify({ result, live, rows })).toEqual([]);
		// How it holds: the unit waited for the drain, the guard saw its stamps — refused.
		expect(result?.ok, JSON.stringify(result)).toBe(false);
		expect(result?.msg).toContain('publication ledger');
		expect(live).toEqual([1, 2, 7, 8]);
	}, 180_000);

	test('(f) an unresolvable diffusion map refuses the reset before anything is written — a direct unit too', async () => {
		await seedLiveTerms();
		const verified = writeTermsFile();
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		const broken = spyOn(diffusionMap, 'getAllSectionDiffusionTargets').mockImplementation(
			async () => {
				throw new Error('diffusion map down (gate)');
			},
		);
		try {
			const result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file: verified.file, sha256: verified.sha256 }],
			});
			expect(result.ok).toBe(false);
			expect(result.msg).toContain('publication map could not be resolved');
			const unit = await runImportUnit(
				conn,
				TLD,
				true,
				{
					files: [{ ...verified, section: PUBLISHED }],
					dataRows: new Map([[PUBLISHED, verified.rows]]),
				},
				{ actorId: ACTOR },
			);
			expect(unit.exitCode).not.toBe(0);
			expect(unit.stderr).toContain('publication map could not be resolved');
		} finally {
			broken.mockRestore();
			quiet.mockRestore();
		}
		expect(await liveIds(PUBLISHED)).toEqual([1, 2, 7, 8]);
		expect(await liveIds(UNPUBLISHED)).toEqual([5]);
		expect(await ledgerRows()).toEqual([]);
	}, 120_000);

	test('(g) the unit does not resolve the map again: a map that fails after step 1 is not an exception', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const real = diffusionMap.getAllSectionDiffusionTargets;
		const answers = await real();
		let calls = 0;
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		const flaky = spyOn(diffusionMap, 'getAllSectionDiffusionTargets').mockImplementation(
			async () => {
				calls++;
				if (calls > 1) throw new Error('diffusion map down after step 1 (gate)');
				return answers;
			},
		);
		try {
			const result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
			});
			expect(result, JSON.stringify(result)).toMatchObject({
				ok: true,
				unpublish: { records: 2, withdrawn: 0, pending: 2 },
			});
		} finally {
			flaky.mockRestore();
			quiet.mockRestore();
		}
		expect(await liveIds(PUBLISHED)).toEqual([1, 2]);
	}, 120_000);

	test('(h) a killed unit whose outcome could not be read settles nothing', async () => {
		await seedLiveTerms();
		const intent = await ledgerUnpublishIntent(PUBLISHED, 7, ACTOR);
		const summary = await settleUnlessUnknown(
			{ sections: [PUBLISHED], intents: [intent] },
			{
				exitCode: 1,
				stdout: '',
				stderr: '',
				removedSections: [],
				lockTimedOut: false,
				aborted: { outcome: 'unknown', cause: 'gate' },
			},
		);
		expect(summary).toEqual({ records: 1, withdrawn: 0, pending: 1 });
		const stamped = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${SCRATCH_ACTIVITY_TABLE}"
			  WHERE section_tipo = 'dd1758' AND relation->'dd1763'->0->>'section_tipo' = $1
			    AND misc->'dd1758_retry' IS NOT NULL`,
			[PUBLISHED],
		)) as { n: number }[];
		expect(stamped[0]?.n).toBe(0);
		expect(await ledgerRows()).toEqual([
			{ section_tipo: PUBLISHED, section_id: 7, action: 3, superseded: false },
		]);
	}, 120_000);

	test('(i) the re-created-record scan reads heads split across gunzip chunks and rows over 64 KiB', async () => {
		const { path, ids, starts } = writeChunkedTermsFile();
		// Non-vacuous: some head really straddles a chunk start of the same gunzip stream.
		const chunkStarts = await gunzipChunkStarts(path);
		const straddled = starts.filter((start) =>
			chunkStarts.some((chunk) => chunk > start && chunk < start + `9\t${PUBLISHED}\t`.length),
		);
		expect(straddled.length).toBeGreaterThanOrEqual(3);
		const read: string[] = [];
		for await (const address of copyRowAddresses(path)) {
			read.push(`${address.sectionTipo}/${address.sectionId}`);
		}
		expect(read).toEqual(ids.map((id) => `${PUBLISHED}/${id}`));
	});
	test('(j) a unit that did not commit (the drain held past the bound) WITHDRAWS its rows — never "restored"', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const drain = await sql.reserve();
		let result: Awaited<ReturnType<typeof importHierarchyRows>>;
		try {
			await drain.unsafe('SELECT pg_advisory_lock($1)', [PENDING_RETRY_LOCK_KEY]);
			result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
				lockRetryDelaysMs: [],
			});
		} finally {
			await drain.unsafe('SELECT pg_advisory_unlock($1)', [PENDING_RETRY_LOCK_KEY]);
			drain.release();
		}
		expect(result.ok).toBe(false);
		// The wire sentence names the drain's lock (WC-2026-12-11-hierarchy-reset-unpublish-debt).
		expect(result.msg).toContain(
			"another session held a lock the unit needs — the thesaurus's rows, or (a reset of a published thesaurus) the pending-unpublish drain's — past the lock_timeout",
		);
		expect(await liveIds(PUBLISHED)).toEqual([1, 2, 7, 8]);
		expect(await supersededReasons()).toEqual([
			{ section_id: 7, reason: ROLLED_BACK_REASON },
			{ section_id: 8, reason: ROLLED_BACK_REASON },
		]);
	}, 120_000);

	test('(k) a step 1 that fails part-way withdraws the rows it wrote and refuses', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const real = diffusionDelete.ledgerUnpublishIntent;
		let calls = 0;
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		const failing = spyOn(diffusionDelete, 'ledgerUnpublishIntent').mockImplementation(
			async (...args: Parameters<typeof real>) => {
				calls++;
				if (calls > 1) throw new Error('ledger write failed (gate)');
				return real(...args);
			},
		);
		let result: Awaited<ReturnType<typeof importHierarchyRows>>;
		try {
			result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
			});
		} finally {
			failing.mockRestore();
			quiet.mockRestore();
		}
		expect(calls).toBe(2);
		expect(result.ok).toBe(false);
		expect(result.msg).toContain('could not be recorded');
		expect(await liveIds(PUBLISHED)).toEqual([1, 2, 7, 8]);
		const reasons = await supersededReasons();
		expect(reasons).toHaveLength(1);
		expect(reasons[0]?.reason).toBe(ROLLED_BACK_REASON);
	}, 120_000);

	test("(l) the guard counts only step 1's own rows: a dead generation's owed row cannot discharge a removal", async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		// A dead generation of 7 and 8 left TERMINAL owed rows (older epoch, never retried).
		const planted: number[] = [];
		for (const id of [7, 8]) {
			const intent = await ledgerUnpublishIntent(PUBLISHED, id, ACTOR);
			for (const row of intent.rows) planted.push(row.rowId);
		}
		await sql.unsafe(
			`UPDATE "${SCRATCH_ACTIVITY_TABLE}"
			    SET misc = COALESCE(misc, '{}'::jsonb)
			            || '{"dd1758_epoch": "-7", "dd1758_retry": {"attempts": 9, "terminal": "dead generation (gate)"}}'::jsonb
			  WHERE section_tipo = 'dd1758' AND section_id = ANY($1::int[])`,
			[`{${planted.join(',')}}`],
		);
		const drain = await sql.reserve();
		let reset: Promise<Awaited<ReturnType<typeof importHierarchyRows>>> | null = null;
		let resetEnded = false;
		try {
			await drain.unsafe('SELECT pg_advisory_lock($1)', [PENDING_RETRY_LOCK_KEY]);
			reset = importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
				lockRetryDelaysMs: [500, 500, 500, 500, 500, 500],
			});
			void reset.then(() => {
				resetEnded = true;
			});
			expect(await eventually(async () => (await pendingRows()).length === 4, 60_000)).toBe(true);
			expect(await eventually(async () => resetEnded || (await unitWaitsOnDrain()), 60_000)).toBe(
				true,
			);
			// A drain read step 1's rows live before the unit took the lock: it superseded them.
			for (const row of await pendingRows()) {
				if (!planted.includes(Number(row.section_id))) await staleLiveSettle(row);
			}
		} finally {
			await drain.unsafe('SELECT pg_advisory_unlock($1)', [PENDING_RETRY_LOCK_KEY]);
			drain.release();
		}
		const result = await reset;
		expect(result?.ok, JSON.stringify(result)).toBe(false);
		expect(result?.msg).toContain('publication ledger');
		expect(await liveIds(PUBLISHED)).toEqual([1, 2, 7, 8]);
	}, 180_000);

	// RCZ-118: psql can die or lose its connection AFTER the unit's COMMIT reached the server,
	// before it reads the answer — no caller's signal, a non-zero exit, a committed reset. The
	// outcome is READ (pg_xact_status of the session line's xid): the reset stands and its
	// debt is OWED, never withdrawn as "rolled back" (the removed published terms would stay
	// public with nothing pending). Faked at the one seam: the unit's own psql run answers
	// as a dropped connection once the real run committed.
	test('(n) RCZ-118: a psql that fails AFTER its unit committed — the reset stands, its debt stays owed', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const real = pgExec.runPsql;
		let units = 0;
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		const dropped = spyOn(pgExec, 'runPsql').mockImplementation(
			async (...args: Parameters<typeof real>) => {
				const answer = await real(...args);
				// the unit alone: the one run whose answer carries its session line
				if (!answer.stdout.includes('unit_session:') || answer.exitCode !== 0) return answer;
				units++;
				return {
					...answer,
					exitCode: 2,
					stderr: 'psql: server closed the connection unexpectedly',
				};
			},
		);
		let result: Awaited<ReturnType<typeof importHierarchyRows>>;
		try {
			result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
			});
		} finally {
			dropped.mockRestore();
			quiet.mockRestore();
		}
		expect(units).toBe(1);
		expect(result, JSON.stringify(result)).toMatchObject({
			ok: true,
			unpublish: { records: 2, withdrawn: 0, pending: 2 },
		});
		expect(await liveIds(PUBLISHED)).toEqual([1, 2]);
		expect(await ledgerRows()).toEqual([
			{ section_tipo: PUBLISHED, section_id: 7, action: 3, superseded: false },
			{ section_tipo: PUBLISHED, section_id: 8, action: 3, superseded: false },
		]);
	}, 120_000);

	// review S3 #12/#13: the same dropped connection, but the outcome read ALSO fails — the
	// unit may have committed. Its debt stays owed (never withdrawn), and its sections are
	// announced anyway (the caches never keep the thesaurus it may have replaced).
	test('(n2) RCZ-118: psql fails after its session began and the outcome is UNREADABLE — refused, debt owed, sections announced', async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const real = pgExec.runPsql;
		let units = 0;
		let unreadable = 0;
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		const announced: string[] = [];
		const fired = spyOn(saveEvent, 'fireSaveEvent').mockImplementation(async (section: string) => {
			announced.push(section);
		});
		const dropped = spyOn(pgExec, 'runPsql').mockImplementation(
			async (...args: Parameters<typeof real>) => {
				const stdin = args[2]?.stdin;
				if (units > 0 && typeof stdin === 'string' && stdin.includes('pg_xact_status')) {
					unreadable++;
					return { exitCode: 2, stdout: '', stderr: 'psql: connection refused' };
				}
				const answer = await real(...args);
				if (!answer.stdout.includes('unit_session:') || answer.exitCode !== 0) return answer;
				units++;
				return {
					...answer,
					exitCode: 2,
					stderr: 'psql: server closed the connection unexpectedly',
				};
			},
		);
		let result: Awaited<ReturnType<typeof importHierarchyRows>>;
		try {
			result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
			});
		} finally {
			dropped.mockRestore();
			fired.mockRestore();
			quiet.mockRestore();
		}
		expect(units).toBe(1);
		expect(unreadable).toBeGreaterThan(0);
		expect(result?.ok, JSON.stringify(result)).toBe(false);
		// the reset DID commit (the fake only lost its answer): the debt rows stay owed
		expect(await liveIds(PUBLISHED)).toEqual([1, 2]);
		expect(await ledgerRows()).toEqual([
			{ section_tipo: PUBLISHED, section_id: 7, action: 3, superseded: false },
			{ section_tipo: PUBLISHED, section_id: 8, action: 3, superseded: false },
		]);
		// both halves: the listed section, and the one its DELETE reported emptying (review 2 #10)
		expect(await liveIds(UNPUBLISHED)).toEqual([]);
		expect([...new Set(announced)].sort()).toEqual([PUBLISHED, UNPUBLISHED].sort());
	}, 120_000);

	// review S3 #12: the outcome READ answers `aborted` — psql's own failure is kept (its
	// stderr in the refusal), never a success and never announced (nothing to invalidate)
	test("(n3) RCZ-118: psql fails after its session began and the server answers ROLLED BACK — psql's failure kept, nothing announced", async () => {
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		const real = pgExec.runPsql;
		let units = 0;
		const announced: string[] = [];
		const fired = spyOn(saveEvent, 'fireSaveEvent').mockImplementation(async (section: string) => {
			announced.push(section);
		});
		const rolledBack = spyOn(pgExec, 'runPsql').mockImplementation(
			async (...args: Parameters<typeof real>) => {
				const stdin = args[2]?.stdin;
				if (units > 0 && typeof stdin === 'string' && stdin.includes('pg_xact_status'))
					return { exitCode: 0, stdout: 'aborted', stderr: '' };
				const answer = await real(...args);
				if (!answer.stdout.includes('unit_session:') || answer.exitCode !== 0) return answer;
				units++;
				return { ...answer, exitCode: 3, stderr: 'psql: ERROR:  the planted failure' };
			},
		);
		let result: Awaited<ReturnType<typeof importHierarchyRows>>;
		try {
			result = await importHierarchyRows(conn, TLD, {
				replace: true,
				actorId: ACTOR,
				importDir,
				dataFiles: [{ file, sha256 }],
				lockRetryDelaysMs: [],
			});
		} finally {
			rolledBack.mockRestore();
			fired.mockRestore();
		}
		expect(units).toBe(1);
		expect(result?.ok, JSON.stringify(result)).toBe(false);
		expect(result?.msg).toContain('the planted failure');
		expect(announced).toEqual([]);
	}, 120_000);

	test('(m) the WIRE answer of add_hierarchy: {tld, ok, msg} with the owed-unpublish clause before the follow-up', async () => {
		expect(resetDebtSentence(undefined)).toBeNull();
		expect(resetDebtSentence({ records: 0, withdrawn: 0, pending: 0 })).toBeNull();
		await seedLiveTerms();
		const { file, sha256 } = writeTermsFile();
		// The batch door as the widget drives it; only the manifest read and the
		// activation (registry provisioning, not this gate's subject) are stood in.
		const metas = spyOn(hierarchyMeta, 'hierarchyMetaByTld').mockImplementation(
			(tld: string) => ({ tld, data_files: [{ file, sha256 }] }) as never,
		);
		const blocker = spyOn(hierarchyActivate, 'activationBlocker').mockImplementation(
			async () => null,
		);
		const activation = spyOn(hierarchyActivate, 'activateHierarchy').mockImplementation(
			async () => ({ ok: true, errors: [], warnings: [] }) as never,
		);
		let result: Awaited<ReturnType<typeof installHierarchies>>;
		try {
			result = await installHierarchies([TLD], conn, ACTOR, { replace: true, importDir });
		} finally {
			activation.mockRestore();
			blocker.mockRestore();
			metas.mockRestore();
		}
		expect(result.responses).toEqual([
			{
				tld: TLD,
				ok: true,
				msg: 'reset and activated — 2 removed published term(s) owed an unpublish: 0 withdrawn from the public tier, 2 pending in the publication ledger (retried by the pending-unpublish queue) — derived state outside the record channel is not rebuilt: run the observer_mirrors reconcile; RAG-reconcile the thesaurus if it is embedded; re-publish it if it is diffused, so its re-created terms carry the shipped values (the terms it removed are unpublished through the publication ledger)',
			},
		]);
		expect(await liveIds(PUBLISHED)).toEqual([1, 2]);
	}, 120_000);
});
