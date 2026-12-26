/**
 * GATE (behavioural, suite DB) — THE MAPPED EXECUTOR'S ROW VERDICT (RCY-176,
 * the RCX-232 sibling): a record the mapped import FOUND (matched, or living at
 * its address) of which NO field was written is NOT "updated".
 *
 * The finding: the CSV door counts an existing row with no column written as a
 * failure ("no column of this row was written — record N was not updated",
 * RCX-232), but the ONE mapped executor (src/core/tools/import_execute.ts —
 * MARC21, Zotero) committed such a record as `wasCreated:false` and counted it
 * in `updated`. An operator profile that denies the mapped components, or a
 * file whose every value fails conform, wrote nothing and still read "updated
 * N"; the two doors disagreed on one situation.
 *
 * LEGS
 *   V1 a PAIR-DENIED field (the caller holds the section, 0 on the component):
 *      not updated, the field's IGNORED line + the CSV door's row line, the
 *      record untouched, `records[0].sectionId` null.
 *   V2 every field refused by the MAPPER and by CONFORM (root — no permission
 *      in play): not updated, the same row line.
 *   V3 control: one refused field and one written field — updated, no row line.
 *   V4 the Zotero door (call-number address) on a record whose every field is
 *      refused: Zotero's own `addressOutcome` lists it in NO updated_at_id.
 *   V5 control: a record this run CREATED with every field refused stays
 *      created (its birth is a write; the verdict is for FOUND records).
 *
 * SITUATION: the generic `test` TLD — the scope-binding fixture's user A
 * (test3 = 2, test3.test52 = 2, NOTHING on test3.test91), test3 records created
 * at runtime and stamped into A's project. Swept in afterAll: the records, their
 * TM rows, every dd800 run the gate minted, the fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { isRecordInScope } from '../../src/core/security/record_scope.ts';
import { isBulkRunLive } from '../../src/core/tools/bulk_run_registry.ts';
import {
	type ImportReport,
	importMappedRecords,
	mappedReportLists,
} from '../../src/core/tools/import_execute.ts';
import {
	type AddressedItem,
	addressOutcome,
	refusalLedger,
} from '../../tools/tool_import_zotero/server/call_number_address.ts';
import { removeBulkRunsOfThisFile, sweepBulkRuns } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';

removeBulkRunsOfThisFile();

const SECTION = 'test3';
/** test3's component_input_text — A writes it (the control's written field). */
const TEXT = 'test52';
/** test3's component_select — A holds NOTHING on it (the pair-denied field). */
const DENIED = 'test91';
/** test3's component_geolocation — a malformed cell fails conform. */
const GEO = 'test100';
const ZOTERO_DOOR = 'tool_import_zotero.import_files';

/** The CSV door's row line, as the mapped executor now writes it. */
const rowLine = (sectionId: number): string =>
	`IGNORED: no field of this record was written — record ${sectionId} was not updated`;

const sb = scopeBindingSlot();
let A: Principal;
let root: Principal;
const scratchIds: number[] = [];
const runIds: number[] = [];

/** A test3 record in A's project (test3 stamps no birth project: dd675 on test101). */
async function recordOfA(): Promise<number> {
	const sectionId = await createSectionRecord(SECTION, sb.userA);
	scratchIds.push(sectionId);
	await sql.unsafe(
		`UPDATE matrix_test SET relation = coalesce(relation, '{}'::jsonb) || $3::text::jsonb
		 WHERE section_tipo = $1 AND section_id = $2`,
		[
			SECTION,
			sectionId,
			encodeForJsonb({
				test101: [
					{
						id: 1,
						type: 'dd675',
						section_id: sb.projectOfA,
						section_tipo: config.features.filterSectionTipo,
						from_component_tipo: 'test101',
					},
				],
			}),
		],
	);
	return sectionId;
}

/** The record's data columns as stored (string + relation + geo), for an untouched check. */
async function storedColumns(sectionId: number): Promise<string> {
	const record = await readMatrixRecord('matrix_test', SECTION, sectionId);
	const columns = record?.columns ?? {};
	return JSON.stringify([columns.string ?? null, columns.relation ?? null, columns.geo ?? null]);
}

/** Note the run for the sweep, and hand the report back. */
function noted(report: ImportReport): ImportReport {
	if (typeof report.bulkProcessId === 'number') runIds.push(report.bulkProcessId);
	for (const id of report.createdIds) scratchIds.push(id);
	return report;
}

describe.if(DB_READY)('RCY-176 — a found record with no field written is not "updated"', () => {
	beforeAll(async () => {
		await sb.install();
		A = await resolvePrincipal(sb.userA);
		root = await resolvePrincipal(-1);
		// the fixture is non-degenerate: A writes the section and TEXT, nothing on DENIED
		expect(A.isGlobalAdmin).toBe(false);
		expect(await getPermissions(A, SECTION, SECTION)).toBe(2);
		expect(await getPermissions(A, SECTION, TEXT)).toBe(2);
		expect(await getPermissions(A, SECTION, DENIED)).toBe(0);
	});

	afterAll(async () => {
		try {
			for (const id of scratchIds) {
				await deleteSectionRecord(SECTION, id, -1).catch(() => undefined);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[SECTION, id],
				);
			}
			await sweepBulkRuns(runIds);
		} finally {
			await sb.release();
		}
	});

	test('V1 a pair-denied field: not updated — its IGNORED line and the row line, the record untouched', async () => {
		const sectionId = await recordOfA();
		expect(await isRecordInScope(SECTION, sectionId, A)).toBe(true);
		const before = await storedColumns(sectionId);
		const report = noted(
			await importMappedRecords(
				[{ sectionId, fields: [{ component_tipo: DENIED, values: ['1'] }] }],
				SECTION,
				A,
			),
		);
		expect(report.updated).toBe(0);
		expect(report.created).toBe(0);
		expect(report.records).toEqual([{ index: 0, sectionId: null, created: false }]);
		expect(report.failed.map((line) => line.msg)).toEqual([
			expect.stringContaining('IGNORED: not writable by the importer (perm.'),
			rowLine(sectionId),
		]);
		expect(report.failed[1]?.section_id).toBe(sectionId);
		expect(await storedColumns(sectionId)).toBe(before);
	});

	test('V2 every field refused by the mapper and by conform: not updated, the row line', async () => {
		const sectionId = await recordOfA();
		const before = await storedColumns(sectionId);
		const report = noted(
			await importMappedRecords(
				[
					{
						sectionId,
						fields: [
							{ component_tipo: TEXT, values: ['x'], refusal: 'the transform produced nothing' },
							{ component_tipo: GEO, values: ['[{"latitude":41.3,"longitude":2.1}]'] },
						],
					},
				],
				SECTION,
				root,
			),
		);
		expect(report.updated).toBe(0);
		expect(report.records[0]?.sectionId).toBeNull();
		const lines = report.failed.map((line) => line.msg);
		expect(lines.at(-1)).toBe(rowLine(sectionId));
		expect(lines).toContain('IGNORED: the transform produced nothing — the field was NOT written');
		expect(await storedColumns(sectionId)).toBe(before);
	});

	test('V3 control: one refused field and one written — updated, no row line', async () => {
		const sectionId = await recordOfA();
		const report = noted(
			await importMappedRecords(
				[
					{
						sectionId,
						fields: [
							{ component_tipo: DENIED, values: ['1'] },
							{ component_tipo: TEXT, values: ['zzmrv written'] },
						],
					},
				],
				SECTION,
				A,
			),
		);
		expect(report.updated).toBe(1);
		expect(report.records).toEqual([{ index: 0, sectionId, created: false }]);
		expect(report.failed.map((line) => line.component_tipo)).toEqual([DENIED]);
		expect(await storedColumns(sectionId)).toContain('zzmrv written');
	});

	test('V6 (RDA-033/061) what was written differently is in `warnings`; a refused field leaves none', async () => {
		const sectionId = await recordOfA();
		const cell = 'https://label.test/x, https://a.test/real';
		const report = noted(
			await importMappedRecords(
				[{ sectionId, fields: [{ component_tipo: 'test140', values: [cell] }] }],
				SECTION,
				root,
			),
		);
		expect(report.updated).toBe(1);
		expect(report.failed).toEqual([]);
		expect(report.warnings.map((line) => [line.component_tipo, line.msg])).toEqual([
			['test140', expect.stringContaining('only https://a.test/real was stored')],
		]);
		const refused = noted(
			await importMappedRecords(
				[{ sectionId, fields: [{ component_tipo: 'test140', values: [`${cell}, more`] }] }],
				SECTION,
				root,
			),
		);
		expect(refused.warnings).toEqual([]);
		expect(refused.failed.length).toBeGreaterThan(0);
	});

	test("V4 the Zotero door: an addressed record with every field refused is in no updated_at_id (Zotero's own addressOutcome)", async () => {
		const sectionId = await recordOfA();
		const report = noted(
			await importMappedRecords(
				[
					{
						sectionId: null,
						address: { sectionId },
						fields: [{ component_tipo: DENIED, values: ['1'] }],
					},
				],
				SECTION,
				A,
				{ addressDoor: ZOTERO_DOOR },
			),
		);
		expect(report.updated).toBe(0);
		expect(report.failed.at(-1)?.msg).toBe(rowLine(sectionId));
		const item = { who: 'zzmrv', mapped: {}, address: sectionId, found: null } as AddressedItem;
		const outcome = addressOutcome(
			[item],
			report,
			{ variable: 'call-number', idTarget: undefined },
			refusalLedger(),
		);
		expect(outcome).toEqual({ createdAtId: [], updatedAtId: [], takenOverAtId: [] });
	});

	test('V5 control: a record this run CREATED with every field refused stays created', async () => {
		const report = noted(
			await importMappedRecords(
				[
					{
						sectionId: null,
						fields: [{ component_tipo: TEXT, values: ['x'], refusal: 'nothing storable' }],
					},
				],
				SECTION,
				root,
			),
		);
		expect(report.created).toBe(1);
		expect(report.updated).toBe(0);
		expect(report.records[0]?.created).toBe(true);
		expect(report.failed.map((line) => line.msg)).not.toContain(rowLine(report.createdIds[0] ?? 0));
	});
});

describe.if(DB_READY)(
	'RDA-293 / RDA-316: a mapped run stops between records, and is live to its end',
	() => {
		afterAll(async () => {
			for (const id of scratchIds)
				await deleteSectionRecord(SECTION, id, -1).catch(() => undefined);
			await sweepBulkRuns(runIds);
		});

		const textRecord = (value: string) => ({
			sectionId: null,
			fields: [{ component_tipo: TEXT, values: [value] }],
		});

		test('S1 no record is written after the stop; the report counts the ones left', async () => {
			let asked = 0;
			const signal = {
				get aborted() {
					return asked++ > 1; // asked before the run and before record 1: the stop lands while it is written
				},
			} as AbortSignal;
			const report = noted(
				await importMappedRecords(
					[textRecord('one'), textRecord('two'), textRecord('three')],
					SECTION,
					await resolvePrincipal(-1),
					{ signal },
				),
			);
			expect(report.created).toBe(1);
			expect(report.notReached).toBe(2);
			expect(report.records.map((record) => record.created)).toEqual([true, false, false]);
		});

		test('S3 a run stopped before its first record files no run record (RDA-760)', async () => {
			const report = await importMappedRecords(
				[textRecord('one'), textRecord('two')],
				SECTION,
				await resolvePrincipal(-1),
				{ signal: AbortSignal.abort() },
			);
			expect(report).toMatchObject({ created: 0, notReached: 2, bulkProcessId: null });
		});

		test('S2 what the door writes after the records is inside the live run', async () => {
			const liveThen: boolean[] = [];
			const report = noted(
				await importMappedRecords([textRecord('live')], SECTION, await resolvePrincipal(-1), {
					whileLive: async ({ bulkProcessId }) => {
						liveThen.push(isBulkRunLive(bulkProcessId as number));
					},
				}),
			);
			expect(liveThen).toEqual([true]);
			expect(isBulkRunLive(report.bulkProcessId as number)).toBe(false);
		});
	},
);

describe('RDA-713: a mapped import answers a sample of its lines, and counts them all', () => {
	const cellLine = (sectionId: number) => ({
		section_id: sectionId,
		component_tipo: DENIED,
		data: ['x'.repeat(5_000)],
		msg: 'IGNORED: not writable by the importer',
	});

	test('one refused field per record: 100 lines, the exact totals, every lost record first', () => {
		const lost = { section_id: 9, component_tipo: '', data: null, msg: rowLine(9) };
		const failed = [...Array.from({ length: 50_000 }, (_, i) => cellLine(i + 10)), lost];
		const lists = mappedReportLists({ failed, warnings: failed.slice(0, 150) });
		expect([lists.failed.length, lists.failed_total]).toEqual([100, 50_001]);
		expect([lists.warnings.length, lists.warnings_total]).toEqual([100, 150]);
		expect(lists.failed.at(-1)).toEqual(lost);
		expect(lists.omitted).toEqual([
			'49901 more refused fields omitted — only 100 are listed',
			'50 more values stored differently omitted — only 100 are listed',
		]);
		expect(JSON.stringify(lists).length).toBeLessThan(200_000);
	});

	test('a short report is answered whole', () => {
		const lists = mappedReportLists({ failed: [cellLine(1)], warnings: [] });
		expect([lists.failed.length, lists.failed_total, lists.omitted]).toEqual([1, 1, []]);
	});
});
