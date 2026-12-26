/**
 * CSV import EXECUTOR gate (src/core/tools/import_csv_execute.ts) — the write half,
 * driven through the tool's real `import_files` handler against the REAL DB on a
 * SCRATCH record (created and removed here; the canonical test3 playground is
 * never touched).
 *
 * These are the behaviours the planner/conform tests CANNOT see, because they only
 * exist once something is actually written:
 *
 *  1. METADATA COLUMNS. created_date/modified_date (dd199/dd201) and
 *     created_by_user/modified_by_user (dd200/dd197) need a DUAL write — the audit
 *     component AND the record's own `data`-column metadata — with the record's
 *     modified stamp SUPPRESSED for that row. Miss the suppression and the save
 *     that carries the imported timestamp overwrites it with "now, by the importer"
 *     one column later.
 *  2. WARNINGS. The one warning the engine produces: a lang that resolves but is
 *     not a project language. It must be IMPORTED and flagged — not rejected.
 *  3. PREFLIGHT. validate_import must catch a bad column map and write NOTHING.
 *  4. APPEND MODE (plan §5). A column in `import_mode: 'append'` ADDS to the
 *     stored items; a duplicate is skipped and reported; an empty cell is a
 *     no-op; an appended main's legacy frames are re-paired to the FINAL item
 *     id (no match fails the row); a replace slot that names or STORES frames
 *     of an append main fails the row (an unrelated one imports); a replace
 *     envelope whose frames name an append main fails the row.
 *  5. A REPLACE row's legacy envelope frames keep the imported dd201 stamp.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { DATAFRAME_RELATION_TYPE, isDataframeEntry } from '../../src/core/concepts/subdatum.ts';
import { raiseSectionCounterTo } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ddDateToSeconds } from '../../src/core/media/file_date.ts';
import { getLangSectionIdByCode } from '../../src/core/relations/select_lang.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { login } from '../../src/core/security/auth.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { planCsvImport } from '../../src/core/tools/import_csv.ts';
import { conformImportData } from '../../src/core/tools/import_data.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { expectQueryBudget } from '../helpers/query_budget.ts';

const SECTION = 'test3';
const USER = 987670;
const ID = 900700; // far outside the canonical test3 ids
const DF_ID = 914000; // the dataframe gate's own scratch record
const APPEND_ID = 914100; // the append-mode gate's own scratch record
const APPEND_FRAME_ID = 914110; // the append frame-remap gate's own scratch record
const MIXED_ID = 914120; // the mixed-mode envelope gate's own scratch record
const STAMP_ID = 914200; // the envelope-frames-keep-the-stamp gate's own scratch record
const BAD_SLOT_ID = 914210; // the non-dataframe-slot warning gate's own scratch record
const STAMPS_ID = 914220; // the four-stamp round-trip gate's own scratch record
const ZOTERO_FREE_ID = 914230; // the Zotero-limit scope gate: a record the CSV creates, then holds a code
const ZOTERO_KEYLESS_ID = 914231; // …and one that holds none
const LIMIT_BEFORE_ID = 914232; // the int4-limit row skip: the row written BEFORE the over-limit row
const LIMIT_AFTER_ID = 914233; // …and the one written AFTER it
const CELL_BEFORE_ID = 914240; // the in-cell id-range gate: the row before the offending one
const CELL_OFFENDER_ID = 914241; // …the row whose portal + iri cells carry an id above int4
const CELL_AFTER_ID = 914242; // …and the row after it
const FOREIGN_MAIN_ID = 914250; // RCZ-131: a replace envelope whose frames name ANOTHER main
const PREFLIGHT_FREE_ID = 914260; // the preflight gate: an id no test creates
const PREFLIGHT_STORED_ID = 914261; // …and a record it must leave as it is
const IRI = 'test140';
/** A component_portal of test3 (→ test3): an APPEND main distinct from TEXT. */
const PORTAL = 'test80';
/** A component_dataframe of the test3 family (parent test45). */
const DATAFRAME = 'test60';
const CSV = 'execute_gate.csv';
const dir = resolve(config.media.rootPath ?? '', 'import/files', String(USER));

/** Audit tipos (concepts/section.ts AUDIT_TIPOS). */
const CREATED_DATE = 'dd199';
const MODIFIED_DATE = 'dd201';
const CREATED_BY = 'dd200';
const MODIFIED_BY = 'dd197';
const SELECT_LANG = 'test89';
const TEXT = 'test52';

const bulkProcessIds: number[] = [];

/** Every record id this file writes. */
const scratchIds = (): number[] => [
	ID,
	DF_ID,
	APPEND_ID,
	APPEND_FRAME_ID,
	MIXED_ID,
	STAMP_ID,
	BAD_SLOT_ID,
	STAMPS_ID,
	ZOTERO_FREE_ID,
	ZOTERO_KEYLESS_ID,
	LIMIT_BEFORE_ID,
	LIMIT_AFTER_ID,
	CELL_BEFORE_ID,
	CELL_OFFENDER_ID,
	CELL_AFTER_ID,
	FOREIGN_MAIN_ID,
	PREFLIGHT_FREE_ID,
	PREFLIGHT_STORED_ID,
];

beforeAll(async () => {
	mkdirSync(dir, { recursive: true });
	// The ids below sit more than the import's headroom (RCX-079) above a fresh counter:
	// raised here, never left to whichever file ran before.
	await raiseSectionCounterTo('matrix_test', SECTION, Math.max(...scratchIds()));
});

afterAll(async () => {
	rmSync(dir, { recursive: true, force: true });
	for (const id of scratchIds()) {
		await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = $2', [
			SECTION,
			id,
		]);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
	}
	await sweepBulkRuns(bulkProcessIds);
});

/**
 * A row refused and rolled back: the FIXED msg, and the refusal's own public
 * sentence in its report issue (WC-2026-12-20-import-refusals-public, P2-23).
 */
function expectRowRefusal(issue: ImportFileReport['failed'][number] | undefined, said: string) {
	expect(issue).toMatchObject({
		msg: 'IGNORED: the row was rolled back',
		error: { code: 'request.invalid', message: expect.stringContaining(said) },
	});
}

/** Run the tool's real import_files over a CSV written for this test. */
async function importCsv(
	csv: string,
	columnsMap: Record<string, unknown>[],
	sectionTipo = SECTION,
): Promise<ImportFileReport> {
	writeFileSync(resolve(dir, CSV), csv);
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded!.module.apiActions.import_files, 'import_files').handler({
		principal: await resolvePrincipal(-1),
		userId: USER,
		background: false,
		options: {
			time_machine_save: true,
			files: [
				{
					file: CSV,
					section_tipo: sectionTipo,
					bulk_process_label: 'execute gate',
					ar_columns_map: columnsMap,
				},
			],
		},
	});
	const report = (res.data as { files: ImportFileReport[] }).files[0] as ImportFileReport;
	if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
	return report;
}

const KEY_COLUMN = { tipo: 'section_id', model: 'section_id' };

describe('accounts migrated from another installation by CSV', () => {
	const PASSWORD = 'dd133';
	const MIGRATED = 'Migrated-Passw0rd-7!';

	async function storedPassword(): Promise<string | undefined> {
		const rows = (await sql.unsafe(
			"SELECT string->$1->0->>'value' AS v FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $2",
			[PASSWORD, ACL_NON_ADMIN_USER_ID],
		)) as { v: string }[];
		return rows[0]?.v;
	}
	const importPassword = (value: string) =>
		importCsv(
			`section_id;${PASSWORD}\n${ACL_NON_ADMIN_USER_ID};${value}\n`,
			[
				KEY_COLUMN,
				{ tipo: PASSWORD, model: 'component_password', checked: true, map_to: PASSWORD },
			],
			'dd128',
		);

	beforeAll(async () => {
		await installAclIdentityFixture();
	});
	afterAll(async () => {
		await removeAclIdentityFixture();
	});

	test('a hash at the server parameters is stored verbatim and the person logs in with it', async () => {
		const hash = await Bun.password.hash(MIGRATED, ARGON2_OPTIONS);
		const report = await importPassword(hash);
		expect(report.failed).toEqual([]);
		expect(await storedPassword()).toBe(hash);
		const session = await login('zzacl_reader', MIGRATED, '198.51.100.64');
		expect(session.ok).toBe(true);
	});

	test('a hash at other parameters and a weak plaintext fail their row; nothing is stored', async () => {
		const before = await storedPassword();
		const foreign = await Bun.password.hash(MIGRATED, { ...ARGON2_OPTIONS, timeCost: 4 });
		for (const refused of [foreign, 'abc']) {
			const report = await importPassword(refused);
			expect(report.failed.length).toBe(1);
			expect(await storedPassword()).toBe(before);
		}
	});
});

describe('metadata columns get the dual write, with the modified stamp suppressed', () => {
	test('an imported created_date lands in BOTH the component and the record metadata', async () => {
		const report = await importCsv(
			`section_id;${CREATED_DATE}_dmy;${MODIFIED_DATE}_dmy;${TEXT}\n` +
				`${ID};21-05-1998;03-04-2001;a record with history\n`,
			[
				KEY_COLUMN,
				{
					tipo: `${CREATED_DATE}_dmy`,
					model: 'component_date',
					checked: true,
					map_to: CREATED_DATE,
				},
				{
					tipo: `${MODIFIED_DATE}_dmy`,
					model: 'component_date',
					checked: true,
					map_to: MODIFIED_DATE,
				},
				{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
			],
		);
		expect(report.failed).toEqual([]);
		expect(report.created).toEqual([ID]);

		const rows = (await sql.unsafe(
			`SELECT date -> '${CREATED_DATE}' AS created_component,
			        date -> '${MODIFIED_DATE}' AS modified_component,
			        data ->> 'created_date'   AS created_metadata
			   FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, ID],
		)) as {
			created_component: { start?: Record<string, number> }[];
			modified_component: { start?: Record<string, number> }[];
			created_metadata: string | null;
		}[];
		const row = rows[0];

		// 1. the audit COMPONENT carries the imported date (the edit view reads this).
		// The PERSISTED shape also carries the virtual-calendar sort key: PHP
		// component_date::save() runs add_time() on every non-empty item and the TS
		// twin does the same (save_component.ts → addTimeToDateItem), so a stored
		// date WITHOUT `time` is the bug — it cannot be ordered or range-searched.
		expect(row?.created_component?.[0]?.start).toEqual({
			day: 21,
			month: 5,
			year: 1998,
			time: ddDateToSeconds({ day: 21, month: 5, year: 1998 }),
		});

		// 2. the record's own `data` METADATA carries it too (list views read THIS).
		// Writing only the component leaves a record whose edit view says 1998 while
		// every list says "created today".
		expect(row?.created_metadata).toContain('1998-05-21');

		// 3. THE SUPPRESSION: the imported modified_date survived. Every other column
		// of this row was saved AFTER it; without skipModifiedStamp each of those
		// saves re-stamps dd201 with "now", silently destroying the value we imported.
		expect(row?.modified_component?.[0]?.start).toEqual({
			day: 3,
			month: 4,
			year: 2001,
			time: ddDateToSeconds({ day: 3, month: 4, year: 2001 }),
		});
	});
});

describe('the FOUR audit stamps round-trip (export → re-import restores who AND when)', () => {
	test('dd199/dd200/dd197/dd201 land in the components + the record metadata; nothing re-stamps them', async () => {
		// The import ACTS as -1 (importCsv's principal: executeCsvImport stamps
		// createSectionRecord + every save with principal.userId; ctx.userId=USER
		// only names the staging dir). The file says the record was created AND
		// modified by STAMPED_USER, a different dd128 id, so every WHO assertion
		// below tells an imported stamp from the importer's own (-1): a dropped
		// dual write or a re-stamp would leave -1 and go red.
		const STAMPED_USER = USER;
		expect(STAMPED_USER).not.toBe((await resolvePrincipal(-1)).userId);
		const locator = (tipo: string): string =>
			`"[{""type"":""dd151"",""section_id"":${STAMPED_USER},""section_tipo"":""dd128"",""from_component_tipo"":""${tipo}""}]"`;
		const report = await importCsv(
			`section_id;${CREATED_DATE}_dmy;${CREATED_BY};${MODIFIED_BY};${MODIFIED_DATE}_dmy;${TEXT}\n` +
				`${STAMPS_ID};21-05-1998;${locator(CREATED_BY)};${locator(MODIFIED_BY)};03-04-2001;stamped\n`,
			[
				KEY_COLUMN,
				{
					tipo: `${CREATED_DATE}_dmy`,
					model: 'component_date',
					checked: true,
					map_to: CREATED_DATE,
				},
				{ tipo: CREATED_BY, model: 'component_select', checked: true, map_to: CREATED_BY },
				{ tipo: MODIFIED_BY, model: 'component_select', checked: true, map_to: MODIFIED_BY },
				{
					tipo: `${MODIFIED_DATE}_dmy`,
					model: 'component_date',
					checked: true,
					map_to: MODIFIED_DATE,
				},
				// A column saved AFTER the modified pair: without the suppression it
				// re-stamps dd197/dd201 with "now, by USER".
				{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
			],
		);
		expect(report.failed).toEqual([]);
		expect(report.created).toEqual([STAMPS_ID]);

		const rows = (await sql.unsafe(
			`SELECT relation -> '${CREATED_BY}' AS created_by,
			        relation -> '${MODIFIED_BY}' AS modified_by,
			        date -> '${CREATED_DATE}' AS created_date,
			        date -> '${MODIFIED_DATE}' AS modified_date,
			        (data ->> 'created_by_user_id')::int AS created_by_metadata,
			        data ->> 'created_date' AS created_date_metadata
			   FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, STAMPS_ID],
		)) as {
			created_by: { section_id?: number | string; section_tipo?: string }[] | null;
			modified_by: { section_id?: number | string; section_tipo?: string }[] | null;
			created_date: { start?: Record<string, number> }[] | null;
			modified_date: { start?: Record<string, number> }[] | null;
			created_by_metadata: number | null;
			created_date_metadata: string | null;
		}[];
		const row = rows[0];
		const userOf = (items: { section_id?: number | string }[] | null | undefined): number[] =>
			(items ?? []).map((item) => Number(item.section_id));

		// WHO: both user components hold exactly the imported user, never the importer.
		expect(userOf(row?.created_by)).toEqual([STAMPED_USER]);
		expect(userOf(row?.modified_by)).toEqual([STAMPED_USER]);
		// The created_by `data` twin (list views read it) follows the component.
		// (The modified pair has NO `data` twin — record_metadata.ts: the modified
		// stamps live only in the relation/date columns asserted here.)
		expect(row?.created_by_metadata).toBe(STAMPED_USER);
		// WHEN: both dates are the imported ones.
		expect(row?.created_date?.[0]?.start).toMatchObject({ day: 21, month: 5, year: 1998 });
		expect(row?.created_date_metadata).toContain('1998-05-21');
		expect(row?.modified_date?.[0]?.start).toMatchObject({ day: 3, month: 4, year: 2001 });
	});
});

describe('imported dataframe frames carry the ENGINE marker (D19)', () => {
	test('a frame written by import satisfies isDataframeEntry (type dd490)', async () => {
		// D19, FIXED 2026-08-09: writeDataframeFrames stamped the literal
		// 'dataframe' from a module-local constant, overwriting even a correct
		// dd490 the engine's OWN export had produced. No reader recognises it:
		// isDataframeEntry/dataframeEntriesEqual test dd490, so the frame was
		// invisible in the widget and undeletable through the UI — and WORSE, the
		// `type !== 'dd490'` filters in save_component's observer diff and
		// delete_record's cascade read it as a REAL portal edge.
		const envelope = JSON.stringify({
			dedalo_data: {
				dato: ['a main value with a frame'],
				dataframe: [
					{
						// the framed target locator (never the host record itself) + the
						// engine's OWN export shape: a CORRECT dd490 the importer used to
						// downgrade on a plain export → import round trip.
						section_tipo: SECTION,
						section_id: String(DF_ID + 1),
						from_component_tipo: DATAFRAME,
						id_key: 1,
						type: 'dd490',
					},
				],
			},
		});
		// CSV-quote the cell: the reader strips bare double quotes otherwise.
		const cell = `"${envelope.replace(/"/g, '""')}"`;
		const report = await importCsv(`section_id;${TEXT}\n${DF_ID};${cell}\n`, [
			KEY_COLUMN,
			{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
		]);
		expect(report.failed).toEqual([]);
		expect(report.created).toEqual([DF_ID]);

		const rows = (await sql.unsafe(
			`SELECT relation -> '${DATAFRAME}' AS frames
			   FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, DF_ID],
		)) as { frames: Record<string, unknown>[] | null }[];
		const frames = rows[0]?.frames ?? [];
		expect(frames.length).toBe(1);
		// the REAL reader, not a string compare on the column
		expect(isDataframeEntry(frames[0])).toBe(true);
		expect(frames[0]).toMatchObject({
			type: DATAFRAME_RELATION_TYPE,
			from_component_tipo: DATAFRAME,
			section_tipo: SECTION,
			// int-canonical stored address (WC-2026-08-10-section-id-int-canonical)
			section_id: DF_ID + 1,
			id_key: 1,
			main_component_tipo: TEXT,
		});
	});
});

describe('legacy envelope frames honour the imported modified stamp (replace mode)', () => {
	test('a row carrying dd201 + an envelope with frames keeps the imported dd201', async () => {
		const envelope = JSON.stringify({
			dedalo_data: {
				data: [{ id: 1, value: 'framed, stamped' }],
				dataframe: [
					{
						section_tipo: SECTION,
						section_id: 2,
						from_component_tipo: DATAFRAME,
						id_key: 1,
						type: 'dd490',
					},
				],
			},
		});
		const cell = `"${envelope.replace(/"/g, '""')}"`;
		// dd201 FIRST: the frames (pass 2) are saved after it — the save that used
		// to re-stamp it with "now, by the importer".
		const report = await importCsv(
			`section_id;${MODIFIED_DATE}_dmy;${TEXT}\n${STAMP_ID};03-04-2001;${cell}\n`,
			[
				KEY_COLUMN,
				{
					tipo: `${MODIFIED_DATE}_dmy`,
					model: 'component_date',
					checked: true,
					map_to: MODIFIED_DATE,
				},
				{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
			],
		);
		expect(report.failed).toEqual([]);
		const rows = (await sql.unsafe(
			`SELECT date -> '${MODIFIED_DATE}' AS modified, relation -> '${DATAFRAME}' AS frames
			   FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, STAMP_ID],
		)) as { modified: { start?: Record<string, number> }[]; frames: unknown[] | null }[];
		// the frame WAS written (so its save ran) …
		expect(rows[0]?.frames).toHaveLength(1);
		// … and did not overwrite the imported stamp
		expect(rows[0]?.modified?.[0]?.start).toEqual({
			day: 3,
			month: 4,
			year: 2001,
			time: ddDateToSeconds({ day: 3, month: 4, year: 2001 }),
		});
	});
});

describe('a REPLACE envelope replaces the frames of the mains IT NAMES, per slot (RCZ-131)', () => {
	/** test3's other non-translatable input_text: a second main sharing the slot. */
	const OTHER_MAIN = 'test162';
	const frame = (main: string, sectionId: number) => ({
		section_tipo: SECTION,
		section_id: sectionId,
		from_component_tipo: DATAFRAME,
		id_key: 1,
		type: 'dd490',
		main_component_tipo: main,
	});
	const envelopeCell = (value: string, frames: unknown[]) =>
		`"${JSON.stringify({ dedalo_data: { data: [{ id: 1, value }], dataframe: frames } }).replace(/"/g, '""')}"`;
	const storedFrames = async () =>
		(
			(await sql.unsafe(
				`SELECT relation -> '${DATAFRAME}' AS frames FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, FOREIGN_MAIN_ID],
			)) as { frames: { main_component_tipo: string; section_id: number }[] | null }[]
		)[0]?.frames ?? [];

	test("the carrying column's own frames survive; the named main's are replaced, not duplicated", async () => {
		// Stored: one frame of TEXT (→ 2) and one of OTHER_MAIN (→ 3), each by its own column.
		const seeded = await importCsv(
			`section_id;${TEXT};${OTHER_MAIN}\n${FOREIGN_MAIN_ID};${envelopeCell('a', [frame(TEXT, 2)])};${envelopeCell('b', [frame(OTHER_MAIN, 3)])}\n`,
			[
				KEY_COLUMN,
				{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
				{ tipo: OTHER_MAIN, model: 'component_input_text', checked: true, map_to: OTHER_MAIN },
			],
		);
		expect(seeded.failed).toEqual([]);
		const pairs = (frames: { main_component_tipo: string; section_id: number }[]) =>
			frames.map((f) => `${f.main_component_tipo}:${f.section_id}`).sort();
		expect(pairs(await storedFrames())).toEqual([`${OTHER_MAIN}:3`, `${TEXT}:2`]);

		// TEXT column, REPLACE, whose envelope's frames name OTHER_MAIN (→ 4) only.
		const report = await importCsv(
			`section_id;${TEXT}\n${FOREIGN_MAIN_ID};${envelopeCell('a2', [frame(OTHER_MAIN, 4)])}\n`,
			[KEY_COLUMN, { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT }],
		);
		expect(report.failed).toEqual([]);
		// TEXT's frame is kept (the file names none of TEXT's); OTHER_MAIN's is REPLACED.
		expect(pairs(await storedFrames())).toEqual([`${OTHER_MAIN}:4`, `${TEXT}:2`]);
	});
});

describe('legacy envelope frames aimed at a NON-dataframe slot (replace mode)', () => {
	test("two frames in one bad slot: ONE IGNORED warning, data = the slot's normalised frames", async () => {
		const frame = (idKey: number) => ({
			section_tipo: SECTION,
			section_id: 2,
			from_component_tipo: PORTAL, // a component_portal, not a component_dataframe
			id_key: String(idKey),
		});
		const envelope = JSON.stringify({
			dedalo_data: { data: [{ id: 1, value: 'bad slot' }], dataframe: [frame(1), frame(2)] },
		});
		const report = await importCsv(
			`section_id;${TEXT}\n${BAD_SLOT_ID};"${envelope.replace(/"/g, '""')}"\n`,
			[KEY_COLUMN, { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT }],
		);
		expect(report.failed).toEqual([]);
		const ignored = report.warnings.filter((w) =>
			String(w.msg).includes('which is not a component_dataframe'),
		);
		expect(ignored).toHaveLength(1);
		expect(ignored[0]?.component_tipo).toBe(PORTAL);
		const data = ignored[0]?.data as Record<string, unknown>[];
		expect(data).toHaveLength(2);
		for (const [index, entry] of data.entries()) {
			expect(entry).toMatchObject({
				type: DATAFRAME_RELATION_TYPE,
				id_key: index + 1,
				main_component_tipo: TEXT,
			});
		}
	});
});

describe('the warnings channel (imported, but flagged)', () => {
	test('a lang outside the project languages is IMPORTED and warned about', async () => {
		// lg-vtvn resolves to a real lg1 record but is not in DEDALO_PROJECTS_DEFAULT_LANGS.
		const outsider = 'lg-vtvn';
		expect(config.menu.projectsDefaultLangs).not.toContain(outsider);

		const report = await importCsv(`section_id;${SELECT_LANG}\n${ID};${outsider}\n`, [
			KEY_COLUMN,
			{
				tipo: SELECT_LANG,
				model: 'component_select_lang',
				checked: true,
				map_to: SELECT_LANG,
			},
		]);

		// A warning is NOT a rejection: the row still imported.
		expect(report.failed).toEqual([]);
		expect(report.warnings).toHaveLength(1);
		expect(report.warnings[0]?.msg).toContain('not be accessible until the project languages');
		expect(report.warnings[0]?.component_tipo).toBe(SELECT_LANG);
		expect(report.warnings[0]?.row).toBe(2); // the header is row 1

		// …and the data really is on the record.
		const rows = (await sql.unsafe(
			`SELECT relation -> '${SELECT_LANG}' AS langs
			   FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, ID],
		)) as { langs: { section_tipo?: string }[] }[];
		expect(rows[0]?.langs?.[0]?.section_tipo).toBe('lg1');
	});
});

describe('a bare section_id into component_select_lang imports (D20)', () => {
	test('the target section resolves, so the id is not refused as an invalid target', async () => {
		// D20, FIXED 2026-08-09: test89 declares its sqo section_tipo as the
		// SCALAR form {"value":"lg1","source":"section"}, which
		// resolveSqoSectionTipos dropped — the component resolved ZERO target
		// sections and conform refused every bare id with
		// "IGNORED: Trying to import invalid target_section_tipo" (the pure gate
		// is test/unit/request_config_source_cases.test.ts). The code form
		// ('lg-spa') always worked, which is why this went unseen.
		const report = await importCsv(`section_id;${SELECT_LANG}\n${DF_ID};17344\n`, [
			KEY_COLUMN,
			{
				tipo: SELECT_LANG,
				model: 'component_select_lang',
				checked: true,
				map_to: SELECT_LANG,
			},
		]);
		expect(report.failed).toEqual([]);
		expect(report.errors).toEqual([]);

		const rows = (await sql.unsafe(
			`SELECT relation -> '${SELECT_LANG}' AS langs
			   FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, DF_ID],
		)) as { langs: { section_tipo?: string; section_id?: number }[] | null }[];
		// int-canonical stored address (WC-2026-08-10-section-id-int-canonical)
		expect(rows[0]?.langs?.[0]).toMatchObject({ section_tipo: 'lg1', section_id: 17344 });
	});

	/** One select_lang cell, conformed. */
	function conformLangs(cell: string) {
		return conformImportData({
			model: 'component_select_lang',
			importValue: cell,
			columnName: SELECT_LANG,
			sectionTipo: SECTION,
			sectionId: DF_ID,
			componentTipo: SELECT_LANG,
		});
	}

	test('RDA-759: a code repeated in a cell is one link and one read, in the order of the cell', async () => {
		const { result: conform } = await expectQueryBudget(
			'a cell of 1000 repeated codes',
			{ ceiling: 10, corpus: 1000 }, // the languages in one statement; the rest is cold ontology
			() => conformLangs('lg-spa,lg-eng,'.repeat(500)),
		);
		expect(conform.errors).toEqual([]);
		const ids = (conform.result as { section_id: number }[]).map((item) => item.section_id);
		expect(ids).toEqual([
			await getLangSectionIdByCode('lg-spa'),
			await getLangSectionIdByCode('lg-eng'),
		] as number[]);
		const unknown = await conformLangs('lg-spa,lg-zznone');
		expect(unknown.errors[0]?.msg).toContain('lg-zznone');
	});

	test('RDA-777: the JSON form without the prefix is the same language — no false warning', async () => {
		const [projectLang] = config.menu.projectsDefaultLangs;
		const conform = await conformLangs(JSON.stringify([String(projectLang).slice(3)]));
		expect(conform.errors).toEqual([]);
		expect(conform.warnings).toEqual([]);
		expect(conform.result).toHaveLength(1);
	});
});

describe('validate_import (preflight) — catches the map BEFORE anything is written', () => {
	/** Run the tool's real validate_import over `csv`; the one file's report. */
	async function preflight(
		csv: string,
		columnsMap: Record<string, unknown>[],
	): Promise<Record<string, unknown>> {
		writeFileSync(resolve(dir, CSV), csv);
		const loaded = await getLoadedTool('tool_import_dedalo_csv');
		const res = await mustGet(loaded!.module.apiActions.validate_import, 'validate_import').handler(
			{
				principal: await resolvePrincipal(-1),
				userId: USER,
				background: false,
				options: { files: [{ file: CSV, section_tipo: SECTION, ar_columns_map: columnsMap }] },
			},
		);
		return (res.data as { files: Record<string, unknown>[] }).files[0] as Record<string, unknown>;
	}

	/** All a write could leave of these records: the whole rows, their time machine, the counter. */
	async function stored(...ids: number[]) {
		const params = [SECTION, ids[0], ids[1] ?? ids[0]];
		const rows = await sql.unsafe(
			`SELECT to_jsonb(m)::text AS row FROM matrix_test m
			  WHERE section_tipo = $1 AND section_id IN ($2, $3) ORDER BY section_id`,
			params,
		);
		const history = await sql.unsafe(
			`SELECT count(*)::text AS n FROM matrix_time_machine
			  WHERE section_tipo = $1 AND section_id IN ($2, $3)`,
			params,
		);
		const counter = await sql.unsafe(
			'SELECT value::text AS n FROM matrix_counter WHERE tipo = $1',
			[SECTION],
		);
		return {
			rows: (rows as { row: string }[]).map(({ row }) => row),
			history: (history as { n: string }[])[0]?.n,
			counter: (counter as { n: string }[])[0]?.n,
		};
	}

	const TEXT_COLUMN = { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT };

	test('a column mapped outside the section is reported, and nothing is imported', async () => {
		const before = await stored(PREFLIGHT_FREE_ID);
		expect(before.rows).toEqual([]); // the id is free: a row here can only come from the call
		// ontology5 is a real component tipo — of a DIFFERENT section.
		const file = await preflight(`section_id;ontology5\n${PREFLIGHT_FREE_ID};not my component\n`, [
			KEY_COLUMN,
			{ tipo: 'ontology5', model: 'component_input_text', checked: true, map_to: 'ontology5' },
		]);
		expect(file.ok).toBe(false);
		expect((file.errors as string[]).join(' ')).toContain('not a component of section');
		expect(await stored(PREFLIGHT_FREE_ID)).toEqual(before);
	});

	test('a clean map + parseable values preflight OK — and still write NOTHING (RDA-1563)', async () => {
		// The one case where an accidental write would succeed: a new record and a stored one.
		const made = await importCsv(`section_id;${TEXT}\n${PREFLIGHT_STORED_ID};as stored\n`, [
			KEY_COLUMN,
			TEXT_COLUMN,
		]);
		expect(made.created).toEqual([PREFLIGHT_STORED_ID]);
		const before = await stored(PREFLIGHT_FREE_ID, PREFLIGHT_STORED_ID);
		expect(before.rows).toHaveLength(1);
		expect(before.rows[0]).toContain('as stored');

		const file = await preflight(
			`section_id;${TEXT}\n${PREFLIGHT_FREE_ID};fine\n${PREFLIGHT_STORED_ID};changed\n`,
			[KEY_COLUMN, TEXT_COLUMN],
		);
		expect(file.ok).toBe(true);
		expect(file.errors).toEqual([]);
		expect(file.failed).toEqual([]);
		expect(file.rows_total).toBe(2);
		expect(await stored(PREFLIGHT_FREE_ID, PREFLIGHT_STORED_ID)).toEqual(before);
	});
});

describe('append mode (import_mode: append)', () => {
	/** The stored input_text items of a scratch record. */
	async function storedText(sectionId: number): Promise<Record<string, unknown>[]> {
		const rows = (await sql.unsafe(
			`SELECT string -> '${TEXT}' AS items FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, sectionId],
		)) as { items: Record<string, unknown>[] | null }[];
		return rows[0]?.items ?? [];
	}

	const appendColumn = { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT };

	test('adds next to the stored value; a re-import skips + reports; an empty cell is a no-op', async () => {
		// Seed in REPLACE mode (the default).
		const seeded = await importCsv(`section_id;${TEXT}\n${APPEND_ID};alpha\n`, [
			KEY_COLUMN,
			appendColumn,
		]);
		expect(seeded.failed).toEqual([]);
		const before = await storedText(APPEND_ID);
		expect(before.map((item) => item.value)).toEqual(['alpha']);

		const appended = await importCsv(`section_id;${TEXT}\n${APPEND_ID};beta\n`, [
			KEY_COLUMN,
			{ ...appendColumn, import_mode: 'append' },
		]);
		expect(appended.failed).toEqual([]);
		expect(appended.warnings).toEqual([]);
		const after = await storedText(APPEND_ID);
		expect(after.map((item) => item.value)).toEqual(['alpha', 'beta']);
		// the stored item is kept byte-for-byte
		expect(after[0]).toEqual(mustGet(before[0], 'seeded item'));
		// the appended item got its own fresh id
		expect(after[1]?.id).not.toBe(after[0]?.id);

		// Re-importing the same file changes nothing, and says so.
		const again = await importCsv(`section_id;${TEXT}\n${APPEND_ID};beta\n`, [
			KEY_COLUMN,
			{ ...appendColumn, import_mode: 'append' },
		]);
		expect(again.failed).toEqual([]);
		expect(again.updated).toEqual([APPEND_ID]);
		expect(again.warnings).toHaveLength(1);
		expect(again.warnings[0]).toMatchObject({
			section_id: APPEND_ID,
			component_tipo: TEXT,
			msg: '1 already present, not added',
			row: 2,
		});
		expect(await storedText(APPEND_ID)).toEqual(after);

		// An empty cell NEVER clears in append mode.
		const empty = await importCsv(`section_id;${TEXT}\n${APPEND_ID};\n`, [
			KEY_COLUMN,
			{ ...appendColumn, import_mode: 'append' },
		]);
		expect(empty.failed).toEqual([]);
		expect(await storedText(APPEND_ID)).toEqual(after);
	});

	/** A {"dedalo_data":{data, dataframe}} legacy-envelope cell, CSV-quoted. */
	function legacyCell(itemId: number, value: string, idKey: number): string {
		const envelope = JSON.stringify({
			dedalo_data: {
				data: [{ id: itemId, value }],
				dataframe: [
					{
						section_tipo: SECTION,
						section_id: APPEND_FRAME_ID + 1,
						from_component_tipo: DATAFRAME,
						id_key: idKey,
						type: 'dd490',
					},
				],
			},
		});
		return `"${envelope.replace(/"/g, '""')}"`;
	}

	test('an appended main re-pairs its frames to the FINAL item id', async () => {
		// Seed a stored item so the file's id 1 is NOT the id the append gets.
		await importCsv(`section_id;${TEXT}\n${APPEND_FRAME_ID};seed\n`, [KEY_COLUMN, appendColumn]);
		const report = await importCsv(
			`section_id;${TEXT}\n${APPEND_FRAME_ID};${legacyCell(1, 'framed', 1)}\n`,
			[KEY_COLUMN, { ...appendColumn, import_mode: 'append' }],
		);
		expect(report.failed).toEqual([]);

		const items = await storedText(APPEND_FRAME_ID);
		const framed = items.find((item) => item.value === 'framed');
		expect(framed).toBeDefined();
		expect(framed?.id).not.toBe(1);

		const rows = (await sql.unsafe(
			`SELECT relation -> '${DATAFRAME}' AS frames FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, APPEND_FRAME_ID],
		)) as { frames: Record<string, unknown>[] | null }[];
		const frames = rows[0]?.frames ?? [];
		expect(frames).toHaveLength(1);
		expect(isDataframeEntry(frames[0])).toBe(true);
		expect(frames[0]).toMatchObject({ main_component_tipo: TEXT, id_key: framed?.id });
	});

	test('a frame whose item the cell does not carry FAILS the row', async () => {
		const before = await storedText(APPEND_FRAME_ID);
		const report = await importCsv(
			`section_id;${TEXT}\n${APPEND_FRAME_ID};${legacyCell(5, 'orphan-framed', 99)}\n`,
			[KEY_COLUMN, { ...appendColumn, import_mode: 'append' }],
		);
		expect(report.failed).toHaveLength(1);
		expectRowRefusal(report.failed[0], "this row's cell does not carry");
		// rolled back: the main append did not land either
		expect(await storedText(APPEND_FRAME_ID)).toEqual(before);
	});

	test('RDA-035: past the report cap the counts stay exact and a rolled-back row is still named', async () => {
		const plain = (tipo: string, model: string) => ({ tipo, model, checked: true, map_to: tipo });
		// 150 rows, each with a refused cell (the map), a warned one (the language) and a
		// written one (the code) — then one row that is rolled back whole.
		const rows = Array.from({ length: 150 }, () => `${APPEND_FRAME_ID};no-place;lg-vtvn;ok;`);
		rows.push(`${APPEND_FRAME_ID};;;;${legacyCell(5, 'orphan-framed', 99)}`);
		const report = await importCsv(
			`section_id;test100;${SELECT_LANG};test162;${TEXT}\n${rows.join('\n')}\n`,
			[
				KEY_COLUMN,
				plain('test100', 'component_geolocation'),
				plain(SELECT_LANG, 'component_select_lang'),
				plain('test162', 'component_input_text'),
				{ ...appendColumn, import_mode: 'append' },
			],
		);
		expect({ failed: report.failed_total, warned: report.warnings_total }).toEqual({
			failed: 151,
			warned: 150,
		});
		expect({ failed: report.failed.length, warned: report.warnings.length }).toEqual({
			failed: 100,
			warned: 100,
		});
		expect(report.failed.at(-1)?.row).toBe(152);
		expectRowRefusal(report.failed.at(-1), "this row's cell does not carry");
		expect(report.errors).toEqual([
			'51 more failed row issues omitted — only 100 are listed',
			'50 more row warnings omitted — only 100 are listed',
		]);
	}, 60_000);

	test('a row whose only column is an iri with an unknown label is not "updated"', async () => {
		const report = await importCsv(
			`section_id;${IRI}\n${APPEND_FRAME_ID};2000000000, https://a.test/x\n`,
			[KEY_COLUMN, { tipo: IRI, model: 'component_iri', checked: true, map_to: IRI }],
		);
		expect(report.updated).toEqual([]);
		expect(report.failed.map((line) => line.msg)).toEqual([
			expect.stringContaining('label record 2000000000 does not exist'),
			expect.stringContaining('no column of this row was written'),
		]);
	});

	test('an empty REPLACE slot that STORES frames of an APPEND main fails the row', async () => {
		// APPEND_FRAME_ID's slot holds a frame of TEXT (the re-pair test above):
		// the empty replace cell would clear it under the appended main.
		const itemsBefore = await storedText(APPEND_FRAME_ID);
		const framesBefore = await storedFrames(APPEND_FRAME_ID);
		expect(framesBefore.some((frame) => frame.main_component_tipo === TEXT)).toBe(true);
		const report = await importCsv(`section_id;${TEXT};${DATAFRAME}\n${APPEND_FRAME_ID};delta;\n`, [
			KEY_COLUMN,
			{ ...appendColumn, import_mode: 'append' },
			{ tipo: DATAFRAME, model: 'component_dataframe', checked: true, map_to: DATAFRAME },
		]);
		expect(report.failed).toHaveLength(1);
		expectRowRefusal(report.failed[0], 'REPLACE mode');
		expect(await storedText(APPEND_FRAME_ID)).toEqual(itemsBefore);
		expect(await storedFrames(APPEND_FRAME_ID)).toEqual(framesBefore);
	});

	test('an empty REPLACE slot holding no frame of the APPEND main imports cleanly', async () => {
		// APPEND_ID has no frames: a raw export's empty dataframe column beside an
		// unrelated append column is not a clash.
		expect(await storedFrames(APPEND_ID)).toEqual([]);
		const before = await storedText(APPEND_ID);
		const report = await importCsv(`section_id;${TEXT};${DATAFRAME}\n${APPEND_ID};delta;\n`, [
			KEY_COLUMN,
			{ ...appendColumn, import_mode: 'append' },
			{ tipo: DATAFRAME, model: 'component_dataframe', checked: true, map_to: DATAFRAME },
		]);
		expect(report.failed).toEqual([]);
		expect(report.updated).toEqual([APPEND_ID]);
		const after = await storedText(APPEND_ID);
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after.map((item) => item.value)).toContain('delta');
	});

	test('a REPLACE envelope whose frames name an APPEND main fails the row (no unremapped id_key)', async () => {
		// Seed a stored portal item 1, so an unremapped id_key 1 WOULD pair with it.
		const seeded = await importCsv(
			`section_id;${PORTAL}\n${MIXED_ID};${`"${JSON.stringify([{ id: 1, section_tipo: SECTION, section_id: 2 }]).replace(/"/g, '""')}"`}\n`,
			[KEY_COLUMN, { tipo: PORTAL, model: 'component_portal', checked: true, map_to: PORTAL }],
		);
		expect(seeded.failed).toEqual([]);
		const portalBefore = await storedPortal(MIXED_ID);
		const envelope = JSON.stringify({
			dedalo_data: {
				data: [{ id: 1, value: 'replace text' }],
				dataframe: [
					{
						section_tipo: SECTION,
						section_id: 4,
						from_component_tipo: DATAFRAME,
						main_component_tipo: PORTAL,
						id_key: 1,
						type: 'dd490',
					},
				],
			},
		});
		const portalCell = JSON.stringify([{ id: 1, section_tipo: SECTION, section_id: 3 }]);
		const q = (value: string): string => `"${value.replace(/"/g, '""')}"`;
		const report = await importCsv(
			`section_id;${TEXT};${PORTAL}\n${MIXED_ID};${q(envelope)};${q(portalCell)}\n`,
			[
				KEY_COLUMN,
				appendColumn,
				{
					tipo: PORTAL,
					model: 'component_portal',
					checked: true,
					map_to: PORTAL,
					import_mode: 'append',
				},
			],
		);
		expect(report.failed).toHaveLength(1);
		expectRowRefusal(report.failed[0], 'APPEND mode');
		expect(await storedPortal(MIXED_ID)).toEqual(portalBefore);
		expect(await storedFrames(MIXED_ID)).toEqual([]);
		expect(await storedText(MIXED_ID)).toEqual([]);
	});

	/** The stored frames of the DATAFRAME slot of a scratch record. */
	async function storedFrames(sectionId: number): Promise<Record<string, unknown>[]> {
		const rows = (await sql.unsafe(
			`SELECT relation -> '${DATAFRAME}' AS frames FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, sectionId],
		)) as { frames: Record<string, unknown>[] | null }[];
		return rows[0]?.frames ?? [];
	}

	/** The stored portal locators of a scratch record. */
	async function storedPortal(sectionId: number): Promise<Record<string, unknown>[]> {
		const rows = (await sql.unsafe(
			`SELECT relation -> '${PORTAL}' AS items FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, sectionId],
		)) as { items: Record<string, unknown>[] | null }[];
		return rows[0]?.items ?? [];
	}
});

describe("the Zotero import's record-number rules are ZOTERO's; the CSV section_id column has its OWN (owner rulings 2026-11-18)", () => {
	// The Zotero door refuses a call-number above int4 under its own code, adopts
	// or refuses by the record's Zotero key, and warns in envelope notices
	// (tools/tool_import_zotero/server/call_number_address.ts). NONE of that is
	// the CSV door's: its section_id column is read by `parseRecordIdCell` and
	// written as at 123d88b48d. Every assertion below is the outcome MEASURED
	// there — a limit moved into anything the two doors share turns one red.
	const TEXT_COLUMN = { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT };
	const CODE = 'test162';
	const titleOf = async (id: number): Promise<unknown[]> => {
		const rows = (await sql.unsafe(
			`SELECT string -> '${TEXT}' AS items FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, id],
		)) as { items: { value?: unknown }[] | null }[];
		return (rows[0]?.items ?? []).map((item) => item.value);
	};

	// OWNER RULING 2026-11-18 (the CSV door's own): a section_id above the
	// highest record number is THAT ROW's refusal, in its own sentence — the
	// value and the limit — and the rest of the file imports. Before it, the id
	// reached the existing-id read as written and the WHOLE FILE failed with the
	// database's raw range message (`value "2147483648" is out of range for type
	// integer`), also un-writing the rows around it. The mechanism is the DATA-22
	// row skip; the wording, and the bound, are the CSV column's — never Zotero's.
	test('a section_id above 2147483647 skips ONLY that row, with its own message (row, value, limit): the rows around it are written, nothing is written for it, no raw database text, no Zotero code or wording', async () => {
		const report = await importCsv(
			`section_id;${TEXT}\n${LIMIT_BEFORE_ID};"before the limit row"\n2147483648;"above the limit"\n${LIMIT_AFTER_ID};"after the limit row"\n`,
			[KEY_COLUMN, TEXT_COLUMN],
		);
		expect(report.errors).toEqual([
			"Row 3: SKIPPED — the section_id cell is '2147483648', which is above the highest record number (2147483647)",
		]);
		expect(report.ok).toBe(true);
		expect(report.failed).toEqual([]);
		expect(report.created).toEqual([LIMIT_BEFORE_ID, LIMIT_AFTER_ID]);
		expect(report.updated).toEqual([]);
		// The valid rows of the same file ARE written — on both sides of the skip.
		expect(await titleOf(LIMIT_BEFORE_ID)).toEqual(['before the limit row']);
		expect(await titleOf(LIMIT_AFTER_ID)).toEqual(['after the limit row']);
		// Nothing was written for the over-limit row: no record holds its text.
		const stray = (await sql.unsafe(
			`SELECT section_id FROM matrix_test WHERE section_tipo = $1 AND string -> '${TEXT}' @> $2::text::jsonb`,
			[SECTION, JSON.stringify([{ value: 'above the limit' }])],
		)) as { section_id: number }[];
		expect(stray).toEqual([]);
		// The database's own words never reach the report; neither do Zotero's.
		const wire = JSON.stringify(report);
		expect(wire).not.toContain('out of range');
		expect(wire).not.toContain('type integer');
		expect(wire).not.toContain('zotero');
		expect(wire).not.toContain('call-number');
		expect(report).not.toHaveProperty('refused');
		expect(report).not.toHaveProperty('taken_over_at_id');
	});

	test('validate_import names the over-limit row too: the preflight says what the import will skip', async () => {
		writeFileSync(
			resolve(dir, CSV),
			`section_id;${TEXT}\n2147483648;"above"\n99999999999999999999;"far above"\n`,
		);
		const loaded = await getLoadedTool('tool_import_dedalo_csv');
		const res = (await mustGet(
			loaded!.module.apiActions.validate_import,
			'validate_import',
		).handler({
			principal: await resolvePrincipal(-1),
			userId: USER,
			background: false,
			options: {
				files: [{ file: CSV, section_tipo: SECTION, ar_columns_map: [KEY_COLUMN, TEXT_COLUMN] }],
			},
		})) as { data: { files: { ok: boolean; failed: { msg: string; row: number }[] }[] } };
		const file = res.data.files[0];
		expect(file?.ok).toBe(false);
		expect(file?.failed.map((issue) => [issue.row, issue.msg])).toEqual([
			[
				2,
				"the row would be SKIPPED — the section_id cell is '2147483648', which is above the highest record number (2147483647)",
			],
			[
				3,
				"the row would be SKIPPED — the section_id cell is '99999999999999999999', which is above the highest record number (2147483647)",
			],
		]);
	});

	test('the limit is EXACT, in the planner: 2147483647 is a record number, 2147483648 is refused with the limit sentence — and so is EVERY whole number above it, also a digit run past an exact integer; only a cell that is not a whole number keeps the DATA-22 sentence', async () => {
		// Pure — the plan only (no record is created at the top of the range: an
		// explicit id raises the section counter, and the suite's must stay usable).
		const keyOnly = [
			{
				tipo: 'section_id',
				model: 'component_section_id',
				columnName: 'section_id',
				lang: 'lg-nolan',
			},
		];
		const plan = await planCsvImport(
			[
				['2147483647'],
				['2147483648'],
				['99999999999999999999'],
				['12abc'],
				['9007199254740991'],
				['9007199254740993'],
				['00000000000000000000000000000000000007'],
				['00000000000000000000'],
				['1e20'],
			],
			keyOnly as Parameters<typeof planCsvImport>[1],
			SECTION,
		);
		expect(plan.map((record) => [record.row, record.sectionId, record.keyError])).toEqual([
			[2, 2147483647, null],
			[
				3,
				null,
				"the section_id cell is '2147483648', which is above the highest record number (2147483647)",
			],
			// DELIBERATE EDIT (review of 5628134342): this row pinned the DATA-22
			// sentence. The ruling is "any whole number above 2147483647" — a digit
			// run too long for an exact JS integer is one, and is told the limit.
			[
				4,
				null,
				"the section_id cell is '99999999999999999999', which is above the highest record number (2147483647)",
			],
			[5, null, "the section_id cell is '12abc', which is not a record id"],
			// The last exact integer, and the first digit run past it: one sentence.
			[
				6,
				null,
				"the section_id cell is '9007199254740991', which is above the highest record number (2147483647)",
			],
			[
				7,
				null,
				"the section_id cell is '9007199254740993', which is above the highest record number (2147483647)",
			],
			// LENGTH is not magnitude: a long run of leading zeros is still record 7,
			// and zero is not a record id — neither is "above the limit".
			[8, 7, null],
			[9, null, "the section_id cell is '00000000000000000000', which is not a record id"],
			// Not the digit grammar, whatever Number() makes of it.
			[10, null, "the section_id cell is '1e20', which is not a record id"],
		]);
	});

	test("a digit run too long for an exact integer is the CSV row skip with the LIMIT sentence — the CSV door's own, never the Zotero limit", async () => {
		const report = await importCsv(`section_id;${TEXT}\n99999999999999999999;"huge"\n`, [
			KEY_COLUMN,
			TEXT_COLUMN,
		]);
		expect(report.ok).toBe(true);
		expect(report.errors).toEqual([
			"Row 2: SKIPPED — the section_id cell is '99999999999999999999', which is above the highest record number (2147483647)",
		]);
		expect(report.created).toEqual([]);
		expect(report.updated).toEqual([]);
		expect(JSON.stringify(report)).not.toContain('zotero');
	});

	test('a free section_id is CREATED at it; a record holding a code, and one holding none, are UPDATED in place — no key guard, no take-over bucket, no refusal, no notice', async () => {
		const born = await importCsv(
			`section_id;${TEXT};${CODE}\n${ZOTERO_FREE_ID};"csv born";"ZKEY${ZOTERO_FREE_ID}"\n${ZOTERO_KEYLESS_ID};"csv keyless";""\n`,
			[
				KEY_COLUMN,
				TEXT_COLUMN,
				{ tipo: CODE, model: 'component_input_text', checked: true, map_to: CODE },
			],
		);
		expect(born.errors).toEqual([]);
		expect(born.failed).toEqual([]);
		expect(born.created).toEqual([ZOTERO_FREE_ID, ZOTERO_KEYLESS_ID]);
		expect(born.updated).toEqual([]);

		// The same ids again: one record now HOLDS a code (a Zotero key, to the
		// Zotero door), the other holds none. The CSV door asks neither question.
		const again = await importCsv(
			`section_id;${TEXT}\n${ZOTERO_FREE_ID};"csv keyed, updated"\n${ZOTERO_KEYLESS_ID};"csv keyless, updated"\n`,
			[KEY_COLUMN, TEXT_COLUMN],
		);
		expect(again.ok).toBe(true);
		expect(again.errors).toEqual([]);
		expect(again.failed).toEqual([]);
		expect(again.created).toEqual([]);
		expect(again.updated).toEqual([ZOTERO_FREE_ID, ZOTERO_KEYLESS_ID]);
		expect(again).not.toHaveProperty('refused');
		expect(again).not.toHaveProperty('taken_over_at_id');
		expect(await titleOf(ZOTERO_FREE_ID)).toEqual(['csv keyed, updated']);
		expect(await titleOf(ZOTERO_KEYLESS_ID)).toEqual(['csv keyless, updated']);
	});

	test('the CSV envelope carries no notice: the Zotero warnings are not ambient', async () => {
		writeFileSync(resolve(dir, CSV), `section_id;${TEXT}\n2147483648;"above"\n`);
		const loaded = await getLoadedTool('tool_import_dedalo_csv');
		const res = (await mustGet(loaded!.module.apiActions.import_files, 'import_files').handler({
			principal: await resolvePrincipal(-1),
			userId: USER,
			background: false,
			options: {
				files: [{ file: CSV, section_tipo: SECTION, ar_columns_map: [KEY_COLUMN, TEXT_COLUMN] }],
			},
		})) as { notices?: unknown[]; data: { files: ImportFileReport[] } };
		const id = res.data.files[0]?.bulk_process_id ?? null;
		if (id !== null) bulkProcessIds.push(id);
		expect(res.notices ?? []).toEqual([]);
	});
});

/**
 * CSV-cell (owner ruling 2026-11-27, WC-2026-08-27-csv-ingest-refusals addendum
 * 2026-11-27): an id above the highest record number INSIDE a cell — a portal's
 * section_id, an iri item's label_id — is THAT CELL's refusal, typed
 * (`section_id.out_of_record_range` + `{value, limit}`), at plan time. RED
 * before: the cells conformed, and the whole ROW was rolled back with the
 * database's sentence ('value "2147483648" is out of range for type integer').
 */
describe('an id above the highest record number INSIDE a cell', () => {
	const COLUMNS = [
		KEY_COLUMN,
		{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
		{ tipo: PORTAL, model: 'component_portal', checked: true, map_to: PORTAL },
		{ tipo: IRI, model: 'component_iri', checked: true, map_to: IRI },
	];
	const HEADER = `section_id;${TEXT};${PORTAL};${IRI}`;
	const stored = async (id: number, tipo: string, column: string): Promise<unknown[]> => {
		const rows = (await sql.unsafe(
			`SELECT ${column} -> '${tipo}' AS items FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, id],
		)) as { items: unknown[] | null }[];
		return rows[0]?.items ?? [];
	};
	const valuesOf = async (id: number): Promise<unknown[]> =>
		(await stored(id, TEXT, 'string')).map((item) => (item as { value: unknown }).value);
	const targetsOf = async (id: number): Promise<unknown[]> =>
		(await stored(id, PORTAL, 'relation')).map(
			(item) => (item as { section_id: unknown }).section_id,
		);
	const irisOf = async (id: number): Promise<unknown[]> =>
		(await stored(id, IRI, 'iri')).map((item) => (item as { iri: unknown }).iri);

	test('the offending cells are refused (typed, own sentence), keep their stored value; the row’s other cells and the rows around it are written; no database text', async () => {
		// The offender's PRIOR values: what a refused cell must leave alone.
		const prior = await importCsv(
			`${HEADER}\n${CELL_OFFENDER_ID};"prior text";1;"https://example.org/prior"\n`,
			COLUMNS,
		);
		expect(prior.failed).toEqual([]);
		expect(await targetsOf(CELL_OFFENDER_ID)).toEqual([1]);
		const priorIris = await irisOf(CELL_OFFENDER_ID);
		expect(priorIris).toEqual(['https://example.org/prior']);

		const report = await importCsv(
			`${HEADER}\n` +
				`${CELL_BEFORE_ID};"cell before";1;"https://example.org/before"\n` +
				`${CELL_OFFENDER_ID};"cell offender";2147483648;"2147483648, https://example.org/x"\n` +
				`${CELL_AFTER_ID};"cell after";2;"https://example.org/after"\n`,
			COLUMNS,
		);
		expect(report.ok).toBe(true);
		expect(report.errors).toEqual([]);
		expect(report.created).toEqual([CELL_BEFORE_ID, CELL_AFTER_ID]);
		expect(report.updated).toEqual([CELL_OFFENDER_ID]);
		expect(
			report.failed.map((issue) => [
				issue.row,
				issue.section_id,
				issue.component_tipo,
				issue.code,
				issue.details,
				issue.msg,
			]),
		).toEqual([
			[
				3,
				CELL_OFFENDER_ID,
				PORTAL,
				'section_id.out_of_record_range',
				{ value: '2147483648', limit: 2147483647 },
				"IGNORED: the section_id '2147483648' in this cell is above the highest record number (2147483647)",
			],
			[
				3,
				CELL_OFFENDER_ID,
				IRI,
				'section_id.out_of_record_range',
				{ value: '2147483648', limit: 2147483647 },
				"IGNORED: label_id '2147483648' is above the highest record number (2147483647)",
			],
		]);
		// The row's other cell IS written; the refused cells keep their prior value.
		expect(await valuesOf(CELL_OFFENDER_ID)).toEqual(['cell offender']);
		expect(await targetsOf(CELL_OFFENDER_ID)).toEqual([1]);
		expect(await irisOf(CELL_OFFENDER_ID)).toEqual(priorIris);
		// The rows around it are written whole.
		expect(await valuesOf(CELL_BEFORE_ID)).toEqual(['cell before']);
		expect(await targetsOf(CELL_AFTER_ID)).toEqual([2]);
		expect(await irisOf(CELL_AFTER_ID)).toEqual(['https://example.org/after']);
		const wire = JSON.stringify(report);
		expect(report.failed.map((issue) => issue.label_key)).toEqual([
			'error_section_id_out_of_record_range',
			'error_section_id_out_of_record_range',
		]);
		expect(wire).not.toContain('out of range for type integer');
		expect(wire).not.toContain('rolled back');
	});

	test('validate_import lists the refused cells before anything is written', async () => {
		writeFileSync(
			resolve(dir, CSV),
			`${HEADER}\n${CELL_AFTER_ID};"x";1,2147483648;"https://example.org/y"\n`,
		);
		const loaded = await getLoadedTool('tool_import_dedalo_csv');
		const res = (await mustGet(
			loaded!.module.apiActions.validate_import,
			'validate_import',
		).handler({
			principal: await resolvePrincipal(-1),
			userId: USER,
			background: false,
			options: { files: [{ file: CSV, section_tipo: SECTION, ar_columns_map: COLUMNS }] },
		})) as {
			data: {
				files: {
					failed: { row: number; component_tipo: string; code?: string; msg: string }[];
				}[];
			};
		};
		expect(
			res.data.files[0]?.failed.map((issue) => [issue.row, issue.component_tipo, issue.code]),
		).toEqual([[2, PORTAL, 'section_id.out_of_record_range']]);
		expect(await targetsOf(CELL_AFTER_ID)).toEqual([2]);
	});
});
