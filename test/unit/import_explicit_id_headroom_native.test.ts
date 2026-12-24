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
 * EXPLICIT_ID_MAX_GAP above the counter is refused (`request.invalid`, public),
 * nothing is created, the counter is untouched. An id inside the headroom
 * creates as before (the control).
 *
 * Doors: CSV (`import_csv_execute.ts`, through tool_import_dedalo_csv's real
 * handler) and the mapped executor's addressed create (`import_execute.ts`
 * `createAtAddress`, the Zotero call-number door). RDA-1727: each door hands one
 * ExplicitIdRun per run, so keys chained by the gap are bounded too. The enumerate door is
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
import { type LogRecord, setLogSink } from '../../src/core/log/sink.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { importMappedRecords, type MappedRecord } from '../../src/core/tools/import_execute.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import {
	CRAWL_EDITOR_USER_ID,
	installCrawlPersonaFixture,
	removeCrawlPersonaFixture,
} from '../helpers/crawl_persona_fixture.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
/** component_input_text, translatable — any writable column. */
const TEXT = 'test52';
/** This gate's own CSV import dir under the (marked) suite media root. */
const USER = 987681;
const FILES = ['headroom_gate.csv', 'headroom_gate_2.csv'] as const;
const ADDRESS_DOOR = 'tool_import_zotero.import_files';

const SLOW = 120_000;
const dirOf = (userId: number) =>
	resolve(config.media.rootPath ?? '', 'import/files', String(userId));
const dir = dirOf(USER);
/** Every id a leg TRIES (refusals included): a regression that creates is swept and seen. */
const created: number[] = [];
const bulkProcessIds: number[] = [];
let root: Principal;
let editor: Principal;

async function importCsv(
	csv: string,
	as: { principal: Principal; userId: number } = { principal: root, userId: USER },
	extra: Record<string, unknown> = {},
): Promise<ImportFileReport> {
	return (await importCsvBatch([csv], as, extra))[0] as ImportFileReport;
}

/** One request naming one staged file per csv text. */
async function importCsvBatch(
	csvs: readonly string[],
	as: { principal: Principal; userId: number },
	extra: Record<string, unknown> = {},
): Promise<ImportFileReport[]> {
	mkdirSync(dirOf(as.userId), { recursive: true });
	const names = csvs.map((_, index) => FILES[index] as string);
	for (const [index, csv] of csvs.entries()) {
		writeFileSync(resolve(dirOf(as.userId), names[index] as string), csv);
	}
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: as.principal,
		userId: as.userId,
		background: false,
		options: {
			...extra,
			files: names.map((file) => ({
				file,
				section_tipo: SECTION,
				bulk_process_label: file,
				ar_columns_map: [
					{ tipo: 'section_id', model: 'section_id' },
					{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
				],
			})),
		},
	});
	const reports = (res.data as { files: ImportFileReport[] }).files;
	for (const report of reports) {
		if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
	}
	return reports;
}

async function importAddressed(
	sectionId: number,
	principal: Principal = root,
	confirmLargeRaise?: unknown,
	/** A door-set address claim (never honoured: the run's judgement overwrites it). */
	addressClaimsConfirmed?: true,
) {
	const record: MappedRecord = {
		sectionId: null,
		address:
			addressClaimsConfirmed === true ? { sectionId, largeRaiseConfirmed: true } : { sectionId },
		fields: [{ component_tipo: TEXT, values: ['addressed'] }],
	} as unknown as MappedRecord;
	const report = await importMappedRecords([record], SECTION, principal, {
		bulkLabel: 'RCX-079 headroom gate',
		addressDoor: ADDRESS_DOOR,
		confirmLargeRaise,
	});
	if (report.bulkProcessId !== null) bulkProcessIds.push(report.bulkProcessId);
	return report;
}

beforeAll(async () => {
	await assertTestDatabase('import_explicit_id_headroom_native');
	await installCrawlPersonaFixture();
	root = await resolvePrincipal(-1);
	editor = await resolvePrincipal(CRAWL_EDITOR_USER_ID);
	mkdirSync(dir, { recursive: true });
}, SLOW);

afterAll(async () => {
	rmSync(dir, { recursive: true, force: true });
	for (const file of FILES) rmSync(resolve(dirOf(CRAWL_EDITOR_USER_ID), file), { force: true });
	await removeCrawlPersonaFixture();
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepBulkRuns(bulkProcessIds);
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${created.join(',')}}`],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
});

/**
 * A failed row refused by the headroom law (P2-23): the row's fixed `msg`, and a REPORT
 * ISSUE under the PUBLIC refusal code whose sentence names the id and the bound only —
 * the door, the current counter and the gap are the server log's
 * (WC-2026-12-20-import-refusals-public).
 */
/**
 * What the server LOG said while `run` ran (the record lines, through the sink seam): the
 * refusing DOOR is named there, never on the report (P2-23).
 */
async function loggedDuring<T>(run: () => Promise<T>): Promise<{ value: T; log: string }> {
	const lines: string[] = [];
	const restore = setLogSink((previous) => (record: LogRecord) => {
		if (record.kind !== 'event') return previous(record);
		// the line, and the error it carries (text format prints its message + stack apart)
		lines.push(record.line);
		if (record.error instanceof Error) lines.push(record.error.message);
	});
	try {
		return { value: await run(), log: lines.join('\n') };
	} finally {
		restore();
	}
}

function expectHeadroomRefusal(row: unknown): void {
	const error = (row as { error?: { code?: string; message?: string; request_id?: unknown } })
		?.error;
	expect(error?.code).toBe('request.invalid');
	expect(error?.message).toContain('would raise the record counter');
	expect(error?.message).toContain(`by more than ${EXPLICIT_ID_MAX_GAP}`);
	expect(error?.message).not.toContain(' from ');
	expect(error?.request_id).toBeString();
}

describe('RCX-079: CSV import keys', () => {
	test('a key past the headroom (and INT4_MAX) creates nothing and raises nothing', async () => {
		const before = await currentCounterFloor(TABLE, SECTION);
		for (const id of [before + EXPLICIT_ID_MAX_GAP + 1, INT4_MAX]) {
			// Registered BEFORE the try: a regression that creates is swept (a raised
			// counter cannot be undone — a red run here needs `bun run test:db:setup`).
			created.push(id);
			const { value: report, log } = await loggedDuring(() =>
				importCsv(`section_id;${TEXT}\n${id};x\n`),
			);
			expect(report.failed.map((row) => row.section_id)).toEqual([id]);
			expectHeadroomRefusal(report.failed[0]);
			// the refusal names THIS door in the server log (the census ties the door to
			// this gate); the report carries the public sentence only
			expect(log).toContain('import_csv.create: section_id');
			expect(JSON.stringify(report.failed)).not.toContain('import_csv.create');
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
		created.push(id);
		const { value: report, log } = await loggedDuring(() => importAddressed(id));
		expect(report.createdIds).toHaveLength(0);
		expect(report.failed.map((row) => row.section_id)).toEqual([id]);
		expectHeadroomRefusal(report.failed[0]);
		// the door is the LOG's (P2-23)
		expect(log).toContain('import_execute.address: section_id');
		expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
	});

	test("a DOOR's own largeRaiseConfirmed on the address never counts: overwritten by the run's judgement", async () => {
		// review fold 17be5efb3e..79bfb54068 #4: the mapped record arrives claiming the
		// raise confirmed, with no confirmation on the run — refused, nothing raised.
		const before = await currentCounterFloor(TABLE, SECTION);
		const id = before + EXPLICIT_ID_MAX_GAP + 1;
		created.push(id);
		for (const principal of [editor, root]) {
			const report = await importAddressed(id, principal, undefined, true);
			expect(report.createdIds).toHaveLength(0);
			expectHeadroomRefusal(report.failed[0]);
		}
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

describe('RDA-1727: the gap bounds the whole run, not each row', () => {
	const asEditor = () => ({ principal: editor, userId: CRAWL_EDITOR_USER_ID });
	/** `count` keys, each EXPLICIT_ID_MAX_GAP above the one before, registered for the sweep. */
	async function chainedKeys(count: number): Promise<number[]> {
		const start = await currentCounterFloor(TABLE, SECTION);
		const ids = Array.from({ length: count }, (_, k) => start + (k + 1) * EXPLICIT_ID_MAX_GAP);
		created.push(...ids);
		return ids;
	}
	const csvOf = (ids: readonly number[]) =>
		`section_id;${TEXT}\n${ids.map((id) => `${id};x\n`).join('')}`;

	test('CSV, as an editor: the second chained key is refused, the counter stays at the first', async () => {
		const ids = await chainedKeys(3);
		const report = await importCsv(csvOf(ids), asEditor());
		expect(report.created).toEqual(ids.slice(0, 1));
		expect(report.failed.map((row) => row.section_id)).toEqual(ids.slice(1));
		for (const row of report.failed) expectHeadroomRefusal(row);
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(ids[0] as number);
	});

	test('CSV: two files of one request share the bound', async () => {
		const ids = await chainedKeys(2);
		const reports = await importCsvBatch(
			ids.map((id) => csvOf([id])),
			asEditor(),
		);
		expect(reports.map((report) => report.created)).toEqual([ids.slice(0, 1), []]);
		expectHeadroomRefusal(reports[1]?.failed[0]);
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(ids[0] as number);
	});

	test('addresses of one mapped run: the second chained one is refused', async () => {
		const ids = await chainedKeys(2);
		const records = ids.map(
			(sectionId): MappedRecord => ({
				sectionId: null,
				address: { sectionId },
				fields: [{ component_tipo: TEXT, values: ['chained'] }],
			}),
		);
		const report = await importMappedRecords(records, SECTION, editor, {
			bulkLabel: 'RDA-1727 chained addresses',
			addressDoor: ADDRESS_DOOR,
		});
		if (report.bulkProcessId !== null) bulkProcessIds.push(report.bulkProcessId);
		expect(report.createdIds).toEqual(ids.slice(0, 1));
		expectHeadroomRefusal(report.failed[0]);
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(ids[0] as number);
	});

	test('control: a global admin confirming creates every chained key', async () => {
		const ids = await chainedKeys(2);
		const report = await importCsv(csvOf(ids), undefined, { confirm_large_raise: true });
		expect(report.failed).toHaveLength(0);
		expect(report.created).toEqual(ids);
	});
});

/**
 * THE CONFIRMATION (RCX-079 review fold; large_raise_confirm.ts): `confirm_large_raise:
 * true` admits the large raise for a GLOBAL ADMIN only. A non-admin's confirmation is
 * ignored (the gap refuses, nothing created, counter untouched); no confirmation refuses.
 * The admin leg RAISES the suite section's counter by design (a counter never lowers —
 * correct behaviour, CLAUDE.md: test isolation is the database, not an id band).
 */
describe('RCX-079: a global admin may confirm a large raise; nobody else', () => {
	test('the personas are what the gate assumes', () => {
		expect(root.isGlobalAdmin).toBe(true);
		expect(editor.isGlobalAdmin).toBe(false);
	});

	test('CSV: an editor confirming is refused; a non-true value is no confirmation', async () => {
		const before = await currentCounterFloor(TABLE, SECTION);
		const id = before + EXPLICIT_ID_MAX_GAP + 1;
		created.push(id);
		const asEditor = { principal: editor, userId: CRAWL_EDITOR_USER_ID };
		const refused = await importCsv(`section_id;${TEXT}\n${id};x\n`, asEditor, {
			confirm_large_raise: true,
		});
		expectHeadroomRefusal(refused.failed[0]);
		const truthy = await importCsv(`section_id;${TEXT}\n${id};x\n`, undefined, {
			confirm_large_raise: 'true',
		});
		expectHeadroomRefusal(truthy.failed[0]);
		expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
	});

	test('CSV: a global admin confirming creates the record at the id', async () => {
		const id = (await currentCounterFloor(TABLE, SECTION)) + EXPLICIT_ID_MAX_GAP + 1;
		created.push(id);
		const report = await importCsv(`section_id;${TEXT}\n${id};x\n`, undefined, {
			confirm_large_raise: true,
		});
		expect(report.failed).toHaveLength(0);
		expect(await readMatrixRecord(TABLE, SECTION, id)).not.toBeNull();
	});

	test('address: an editor confirming is refused; a global admin confirming creates', async () => {
		const before = await currentCounterFloor(TABLE, SECTION);
		const id = before + EXPLICIT_ID_MAX_GAP + 1;
		created.push(id);
		const refused = await importAddressed(id, editor, true);
		expect(refused.createdIds).toHaveLength(0);
		expectHeadroomRefusal(refused.failed[0]);
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
		const admitted = await importAddressed(id, root, true);
		expect(admitted.createdIds).toEqual([id]);
	});
});
