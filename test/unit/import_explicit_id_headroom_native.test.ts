/**
 * IMPORT DOORS ASK THE COUNTER HEADROOM FOR A USER-CHOSEN RECORD ID — the caller
 * side of RCX-079 (2026-11-29 RC deep audit; the counter door itself is W5's,
 * src/core/db/explicit_id_guard.ts).
 *
 * THE DEFECT. A CSV key, a Zotero call-number address or an enumerated filename
 * creates a record AT the id the file names, and that create raises the
 * section's int4 record counter to it — irreversibly. A level-2 cataloguer's
 * one-row CSV `2147483647;x` left every later counter create in the section
 * failing (integer out of range), for every user, permanently.
 *
 * THE LAW. Every import door whose explicit id is user input asks
 * `assertExplicitIdHeadroom` before the create: an id more than
 * EXPLICIT_ID_MAX_GAP above the counter is refused (`request.invalid_data`),
 * nothing is created, the counter is untouched. An id inside the headroom
 * creates as before (the control).
 *
 * Doors: CSV (`import_csv_execute.ts`, through tool_import_dedalo_csv's real
 * handler) and the mapped executor's addressed create (`import_execute.ts`
 * `createAtAddress`, the Zotero call-number door). The enumerate door is
 * `tool_import_files_bounds_native`. Records in test3, swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { INT4_MAX } from '../../src/core/concepts/section_id.ts';
import { currentCounterFloor, EXPLICIT_ID_MAX_GAP } from '../../src/core/db/explicit_id_guard.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { importMappedRecords, type MappedRecord } from '../../src/core/tools/import_execute.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { mustGet } from '../helpers/assert.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
/** component_input_text, translatable — any writable column. */
const TEXT = 'test52';
/** This gate's own CSV import dir under the (marked) suite media root. */
const USER = 987681;
const ADDRESS_DOOR = 'tool_import_zotero.import_files';

const dir = resolve(config.media.rootPath ?? '', 'import/files', String(USER));
const created: number[] = [];
const bulkProcessIds: number[] = [];
let root: Principal;

async function importCsv(csv: string): Promise<ImportFileReport> {
	const file = 'headroom_gate.csv';
	writeFileSync(resolve(dir, file), csv);
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: root,
		userId: USER,
		background: false,
		options: {
			files: [
				{
					file,
					section_tipo: SECTION,
					bulk_process_label: file,
					ar_columns_map: [
						{ tipo: 'section_id', model: 'section_id' },
						{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
					],
				},
			],
		},
	});
	const report = (res.data as { files: ImportFileReport[] }).files[0] as ImportFileReport;
	if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
	return report;
}

async function importAddressed(sectionId: number) {
	const record: MappedRecord = {
		sectionId: null,
		address: { sectionId },
		fields: [{ component_tipo: TEXT, values: ['addressed'] }],
	} as unknown as MappedRecord;
	const report = await importMappedRecords([record], SECTION, root, {
		bulkLabel: 'RCX-079 headroom gate',
		addressDoor: ADDRESS_DOOR,
	});
	if (report.bulkProcessId !== null) bulkProcessIds.push(report.bulkProcessId);
	return report;
}

beforeAll(async () => {
	await assertTestDatabase('import_explicit_id_headroom_native');
	root = await resolvePrincipal(-1);
	mkdirSync(dir, { recursive: true });
});

afterAll(async () => {
	rmSync(dir, { recursive: true, force: true });
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	for (const id of bulkProcessIds) {
		await sql.unsafe(`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = $1`, [
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
			[id],
		);
	}
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${created.join(',')}}`],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
});

describe('RCX-079: CSV import keys', () => {
	test('a key past the headroom (and INT4_MAX) creates nothing and raises nothing', async () => {
		const before = await currentCounterFloor(TABLE, SECTION);
		for (const id of [before + EXPLICIT_ID_MAX_GAP + 1, INT4_MAX]) {
			const report = await importCsv(`section_id;${TEXT}\n${id};x\n`);
			expect(report.failed.map((row) => row.section_id)).toEqual([id]);
			expect(JSON.stringify(report.failed)).toContain('would raise the record counter');
			expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
		}
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
	});

	test('control: a key inside the headroom creates the record', async () => {
		const id = (await currentCounterFloor(TABLE, SECTION)) + 1;
		created.push(id);
		const report = await importCsv(`section_id;${TEXT}\n${id};x\n`);
		expect(report.failed).toHaveLength(0);
		expect(await readMatrixRecord(TABLE, SECTION, id)).not.toBeNull();
	});
});

describe('RCX-079: a mapped import address (the Zotero call-number door)', () => {
	test('an address past the headroom is refused and raises nothing', async () => {
		const before = await currentCounterFloor(TABLE, SECTION);
		const id = before + EXPLICIT_ID_MAX_GAP + 1;
		const report = await importAddressed(id);
		expect(report.createdIds).toHaveLength(0);
		expect(report.failed.map((row) => row.section_id)).toEqual([id]);
		expect(report.failed[0]?.msg).toContain('would raise the record counter');
		expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
	});

	test('control: an address inside the headroom creates the record', async () => {
		const id = (await currentCounterFloor(TABLE, SECTION)) + 1;
		created.push(id);
		const report = await importAddressed(id);
		expect(report.createdIds).toEqual([id]);
	});
});
