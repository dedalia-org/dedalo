/**
 * tool_import_rdf NEVER-OVERWRITE DECIDES ON THE LOCKED ROW (RCD-40 twin, the
 * sibling of import_files_fill_when_empty_locked_native).
 *
 * The finding (review of c62a1257fe): the executor's never-overwrite decision
 * (writePlanFor → storedItems) read the record UNLOCKED, then saved — a
 * replace for a single-choice model, an append for any other literal. Under
 * READ COMMITTED an uncommitted curator save read as EMPTY; the import's save
 * then waited on the curator's row lock and, once the curator committed,
 * REPLACED the curator's choice (single choice) or appended the remote value
 * into the now-filled slice (literal) — both breaking "written only into an
 * EMPTY slice, never overwritten".
 *
 * THE INTERLEAVE (two connections, identity-proven, never a sleep): the
 * curator T2 holds an uncommitted save; the import T1 runs and must provably
 * WAIT on T2's lock (`pg_blocking_pids` names T2 — true before and after the
 * fix: the old code waited in the save, the fixed one in the locked read); T2
 * commits; T1 finishes. Judged on the committed row and the report.
 *
 * LEGS
 *   R1 single-choice select (replace path): the curator's choice stands.
 *   R2 literal input_text (append path): only the curator's value is stored.
 *   R3 control: an empty record with no curator IS filled by both ops.
 *
 * SITUATION: test3 records created at runtime (test91 component_select → dd64,
 * test162 component_input_text non-translatable), swept with their TM rows,
 * activity rows and the run's dd800 records.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	executeRdfImport,
	type RdfImportReport,
} from '../../tools/tool_import_rdf/server/rdf_import_execute.ts';
import type {
	RdfImportPlan,
	RdfPlanItem,
	RdfSetOp,
} from '../../tools/tool_import_rdf/server/rdf_import_plan.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const SELECT = 'test91'; // component_select → dd64 (single choice: replace)
const CODE = 'test162'; // component_input_text, not translatable (append)
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const RUN = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const records = new Set<number>();
const bulkIds = new Set<number>();

type Leg = 'select' | 'code';
const LEG_TIPO: Record<Leg, string> = { select: SELECT, code: CODE };
const COLUMN: Record<Leg, string> = { select: 'relation', code: 'string' };
const yesNo = (sectionId: number): RdfPlanItem => ({
	type: 'dd151',
	section_tipo: 'dd64',
	section_id: sectionId,
	from_component_tipo: SELECT,
});
const CURATOR: Record<Leg, unknown> = {
	select: yesNo(1),
	code: { value: 'curator code', lang: 'lg-nolan' },
};
const REMOTE: Record<Leg, RdfPlanItem> = { select: yesNo(2), code: { value: 'remote code' } };

function setOp(leg: Leg): RdfSetOp {
	return {
		ontology_tipo: 'zzrdflock1',
		rdf_predicate: 'zz:predicate',
		op: 'set',
		target: { kind: 'caller' },
		section_tipo: SECTION,
		component_tipo: LEG_TIPO[leg],
		model: null,
		lang: 'lg-nolan',
		value: [REMOTE[leg]],
	};
}

function planOf(legs: Leg[]): RdfImportPlan {
	return {
		subject: `http://zz.test/rdf_lock/${RUN}/${legs.join('-')}`,
		class_tipo: 'zzrdflock2',
		section_tipo: SECTION,
		ops: legs.map(setOp),
	};
}

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	records.add(id);
	return id;
}

async function stored(sectionId: number, leg: Leg): Promise<Record<string, unknown>[]> {
	const record = await readMatrixRecord(TABLE, SECTION, sectionId);
	const bag = (record?.columns as Record<string, Record<string, unknown> | null> | undefined)?.[
		COLUMN[leg]
	];
	return ((bag?.[LEG_TIPO[leg]] as Record<string, unknown>[] | undefined) ?? []).filter(
		(item) => item !== null,
	);
}

const summary = (leg: Leg, items: Record<string, unknown>[]): unknown[] =>
	leg === 'select' ? items.map((item) => Number(item.section_id)) : items.map((item) => item.value);

async function curatorSave(sectionId: number, leg: Leg): Promise<void> {
	const saved = await saveComponentData({
		componentTipo: LEG_TIPO[leg],
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [CURATOR[leg]] }],
		userId: -1,
	});
	if (!saved.ok) throw new Error(`curator save refused: ${saved.message}`);
}

async function drive(sectionId: number, legs: Leg[]): Promise<RdfImportReport> {
	const report = await executeRdfImport({
		caller: { section_tipo: SECTION, section_id: sectionId },
		plans: [planOf(legs)],
		principal: ROOT,
		bulkLabel: 'import_rdf_fill_when_empty_locked_native',
	});
	if (report.bulk_process_id !== null) bulkIds.add(report.bulk_process_id);
	return report;
}

/** Poll until some backend waits on a lock HELD BY `pid` — identity, not a sleep. */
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

/** T2 holds the curator save uncommitted; T1 runs the import and must wait on T2; T2 commits. */
async function interleave(
	sectionId: number,
	leg: Leg,
): Promise<{ blocked: boolean; report: RdfImportReport }> {
	let release: () => void = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let wrote: () => void = () => {};
	const written = new Promise<void>((resolve) => {
		wrote = resolve;
	});
	let curatorPid = 0;
	const curator = withTransaction(async () => {
		const pidRows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		curatorPid = Number(pidRows[0]?.pid ?? 0);
		await curatorSave(sectionId, leg);
		wrote();
		await hold;
	});
	await written;
	expect(curatorPid).toBeGreaterThan(0);
	const run = drive(sectionId, [leg]);
	const blocked = await waitUntilBlockedBy(curatorPid, 20_000);
	release();
	await curator;
	return { blocked, report: await run };
}

beforeAll(async () => {
	await assertTestDatabase('import_rdf_fill_when_empty_locked_native');
	expect(await getMatrixTableFromTipo(SECTION)).toBe(TABLE);
	expect(await getModelByTipo(SELECT)).toBe('component_select');
	expect(await getModelByTipo(CODE)).toBe('component_input_text');
}, 60_000);

afterAll(async () => {
	await assertTestDatabase('import_rdf_fill_when_empty_locked_native');
	for (const id of records) await cleanScratchRecord(SECTION, id, TABLE);
	const bulkTable = (await getMatrixTableFromTipo('dd800')) ?? 'matrix_notes';
	for (const id of bulkIds) await cleanScratchRecord('dd800', id, bulkTable);
	const ours = [...records];
	await sweepActivityRows(SECTION, ours);
	expect(await countActivityRows(SECTION, ours), 'test3 activity residue').toBe(0);
});

describe('RCD-40 twin — RDF never-overwrite is decided on the row under the lock', () => {
	test('R1 single choice (replace): a concurrent curator choice stands', async () => {
		const id = await newRecord();
		const { blocked, report } = await interleave(id, 'select');
		expect(blocked, 'the import never waited on the curator (vacuous interleave)').toBe(true);
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(summary('select', await stored(id, 'select'))).toEqual([1]);
		expect(report.written).toHaveLength(0);
		expect(report.skipped.map((entry) => entry.reason)).toEqual([
			'already set (single choice) — never overwritten',
		]);
	}, 30_000);

	test('R2 literal (append): a concurrent curator value stays alone', async () => {
		const id = await newRecord();
		const { blocked, report } = await interleave(id, 'code');
		expect(blocked, 'the import never waited on the curator (vacuous interleave)').toBe(true);
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(summary('code', await stored(id, 'code'))).toEqual(['curator code']);
		expect(report.written).toHaveLength(0);
		expect(report.skipped.map((entry) => entry.reason)).toEqual([
			'not empty in lg-nolan — never overwritten',
		]);
	}, 30_000);

	test('R3 control: an empty record is filled by both ops', async () => {
		const id = await newRecord();
		const report = await drive(id, ['select', 'code']);
		expect(report.iris[0]?.error ?? null).toBeNull();
		expect(report.written.map((entry) => entry.component_tipo)).toEqual([SELECT, CODE]);
		expect(summary('select', await stored(id, 'select'))).toEqual([2]);
		expect(summary('code', await stored(id, 'code'))).toEqual(['remote code']);
	}, 30_000);
});
