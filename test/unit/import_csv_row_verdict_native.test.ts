/**
 * CSV import — what a row REPORTS and STAMPS when the door refuses part of it,
 * and the membership law over a file's FRAMES (RC deep audit W11).
 *
 * RCX-231 — THE MODIFIED STAMP FOLLOWS WHAT WAS WRITTEN. The stamp of every save
 * of a row was suppressed from the mere PRESENCE of a dd197/dd201 column, before
 * the door: a non-admin re-importing an export (both audit columns refused) left
 * every changed record "last modified by" its previous editor, at its previous
 * date; a file with only dd201 left dd197 at the old user. Now: both WRITTEN →
 * no save stamps; one written → the row stamps and that column lands last; none
 * → the row stamps.
 *
 * RCX-232 — A ROW NOTHING OF WHICH WAS WRITTEN IS NOT "UPDATED". Every column of
 * an existing record refused (an out-of-scope record) was counted updated.
 *
 * RCX-235 — THE FRAMES' SLOTS AND MAINS ARE MEMBERS TOO. RCD-50 checked the
 * column tipos only; a legacy {data, dataframe} envelope or a slot column naming
 * another section's slot / main stored invisible foreign keys. The file is now
 * refused whole, before its dd800 record.
 *
 * Personas: the crawl fixture's project-scoped editor (test/helpers/
 * crawl_persona_fixture.ts) for the door refusals; root for the rest. Records in
 * test3, minted here, swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { foreignComponentTipos } from '../../src/core/tools/import_section_members.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import {
	CRAWL_ADMIN_USER_ID,
	CRAWL_EDITOR_USER_ID,
	CRAWL_FILTER_COMPONENT,
	CRAWL_PROJECT_A,
	CRAWL_PROJECT_B,
	installCrawlPersonaFixture,
	removeCrawlPersonaFixture,
} from '../helpers/crawl_persona_fixture.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const TEXT = 'test52';
/** test3's own dataframe slot (a member). */
const DATAFRAME = 'test60';
/** A component_dataframe of ANOTHER test section (asserted foreign in beforeAll). */
const FOREIGN_SLOT = 'test1219';
const MODIFIED_DATE = 'dd201';
const MODIFIED_BY = 'dd197';
const SLOW = 120_000;

/** The importer's own import dir (keyed by the request user) under the marked suite media root. */
const importDir = (userId: number): string =>
	resolve(config.media.rootPath ?? '', 'import/files', String(userId));
const FILE = 'row_verdict_gate_rcx231.csv';
const writtenFiles = new Set<string>();
const minted: number[] = [];
const bulkProcessIds: number[] = [];
let root: Principal;
let editor: Principal;

const KEY = { tipo: 'section_id', model: 'section_id' };
const textColumn = { tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT };
const modifiedDateColumn = {
	tipo: `${MODIFIED_DATE}_dmy`,
	model: 'component_date',
	checked: true,
	map_to: MODIFIED_DATE,
};
const modifiedByColumn = {
	tipo: MODIFIED_BY,
	model: 'component_select',
	checked: true,
	map_to: MODIFIED_BY,
};

async function importCsv(
	csv: string,
	columnsMap: Record<string, unknown>[],
	principal: Principal,
): Promise<ImportFileReport> {
	const file = FILE;
	const dir = importDir(principal.userId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(resolve(dir, file), csv);
	writtenFiles.add(resolve(dir, file));
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal,
		userId: principal.userId,
		background: false,
		options: {
			files: [
				{ file, section_tipo: SECTION, bulk_process_label: file, ar_columns_map: columnsMap },
			],
		},
	});
	const report = (res.data as { files: ImportFileReport[] }).files[0] as ImportFileReport;
	if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
	return report;
}

/** A test3 record in `project`, carrying a text value saved by `userId` (so dd197 = userId). */
async function mintInProject(project: number, userId: number): Promise<number> {
	const sectionId = await insertMatrixRecordWithCounter(TABLE, SECTION, {
		relation: {
			[CRAWL_FILTER_COMPONENT]: [
				{
					type: 'dd675',
					section_tipo: 'dd153',
					section_id: project,
					from_component_tipo: CRAWL_FILTER_COMPONENT,
				},
			],
		},
	});
	minted.push(sectionId);
	const saved = await saveComponentData({
		componentTipo: TEXT,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-spa',
		changedData: [{ action: 'set_data', id: null, value: [{ value: 'seeded', lang: 'lg-spa' }] }],
		userId,
	});
	expect(saved.ok).toBe(true);
	return sectionId;
}

/**
 * The run's own TM write rows for one component of one record — role-null rows
 * stamped with the run (the pre-image baseline rows, tm_role set, are not writes).
 */
async function tmRowsOf(sectionId: number, tipo: string, run: number | null): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3
		    AND bulk_process_id = $4 AND tm_role IS NULL`,
		[SECTION, sectionId, tipo, run],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

async function modifiedOf(
	sectionId: number,
): Promise<{ by: number | null; date: Record<string, number> | null }> {
	const rows = (await sql.unsafe(
		`SELECT relation -> '${MODIFIED_BY}' AS by, date -> '${MODIFIED_DATE}' AS date
		   FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as {
		by: { section_id: number | string }[] | null;
		date: { start?: Record<string, number> }[] | null;
	}[];
	const by = rows[0]?.by?.[0]?.section_id;
	return { by: by === undefined ? null : Number(by), date: rows[0]?.date?.[0]?.start ?? null };
}

const FILE_DATE = { year: 2001, month: 4, day: 3 };

beforeAll(async () => {
	await assertTestDatabase('import_csv_row_verdict_native');
	await installCrawlPersonaFixture();
	root = await resolvePrincipal(-1);
	editor = await resolvePrincipal(CRAWL_EDITOR_USER_ID);
}, SLOW);

afterAll(async () => {
	try {
		for (const file of writtenFiles) rmSync(file, { force: true });
		for (const id of minted) await cleanScratchRecord(SECTION, id, TABLE);
		await sweepBulkRuns(bulkProcessIds);
	} finally {
		await removeCrawlPersonaFixture();
	}
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${minted.join(',')}}`],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
}, SLOW);

describe('RCX-231: the modified stamp follows what the row WROTE', () => {
	test('the personas are what the gate assumes', () => {
		expect(editor.isGlobalAdmin).toBe(false);
		expect(root.isGlobalAdmin).toBe(true);
	});

	test(
		'both audit columns REFUSED (conform-rejected cells): the row is stamped by the importer, now',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, CRAWL_EDITOR_USER_ID);
			const before = await modifiedOf(record);
			expect(before.by).toBe(CRAWL_EDITOR_USER_ID);
			const report = await importCsv(
				`section_id;${MODIFIED_DATE}_dmy;${MODIFIED_BY};${TEXT}\n${record};not a date;not a user;re-imported\n`,
				[KEY, modifiedDateColumn, modifiedByColumn, textColumn],
				root,
			);
			// the two audit columns were refused, the data column written
			const refusedTipos = [...new Set(report.failed.map((row) => row.component_tipo))].sort();
			expect(refusedTipos).toEqual([MODIFIED_BY, MODIFIED_DATE].sort());
			expect(report.updated).toEqual([record]);
			const after = await modifiedOf(record);
			expect(after.by).toBe(-1);
		},
		SLOW,
	);

	test(
		"a NON-ADMIN's modified pair (conform-clean) is refused at FILE level: nothing written, no run",
		async () => {
			// The headline re-import: an editor's export carrying dd197/dd201. The audit
			// tipos are importable members for a GLOBAL ADMIN only (import_section_members.ts
			// sectionInfoTipos), so the file is refused whole before any row — the per-column
			// door branch of admitModifiedColumns is defence in depth no door reaches today
			// (a global admin passes every column door). The record keeps its prior stamp.
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const before = await modifiedOf(record);
			const report = await importCsv(
				`section_id;${MODIFIED_DATE}_dmy;${MODIFIED_BY};${TEXT}\n${record};03-04-2001;-1;re-imported by the editor\n`,
				[KEY, modifiedDateColumn, modifiedByColumn, textColumn],
				editor,
			);
			expect(report.ok).toBe(false);
			expect(report.bulk_process_id).toBeNull();
			// The file refusal is ONE report issue (P2-23): the door's typed, public
			// refusal keeps its code and its sentence (`message`).
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toMatchObject({ code: 'request.invalid_options' });
			const refusal = JSON.stringify(report.errors);
			expect(refusal).toContain(`'${MODIFIED_DATE}', which is not a component`);
			expect(refusal).toContain(`'${MODIFIED_BY}', which is not a component`);
			expect(await modifiedOf(record)).toEqual(before);
		},
		SLOW,
	);

	test(
		'ONE audit column and NOTHING ELSE stamped (section_id;dd201 only): dd197 is the importer',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, CRAWL_EDITOR_USER_ID);
			expect((await modifiedOf(record)).by).toBe(CRAWL_EDITOR_USER_ID);
			// a stored stamp that is NOT this second's: a stamp-then-unstamp double write
			// would leave TWO history pairs (an image equal to "now" would hide the first)
			await sql.unsafe(
				`UPDATE ${TABLE} SET date = jsonb_set(date, '{${MODIFIED_DATE}}', $3::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[
					SECTION,
					record,
					JSON.stringify([{ id: 1, lang: 'lg-nolan', start: { year: 2010, month: 1, day: 1 } }]),
				],
			);
			const report = await importCsv(
				`section_id;${MODIFIED_DATE}_dmy\n${record};03-04-2001\n`,
				[KEY, modifiedDateColumn],
				root,
			);
			expect(report.failed).toHaveLength(0);
			expect(report.updated).toEqual([record]);
			const after = await modifiedOf(record);
			expect(after.date).toMatchObject(FILE_DATE);
			expect(after.by).toBe(-1);
			// ONE save carries the file's half and stamps the other (review fold
			// 17be5efb3e..79bfb54068 #2): one TM row for the cell, not stamped-then-unstamped.
			expect(await tmRowsOf(record, MODIFIED_DATE, report.bulk_process_id)).toBe(1);
		},
		SLOW,
	);

	test(
		'ONE audit column and NOTHING ELSE stamped (section_id;dd197 only): the file user stands, dd201 is now',
		async () => {
			// review fold 15299b0d88..24b2d7e0e0 #1: the dd197 arm of the half selector —
			// red under a constant (always stamp dd197) or inverted selector, where the
			// file's modifier would be overwritten by the importer.
			const record = await mintInProject(CRAWL_PROJECT_A, CRAWL_EDITOR_USER_ID);
			expect((await modifiedOf(record)).by).toBe(CRAWL_EDITOR_USER_ID);
			await sql.unsafe(
				`UPDATE ${TABLE} SET date = jsonb_set(date, '{${MODIFIED_DATE}}', $3::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[
					SECTION,
					record,
					JSON.stringify([{ id: 1, lang: 'lg-nolan', start: { year: 2010, month: 1, day: 1 } }]),
				],
			);
			const report = await importCsv(
				`section_id;${MODIFIED_BY}\n${record};${CRAWL_ADMIN_USER_ID}\n`,
				[KEY, modifiedByColumn],
				root,
			);
			expect(report.failed).toHaveLength(0);
			expect(report.updated).toEqual([record]);
			const after = await modifiedOf(record);
			expect(after.by).toBe(CRAWL_ADMIN_USER_ID);
			// the missing half is the importer's: now, not the preset 2010
			expect(after.date?.year).toBe(new Date().getFullYear());
			expect(await tmRowsOf(record, MODIFIED_BY, report.bulk_process_id)).toBe(1);
		},
		SLOW,
	);

	test(
		'ONE audit column written (dd201 only): the file date stands, dd197 is the importer',
		async () => {
			const importer = await resolvePrincipal(-1);
			const record = await mintInProject(CRAWL_PROJECT_A, CRAWL_EDITOR_USER_ID);
			expect((await modifiedOf(record)).by).toBe(CRAWL_EDITOR_USER_ID);
			const report = await importCsv(
				`section_id;${MODIFIED_DATE}_dmy;${TEXT}\n${record};03-04-2001;one-sided\n`,
				[KEY, modifiedDateColumn, textColumn],
				importer,
			);
			expect(report.failed).toHaveLength(0);
			const after = await modifiedOf(record);
			expect(after.date).toMatchObject(FILE_DATE);
			expect(after.by).toBe(-1);
		},
		SLOW,
	);
});

describe('RCX-232: a row nothing of which was written is not "updated"', () => {
	test(
		'an out-of-scope record: every column refused → the row is failed, never counted updated',
		async () => {
			const outOfScope = await mintInProject(CRAWL_PROJECT_B, -1);
			const inScope = await mintInProject(CRAWL_PROJECT_A, -1);
			const report = await importCsv(
				`section_id;${TEXT}\n${outOfScope};probe\n${inScope};written\n`,
				[KEY, textColumn],
				editor,
			);
			expect(report.updated).toEqual([inScope]);
			const rowLines = report.failed.filter((row) => row.section_id === outOfScope);
			expect(rowLines.some((row) => row.msg.includes('no column of this row was written'))).toBe(
				true,
			);
		},
		SLOW,
	);
});

describe('RDA-328: the target of a scalar cell is judged where the locator form is — the save door', () => {
	/** A portal whose one declared target is test3 (asserted below). */
	const PORTAL = 'test80';
	const OFF_TARGET = 'test65';
	/** A thesaurus picker: its targets are the virtual hierarchies over hierarchy20. */
	const PICKER = 'test9';

	/** The two forms of one link: the section in the column head, and the locator. */
	const scalarColumn = (tipo: string, target: string, model: string) => ({
		tipo: `${tipo}_${target}`,
		model,
		checked: true,
		map_to: tipo,
	});
	const locatorColumn = (tipo: string, model: string) => ({
		tipo,
		model,
		checked: true,
		map_to: tipo,
	});
	const locatorCell = (target: string, id: number) =>
		`"${JSON.stringify([{ section_tipo: target, section_id: id }]).replace(/"/g, '""')}"`;

	/** Import the same link in both forms into two records; each form's verdict. */
	async function bothForms(tipo: string, model: string, target: string, records: number[]) {
		const [scalarRecord, locatorRecord] = records as [number, number];
		const scalar = await importCsv(
			`section_id;${tipo}_${target}\n${scalarRecord};1\n`,
			[KEY, scalarColumn(tipo, target, model)],
			root,
		);
		const locator = await importCsv(
			`section_id;${tipo}\n${locatorRecord};${locatorCell(target, 1)}\n`,
			[KEY, locatorColumn(tipo, model)],
			root,
		);
		const verdict = (report: ImportFileReport) => ({
			updated: report.updated.length,
			failed: report.failed.length > 0,
		});
		return { scalar: verdict(scalar), locator: verdict(locator) };
	}

	async function linksOf(record: number, tipo: string): Promise<unknown[]> {
		const rows = (await sql.unsafe(
			`SELECT relation -> $3 AS links FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, record, tipo],
		)) as { links: { section_tipo: string; section_id: number }[] | null }[];
		return (rows[0]?.links ?? []).map(({ section_tipo, section_id }) => [section_tipo, section_id]);
	}

	test(
		'the real section behind declared virtual targets is accepted, in both forms',
		async () => {
			const { resolveCallerTargets } = await import(
				'../../src/core/relations/picker_constraint.ts'
			);
			const targets = await resolveCallerTargets(PICKER, SECTION);
			expect(targets, 'FLOOR: a virtual target, its real section undeclared').toContain('es1');
			expect(targets).not.toContain('hierarchy20');
			const records = [
				await mintInProject(CRAWL_PROJECT_A, -1),
				await mintInProject(CRAWL_PROJECT_A, -1),
			];
			const verdicts = await bothForms(PICKER, 'component_autocomplete_hi', 'hierarchy20', records);
			expect(verdicts.scalar).toEqual(verdicts.locator);
			expect(verdicts.scalar).toEqual({ updated: 1, failed: false });
			expect(await linksOf(records[0] as number, PICKER)).toEqual([['hierarchy20', 1]]);
		},
		SLOW,
	);

	test(
		'a new off-target link is refused in both forms; one already stored is written back in both',
		async () => {
			const records = [
				await mintInProject(CRAWL_PROJECT_A, -1),
				await mintInProject(CRAWL_PROJECT_A, -1),
			];
			const fresh = await bothForms(PORTAL, 'component_portal', OFF_TARGET, records);
			expect(fresh.scalar).toEqual(fresh.locator);
			expect(fresh.scalar).toEqual({ updated: 0, failed: true });
			expect(await linksOf(records[0] as number, PORTAL)).toEqual([]);
			// stored under a declaration that has since changed
			const stored = JSON.stringify([
				{
					type: 'dd151',
					section_tipo: OFF_TARGET,
					section_id: 1,
					from_component_tipo: PORTAL,
				},
			]);
			for (const record of records) {
				await sql.unsafe(
					`UPDATE ${TABLE} SET relation = jsonb_set(relation, ARRAY[$3], $4::text::jsonb)
					  WHERE section_tipo = $1 AND section_id = $2`,
					[SECTION, record, PORTAL, stored],
				);
			}
			const again = await bothForms(PORTAL, 'component_portal', OFF_TARGET, records);
			expect(again.scalar).toEqual(again.locator);
			expect(again.scalar).toEqual({ updated: 1, failed: false });
			expect(await linksOf(records[0] as number, PORTAL)).toEqual([[OFF_TARGET, 1]]);
		},
		SLOW,
	);
});

describe('RDA-283: a malformed cell is quoted, never repeated whole', () => {
	test(
		'a very long malformed cell answers a bounded sentence',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const cell = 'x'.repeat(200_000);
			const report = await importCsv(
				`section_id;${MODIFIED_DATE}_dmy\n${record};${cell}\n`,
				[KEY, modifiedDateColumn],
				root,
			);
			expect(report.failed.length).toBeGreaterThan(0);
			expect(JSON.stringify(report.failed).length).toBeLessThan(10_000);
		},
		SLOW,
	);
});

describe('RCX-235: frames may name only this section’s slots and mains', () => {
	test('precondition: the foreign slot is foreign to test3, test60 is a member', async () => {
		expect(await foreignComponentTipos([FOREIGN_SLOT, DATAFRAME], SECTION, root)).toEqual([
			FOREIGN_SLOT,
		]);
	});

	/** The refusal sentence, and the run it left (null: refused before the dd800 mint). */
	async function refusalOf(
		csv: string,
		columns: Record<string, unknown>[],
	): Promise<{ message: string; bulkProcessId: number | null }> {
		const report = await importCsv(csv, columns, root);
		expect(report.ok).toBe(false);
		return { message: JSON.stringify(report.errors), bulkProcessId: report.bulk_process_id };
	}

	/** The record holds what mintInProject seeded and no frame under `slot`. */
	async function expectUntouched(record: number, slot: string): Promise<void> {
		const stored = (await sql.unsafe(
			`SELECT relation ? $3 AS has_slot, string -> $4 AS text FROM ${TABLE}
			  WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, record, slot, TEXT],
		)) as { has_slot: boolean; text: { value: string }[] }[];
		expect(stored[0]?.has_slot).toBe(false);
		expect(stored[0]?.text?.[0]?.value).toBe('seeded');
	}

	const envelopeCell = (frame: Record<string, unknown>): string => {
		const envelope = JSON.stringify({
			dedalo_data: { data: [{ id: 1, value: 'framed' }], dataframe: [frame] },
		});
		return `"${envelope.replace(/"/g, '""')}"`;
	};
	const frame = { section_tipo: SECTION, section_id: 1, id_key: 1, type: 'dd490' };

	test(
		'a legacy envelope frame naming a FOREIGN slot refuses the file, nothing written',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const refusal = await refusalOf(
				`section_id;${TEXT}\n${record};${envelopeCell({ ...frame, from_component_tipo: FOREIGN_SLOT })}\n`,
				[KEY, textColumn],
			);
			expect(refusal.message).toContain(`A dataframe frame names '${FOREIGN_SLOT}'`);
			expect(refusal.bulkProcessId).toBeNull(); // refused BEFORE the dd800 mint
			await expectUntouched(record, FOREIGN_SLOT);
		},
		SLOW,
	);

	test(
		'a legacy envelope frame naming a FOREIGN main refuses the file',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const refusal = await refusalOf(
				`section_id;${TEXT}\n${record};${envelopeCell({ ...frame, from_component_tipo: DATAFRAME, main_component_tipo: FOREIGN_SLOT })}\n`,
				[KEY, textColumn],
			);
			expect(refusal.message).toContain(`A dataframe frame names '${FOREIGN_SLOT}'`);
			expect(refusal.bulkProcessId).toBeNull();
			await expectUntouched(record, DATAFRAME);
		},
		SLOW,
	);

	test(
		'a slot-column frame naming a FOREIGN main refuses the file',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const frames = JSON.stringify([
				{ ...frame, from_component_tipo: DATAFRAME, main_component_tipo: FOREIGN_SLOT },
			]);
			const refusal = await refusalOf(
				`section_id;${DATAFRAME}\n${record};"${frames.replace(/"/g, '""')}"\n`,
				[KEY, { tipo: DATAFRAME, model: 'component_dataframe', checked: true, map_to: DATAFRAME }],
			);
			expect(refusal.message).toContain(`A dataframe frame names '${FOREIGN_SLOT}'`);
			expect(refusal.bulkProcessId).toBeNull();
			await expectUntouched(record, DATAFRAME);
		},
		SLOW,
	);

	test(
		'validate_import reports the foreign frame the import would refuse (the preflight predicts it)',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const dir = importDir(root.userId);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				resolve(dir, FILE),
				`section_id;${TEXT}\n${record};${envelopeCell({ ...frame, from_component_tipo: FOREIGN_SLOT })}\n`,
			);
			writtenFiles.add(resolve(dir, FILE));
			const loaded = await getLoadedTool('tool_import_dedalo_csv');
			const res = await mustGet(
				loaded?.module.apiActions.validate_import,
				'validate_import',
			).handler({
				principal: root,
				userId: root.userId,
				background: false,
				options: {
					files: [{ file: FILE, section_tipo: SECTION, ar_columns_map: [KEY, textColumn] }],
				},
			});
			expect(JSON.stringify(res.data)).toContain(`A dataframe frame names '${FOREIGN_SLOT}'`);
			await expectUntouched(record, FOREIGN_SLOT);
		},
		SLOW,
	);

	test(
		'control: a member slot + member main imports',
		async () => {
			const record = await mintInProject(CRAWL_PROJECT_A, -1);
			const report = await importCsv(
				`section_id;${TEXT}\n${record};${envelopeCell({ ...frame, from_component_tipo: DATAFRAME, main_component_tipo: TEXT })}\n`,
				[KEY, textColumn],
				root,
			);
			expect(report.failed).toHaveLength(0);
			expect(report.updated).toEqual([record]);
		},
		SLOW,
	);
});
