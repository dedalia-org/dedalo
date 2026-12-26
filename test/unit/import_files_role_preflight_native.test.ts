/**
 * GATE (behavioural, suite DB + suite media root) — tool_import_files asks for
 * EVERY write a file will cause BEFORE the first one lands (RCY-177).
 *
 * The finding: in the match modes the media was ingested into a matched record
 * BEFORE that target's role writes (setComponentsData) were authorized. A role
 * write then refused — a caller-section role with no caller record (a
 * list-level launch, which the match modes allow), a role component that is no
 * member of its section, a pair the profile denies — reported the file as
 * FAILED while its media (and a dd800 run) already sat on the first target and
 * the other targets got nothing; a retry imported it twice. Inside
 * setComponentsData the same order held role by role: the map's first role was
 * SAVED before the second was refused.
 *
 * LEGS (every refused run: nothing written, no media, no dd800, staged file kept)
 *   P1 match_freename launched with no caller record + a caller-section
 *      target_filename role (the finding's reproduction): refused, no media.
 *   P2 two matched targets + a third-section role: refused before the FIRST
 *      target's ingest — neither target holds media, the caller record keeps
 *      no filename.
 *   P3 control: the same two-target run without the bad role imports into BOTH
 *      (the ingest really runs here — P1/P2 are not vacuous).
 *   R1 setComponentsData (pre-matched, non-match mode): a refused SECOND role
 *      leaves the FIRST role unwritten (two phases: authorize all, then write).
 *   R2 control: the same map without the bad role writes the first role.
 *   P4 (review fold) two matched targets + a form VALUE the save door refuses
 *      (a bare scalar for a number): refused before the FIRST ingest — the role
 *      values are judged by the save door in a rolled-back rehearsal.
 *   P5 control: a value the door stores — both targets imported, the value
 *      saved, every Time Machine row of the roles carries the run (the
 *      rehearsal left no trace).
 *   P6 (RCZ-132) two matched targets + a target_date role: imported — the
 *      capture date is read before the rehearsal's transaction (the reader
 *      refuses to run inside one), once per file.
 *   P7 (RCZ-152 review fold) two matched targets, nothing staged: refused with
 *      the public sentence before any copy, nothing written.
 *   D1 (review fold) a ddo_map of maxArray+1 entries: request.invalid_options,
 *      nothing written. D2 control: exactly the bound runs.
 *   R3 (RCZ-117, owner ruling 2026-12-17 (b)) a portal import onto an existing
 *      host + a form VALUE the save door refuses AFTER the filename role saved:
 *      the portal add and every role write are ONE transaction — no portal
 *      child, no host link, no filename, no number. R4 control: the same run
 *      with a stored value links the child and writes both roles.
 *   R5 (RCZ-117, no portal) a pre-matched import whose later VALUE the door
 *      refuses: the values are rehearsed first — no filename, no run, no media.
 *   R6 (RCZ-117 review fold) a portal import + a target_date role: the capture
 *      date is read once, OUTSIDE the file's transaction (the reader refuses
 *      inside one) — imported, the child linked.
 *   R7 (RCZ-117 review fold) the file-processor path (importIntoPortal): a
 *      processor output added through the portal + a refused later VALUE rolls
 *      the child, the link and the filename back. R8 control: a stored value.
 *   R9 (RCZ-117 review fold) a birth rolled back is FORGOTTEN: the id the
 *      rollback hands back to the counter, taken by another create before the
 *      batch's next file names it, is probed for scope like any existing record
 *      (left marked "born in this run" it would be written unprobed).
 *   R3 also pins the run: minted before the transaction (the portal add writes),
 *      it survives the rollback EMPTY — the first-write registry's contract.
 *   R10 (RCZ-117, coordinator ruling 2026-12-17) an "Add images" import (section
 *      mode, no caller record) refused by value leaves NO host: the record the
 *      import creates joins the file's one transaction; the run stays, empty.
 *      R11 control: a stored value creates the host, links the child, writes roles.
 *   R12 'named': the group's first file refused takes its host with it; the
 *      group's second file creates the host anew (the group remembers a host only
 *      after its file committed).
 *   R13 'enumerate', a free id: refused — no record at the id, counter unchanged.
 *   R14 a processor splitting the upload in two, on a created host, the SECOND
 *      output refused: no host, no child (one transaction per upload); the
 *      processor is handed section_id null. R15 control. R8 hands an existing id.
 *   R13 is pinned to the refusal ON the record born at the free id; R13c control.
 *   R16 (review fold) the first output's ingest fails after the commit: the
 *      second output is still ingested; the failure is its own line. R16b both
 *      fail: one line each, no "produced no importable output". R16c the same on
 *      the rehearsed path (no-portal outputs on an existing host).
 *   R17 no portal (section_resource), a created host refused: no record, run
 *      empty. R17c control. R18 an undeclared component_option: skipped before
 *      any host exists — no record, no run.
 *
 * SITUATION: the generic `test` TLD — test3 records created at runtime (root,
 * a global admin: no permission noise; the refusals here are ROUTING, which
 * binds every caller — the run-level membership check cannot see them), a 2x2 JPEG staged under the SUITE media
 * root (`stagingDir`, marked by the suite). Everything this file creates — the
 * records, their TM rows, any dd800 run, the media files, the staging dir — is
 * swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { requestStructureLimits } from '../../src/core/api/request_budget.ts';
import { currentCounterFloor } from '../../src/core/db/explicit_id_guard.ts';
import * as matrixModule from '../../src/core/db/matrix.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { isInTransaction, sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import * as fileDate from '../../src/core/media/file_date.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { requireMediaRoot } from '../../src/core/media/path.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import * as saveModule from '../../src/core/section/record/save_component.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import * as temporalStore from '../../src/core/section/record/temporal_store.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import * as recordScope from '../../src/core/security/record_scope.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerFileProcessor } from '../../src/core/tools/import_files_match.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import { removeBulkRunsOfThisFile, sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOf } from '../helpers/refusal.ts';

removeBulkRunsOfThisFile();

const SECTION = 'test3';
/** test3's component_image — the media target. */
const MEDIA = 'test99';
/** test3's component_input_text — the stored filename the matcher compares. */
const FILENAME = 'test52';
/**
 * A section that is neither the caller's nor the target's. A role declared there
 * passes the run-level membership check (test159 IS a member of test65) and is
 * refused only at the file, by the destination routing (audit CARRY-08: an id
 * of the target section addresses nothing in a third one).
 */
const THIRD_SECTION = 'test65';
/** test65's component_input_text (a member of the third section). */
const THIRD_COMPONENT = 'test159';
const USER_ID = -1;
const KEY_DIR = 'zzirp';
const TOKEN = `zzirp${process.pid}`;

/** A valid 2x2 JPEG (the fill-when-empty gate's). */
const BASE_JPEG = Uint8Array.from(
	atob(
		'/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkI' +
			'CQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQ' +
			'EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAACAAIDAREA' +
			'AhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEB' +
			'AAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==',
	),
	(char) => char.charCodeAt(0),
);

let root: Principal;
/** test3 records this file created (swept in afterAll). */
const scratchIds: number[] = [];
/** dd800 runs a control minted (swept in afterAll). */
const runIds: number[] = [];

/** A fresh test3 record, optionally holding `fileName` as its stored filename. */
async function scratchRecord(fileName?: string): Promise<number> {
	const sectionId = await createSectionRecord(SECTION, USER_ID);
	scratchIds.push(sectionId);
	if (fileName !== undefined) {
		const saved = await saveComponentData({
			componentTipo: FILENAME,
			sectionTipo: SECTION,
			sectionId,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', id: null, value: [{ value: fileName }] }],
			userId: USER_ID,
		});
		expect(saved.ok).toBe(true);
	}
	return sectionId;
}

/** Stage the JPEG under the suite media root as `tmpName` (the upload the run consumes). */
function stage(tmpName: string): string {
	const dir = stagingDir(USER_ID, KEY_DIR);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, tmpName);
	writeFileSync(path, BASE_JPEG);
	return path;
}

/** The record's stored media of the image component (null: no ingest landed). */
async function mediaOf(sectionId: number): Promise<unknown> {
	const record = await readMatrixRecord('matrix_test', SECTION, sectionId);
	const media = (record?.columns.media ?? null) as Record<string, unknown> | null;
	return media?.[MEDIA] ?? null;
}

/** The record's stored filename items (empty: never written). */
async function filenameOf(sectionId: number): Promise<unknown[]> {
	const record = await readMatrixRecord('matrix_test', SECTION, sectionId);
	const data = (record?.columns.string ?? {}) as Record<string, unknown[]>;
	return data[FILENAME] ?? [];
}

/** The years of the record's stored date items. */
async function yearsOf(sectionId: number): Promise<unknown[]> {
	const record = await readMatrixRecord('matrix_test', SECTION, sectionId);
	const data = (record?.columns.date ?? {}) as Record<string, { start?: { year?: number } }[]>;
	return (data[DATE_ROLE.tipo] ?? []).map((item) => item.start?.year);
}

/** The record's stored number items (empty: never written). */
async function numberOf(sectionId: number): Promise<unknown[]> {
	const record = await readMatrixRecord('matrix_test', SECTION, sectionId);
	const data = (record?.columns.number ?? {}) as Record<string, unknown[]>;
	return data[NUMBER] ?? [];
}

interface ImportData {
	errors: string[];
	imported: number;
	bulk_process_id: number | null;
	summary: string;
	stopped: boolean;
	files_not_reached: string[];
}

/** Run import_files as root with `options`; notes any dd800 for the sweep. */
async function runImport(
	options: Record<string, unknown>,
	job: { signal?: AbortSignal; publishProgress?: (frame: object) => void } = {},
): Promise<ImportData> {
	const loaded = await getLoadedTool('tool_import_files');
	const importFiles = mustGet(loaded?.module.apiActions.import_files, 'import_files');
	const response = await importFiles.handler({
		principal: root,
		userId: USER_ID,
		background: false,
		options,
		...job,
	} as unknown as ToolActionContext);
	const data = response.data as ImportData;
	if (data.bulk_process_id !== null) runIds.push(data.bulk_process_id);
	return data;
}

/** A match_freename request (section_resource): the media + filename roles, plus `extra`. */
function matchRequest(
	fileName: string,
	tmpName: string,
	options: { callerId?: number; extra?: Record<string, unknown>[] } = {},
): Record<string, unknown> {
	return {
		section_tipo: SECTION,
		...(options.callerId === undefined ? {} : { section_id: options.callerId }),
		tipo: MEDIA,
		key_dir: KEY_DIR,
		tool_config: {
			import_mode: 'section_resource',
			import_file_name_mode: 'match_freename',
			ddo_map: [
				{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
				{ role: 'target_filename', tipo: FILENAME, section_tipo: SECTION },
				...(options.extra ?? []),
			],
		},
		files_data: [{ name: fileName, tmp_name: tmpName }],
	};
}

/** test3's component_number: a section member root may write, whose VALUE the save judges. */
const NUMBER = 'test211';
/** An input_component role on the number (section_resource: it writes the caller record). */
const VALUE_ROLE = { role: 'input_component', tipo: NUMBER, section_tipo: SECTION };

/** A target_date role on test3's component_date (RCZ-132: the date reader is a subprocess). */
const DATE_ROLE = { role: 'target_date', tipo: 'test145', section_tipo: SECTION };

/** A role in a third section — refused per file, by the destination routing. */
const THIRD_ROLE = { role: 'input_component', tipo: THIRD_COMPONENT, section_tipo: THIRD_SECTION };

/** Every file under `dir` whose name matches `needle`. */
function filesNamed(dir: string, needle: RegExp): string[] {
	if (!existsSync(dir)) return [];
	const found: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) found.push(...filesNamed(full, needle));
		else if (needle.test(entry)) found.push(full);
	}
	return found;
}

describe.if(DB_READY)('RCY-177 — import_files authorizes every write of a file first', () => {
	beforeAll(async () => {
		await assertTestDatabase('import_files_role_preflight_native');
		root = await resolvePrincipal(USER_ID);
		expect(root.isGlobalAdmin).toBe(true);
	});

	afterAll(async () => {
		const failures: string[] = [];
		for (const id of scratchIds) {
			try {
				await deleteSectionRecord(SECTION, id, USER_ID);
			} catch (error) {
				failures.push(`${SECTION}/${id}: ${(error as Error).message}`);
			}
		}
		await sweepBulkRuns(runIds);
		// AFTER the deletes (which move a record's media to `deleted/`): this file's
		// media out of the marked SUITE root, live and deleted copies alike.
		for (const id of scratchIds) {
			const own = new RegExp(`^${MEDIA}_${SECTION}_${id}[._]`);
			for (const file of filesNamed(requireMediaRoot(), own)) rmSync(file, { force: true });
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[SECTION, id],
			);
		}
		rmSync(stagingDir(USER_ID, KEY_DIR), { recursive: true, force: true });
		if (failures.length > 0) throw new Error(`scratch cleanup failed: ${failures.join('; ')}`);
	});

	test('P1 match_freename, no caller record, a caller-section role: refused BEFORE the ingest — no media, no run, the upload kept', async () => {
		const fileName = `${TOKEN}-p1.jpg`;
		const target = await scratchRecord(fileName);
		const staged = stage(`${TOKEN}-p1.jpg`);
		const result = await runImport(matchRequest(fileName, `${TOKEN}-p1.jpg`));
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain('no caller section_id was provided');
		expect(await mediaOf(target)).toBeNull();
		expect(result.bulk_process_id).toBeNull();
		expect(existsSync(staged)).toBe(true);
	}, 60_000);

	test('P2 two matched targets, a third-section role: refused before the FIRST ingest — neither target holds media', async () => {
		const fileName = `${TOKEN}-p2.jpg`;
		const first = await scratchRecord(fileName);
		const second = await scratchRecord(fileName);
		const caller = await scratchRecord();
		const staged = stage(`${TOKEN}-p2.jpg`);
		const result = await runImport(
			matchRequest(fileName, `${TOKEN}-p2.jpg`, { callerId: caller, extra: [THIRD_ROLE] }),
		);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(`lives in '${THIRD_SECTION}'`);
		expect(await mediaOf(first)).toBeNull();
		expect(await mediaOf(second)).toBeNull();
		// the caller-section filename role (asked before the third one) wrote nothing
		expect(await filenameOf(caller)).toEqual([]);
		expect(result.bulk_process_id).toBeNull();
		expect(existsSync(staged)).toBe(true);
		// no suffixed copy was left behind for the first target either
		expect(existsSync(join(stagingDir(USER_ID, KEY_DIR), `${TOKEN}-p2_${first}.jpg`))).toBe(false);
	}, 60_000);

	test('P3 control: the same two-target run without the bad role imports into BOTH', async () => {
		const fileName = `${TOKEN}-p3.jpg`;
		const first = await scratchRecord(fileName);
		const second = await scratchRecord(fileName);
		const caller = await scratchRecord();
		stage(`${TOKEN}-p3.jpg`);
		const result = await runImport(matchRequest(fileName, `${TOKEN}-p3.jpg`, { callerId: caller }));
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(await mediaOf(first)).not.toBeNull();
		expect(await mediaOf(second)).not.toBeNull();
		expect(result.bulk_process_id).not.toBeNull();
	}, 120_000);

	test('P4 two matched targets, a form VALUE the save door refuses: refused before the FIRST ingest — neither target holds media, nothing saved (review fold)', async () => {
		// Authorization passes (a member of the section, root writes it); the VALUE
		// is what the save refuses — a bare scalar for a number column. The save
		// door used to say so AFTER target 1's ingest.
		const fileName = `${TOKEN}-p4.jpg`;
		const first = await scratchRecord(fileName);
		const second = await scratchRecord(fileName);
		const caller = await scratchRecord();
		const staged = stage(`${TOKEN}-p4.jpg`);
		const request = matchRequest(fileName, `${TOKEN}-p4.jpg`, {
			callerId: caller,
			extra: [VALUE_ROLE],
		});
		request.components_temp_data = [{ ...VALUE_ROLE, entries: ['not an item'] }];
		const result = await runImport(request);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(fileName);
		expect(await mediaOf(first)).toBeNull();
		expect(await mediaOf(second)).toBeNull();
		// the rehearsal rolled back: the caller-section filename role it ran first is gone
		expect(await filenameOf(caller)).toHaveLength(0);
		expect(await numberOf(caller)).toHaveLength(0);
		expect(result.bulk_process_id).toBeNull();
		expect(existsSync(staged)).toBe(true);
	}, 60_000);

	test('P5 control: the same run with a value the door stores imports into BOTH and saves the value once', async () => {
		const fileName = `${TOKEN}-p5.jpg`;
		const first = await scratchRecord(fileName);
		const second = await scratchRecord(fileName);
		const caller = await scratchRecord();
		stage(`${TOKEN}-p5.jpg`);
		const request = matchRequest(fileName, `${TOKEN}-p5.jpg`, {
			callerId: caller,
			extra: [VALUE_ROLE],
		});
		request.components_temp_data = [{ ...VALUE_ROLE, entries: [{ value: 7 }] }];
		const result = await runImport(request);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toHaveLength(0);
		expect(result.imported).toBe(1);
		expect(await mediaOf(first)).not.toBeNull();
		expect(await mediaOf(second)).not.toBeNull();
		const numbers = (await numberOf(caller)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
		expect(result.bulk_process_id).not.toBeNull();
		// The rehearsal left NO trace: every Time Machine row of the caller's role
		// components belongs to the run (a committed rehearsal would add rows the
		// run's revert never undoes).
		const audit = (await sql.unsafe(
			`SELECT bulk_process_id FROM matrix_time_machine
			  WHERE section_tipo = $1 AND section_id = $2 AND tipo = ANY($3::text[])`,
			[SECTION, caller, [NUMBER, FILENAME]],
		)) as { bulk_process_id: number | null }[];
		expect(audit.length).toBeGreaterThan(0);
		for (const row of audit) expect(row.bulk_process_id).toBe(result.bulk_process_id);
	}, 120_000);

	test('P6 two matched targets + a target_date role: the capture date is read OUTSIDE the rehearsal transaction, once (RCZ-132)', async () => {
		// The date reader spawns a subprocess; it refuses to run inside a transaction
		// (internal.invariant). The rehearsal used to read it per target INSIDE its
		// rolled-back transaction, holding every target row lock taken so far.
		const fileName = `${TOKEN}-p6.jpg`;
		const first = await scratchRecord(fileName);
		const second = await scratchRecord(fileName);
		const caller = await scratchRecord();
		stage(`${TOKEN}-p6.jpg`);
		// Every call of the date reader, and whether a transaction was open at it —
		// the outcome itself, whatever guard the handler keeps (review fold).
		const reads: boolean[] = [];
		const reader = spyOn(fileDate, 'getMediaFileDate').mockImplementation(async () => {
			reads.push(isInTransaction());
			return { year: 1987, month: 6, day: 5 };
		});
		let result: ImportData;
		try {
			result = await runImport(
				matchRequest(fileName, `${TOKEN}-p6.jpg`, { callerId: caller, extra: [DATE_ROLE] }),
			);
		} finally {
			reader.mockRestore();
		}
		// ONE read for the file (not one per target, twice), never inside a transaction
		expect(reads).toEqual([false]);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(await mediaOf(first)).not.toBeNull();
		expect(await mediaOf(second)).not.toBeNull();
	}, 120_000);

	test('P6b the capture date is stored on EVERY matched record: the last one, and the only one (RDA-317)', async () => {
		const reader = spyOn(fileDate, 'getMediaFileDate').mockImplementation(async () => ({
			year: 1987,
			month: 6,
			day: 5,
		}));
		try {
			for (const matches of [1, 2]) {
				const fileName = `${TOKEN}-p6b${matches}.jpg`;
				const targets: number[] = [];
				for (let n = 0; n < matches; n++) targets.push(await scratchRecord(fileName));
				stage(fileName);
				// launched from ANOTHER section: a role in the caller's own one writes the caller
				const result = await runImport({
					...matchRequest(fileName, fileName, { extra: [DATE_ROLE] }),
					section_tipo: THIRD_SECTION,
				});
				expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
				for (const id of targets) {
					expect(await yearsOf(id), `${matches} match(es), record ${id}`).toEqual([1987]);
				}
			}
		} finally {
			reader.mockRestore();
		}
	}, 120_000);

	test('P7 two matched targets, the staged upload GONE: the file is refused with its own sentence before any copy (RCZ-152)', async () => {
		// A copy of a missing source threw the filesystem's own text (server paths);
		// the check before the copy loop answers tool.target_not_found, public sentence.
		const fileName = `${TOKEN}-p7.jpg`;
		const first = await scratchRecord(fileName);
		const second = await scratchRecord(fileName);
		const caller = await scratchRecord();
		// nothing staged under this tmp name
		const result = await runImport(matchRequest(fileName, `${TOKEN}-p7.jpg`, { callerId: caller }));
		expect(result.imported).toBe(0);
		expect(result.errors).toEqual([
			`${fileName}: The uploaded file '${fileName}' is no longer staged — upload it again`,
		]);
		expect(await mediaOf(first)).toBeNull();
		expect(await mediaOf(second)).toBeNull();
		expect(result.bulk_process_id).toBeNull();
	});

	test('D1 a ddo_map longer than one request array may be: refused whole, before anything (request.invalid_options)', async () => {
		const target = await scratchRecord();
		const staged = stage(`${TOKEN}-d1.jpg`);
		const limit = requestStructureLimits().maxArray;
		const filler = Array.from({ length: limit }, () => ({}));
		const refusal = await refusalOf(
			runImport(preMatched(target, `${TOKEN}-d1.jpg`, [filenameRole, ...filler])),
		);
		expect(refusal.code).toBe('request.invalid_options');
		expect(refusal.message).toContain(`at most ${limit}`);
		expect(await filenameOf(target)).toHaveLength(0);
		expect(await mediaOf(target)).toBeNull();
		expect(existsSync(staged)).toBe(true);
	}, 60_000);

	test('D2 control: a ddo_map of exactly the bound runs (the bound is not one short)', async () => {
		const target = await scratchRecord();
		stage(`${TOKEN}-d2.jpg`);
		const limit = requestStructureLimits().maxArray;
		const filler = Array.from({ length: limit - 2 }, () => ({}));
		const result = await runImport(
			preMatched(target, `${TOKEN}-d2.jpg`, [filenameRole, ...filler]),
		);
		expect(result.imported).toBe(1);
		expect(await mediaOf(target)).not.toBeNull();
	}, 120_000);

	/** A pre-matched, non-match (section_resource) request into `target` with `roles`. */
	const preMatched = (target: number, tmpName: string, roles: Record<string, unknown>[]) => ({
		section_tipo: SECTION,
		tipo: MEDIA,
		key_dir: KEY_DIR,
		tool_config: {
			import_mode: 'section_resource',
			ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }, ...roles],
		},
		files_data: [{ name: tmpName, tmp_name: tmpName, section_id: target }],
	});
	const filenameRole = { role: 'target_filename', tipo: FILENAME, section_tipo: SECTION };

	test('R1 setComponentsData: a refused SECOND role leaves the FIRST unwritten (authorize all, then write)', async () => {
		const target = await scratchRecord();
		stage(`${TOKEN}-r1.jpg`);
		const result = await runImport(
			preMatched(target, `${TOKEN}-r1.jpg`, [filenameRole, THIRD_ROLE]),
		);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(`lives in '${THIRD_SECTION}'`);
		expect(await filenameOf(target)).toEqual([]);
		expect(await mediaOf(target)).toBeNull();
		expect(result.bulk_process_id).toBeNull();
	}, 60_000);

	test('R2 control: the same map without the bad role writes the filename role', async () => {
		const target = await scratchRecord();
		stage(`${TOKEN}-r2.jpg`);
		const result = await runImport(preMatched(target, `${TOKEN}-r2.jpg`, [filenameRole]));
		expect(result.imported).toBe(1);
		const names = (await filenameOf(target)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual([`${TOKEN}-r2.jpg`]);
		expect(await mediaOf(target)).not.toBeNull();
	}, 120_000);
	/** test3's self-target component_portal — the 'default' import mode links the born media record here. */
	const PORTAL = 'test80';

	/** The host's portal locators' section_ids (empty: no child linked). */
	async function portalChildrenOf(host: number): Promise<number[]> {
		const record = await readMatrixRecord('matrix_test', SECTION, host);
		const relation = (record?.columns.relation ?? {}) as Record<string, { section_id?: unknown }[]>;
		return (relation[PORTAL] ?? []).map((locator) => Number(locator.section_id));
	}

	/** The highest test3 id the counter has issued (a rolled-back child may have taken one). */
	async function test3Ceiling(): Promise<number> {
		const rows = (await sql.unsafe(
			'SELECT coalesce(max(section_id), 0)::int AS id FROM matrix_test WHERE section_tipo = $1',
			[SECTION],
		)) as { id: number }[];
		return rows[0]?.id ?? 0;
	}

	/** A 'default'-mode (portal) request onto `host`: filename role, then the number role. */
	const portalRequest = (host: number, tmpName: string, numberEntries: unknown[]) => ({
		section_tipo: SECTION,
		section_id: host,
		tipo: PORTAL,
		key_dir: KEY_DIR,
		tool_config: {
			import_mode: 'default',
			ddo_map: [
				{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
				filenameRole,
				VALUE_ROLE,
			],
		},
		components_temp_data: [{ ...VALUE_ROLE, entries: numberEntries }],
		files_data: [{ name: tmpName, tmp_name: tmpName }],
	});

	test('R3 a portal import whose LATER role value the door refuses: the host link and the earlier role roll back with it (RCZ-117)', async () => {
		// Owner ruling 2026-12-17 (b): the portal add (a born child + the host's
		// locator) and every role write are ONE transaction. They used to commit one
		// by one: the refused number left the child, the link and the filename behind.
		const host = await scratchRecord();
		const staged = stage(`${TOKEN}-r3.jpg`);
		const before = await test3Ceiling();
		const result = await runImport(portalRequest(host, `${TOKEN}-r3.jpg`, ['not an item']));
		const after = await test3Ceiling();
		// a child the counter issued and that survived goes to the sweep (red runs only)
		for (let id = before + 1; id <= after; id++) {
			if ((await readMatrixRecord('matrix_test', SECTION, id)) !== null) scratchIds.push(id);
		}
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(`${TOKEN}-r3.jpg`);
		expect(await portalChildrenOf(host)).toEqual([]);
		expect(await filenameOf(host)).toEqual([]);
		expect(await numberOf(host)).toEqual([]);
		// no child record survives (a committed add_new_element would hold one)
		for (let id = before + 1; id <= after; id++) {
			expect(await readMatrixRecord('matrix_test', SECTION, id), `child ${id}`).toBeNull();
		}
		expect(existsSync(staged)).toBe(true);
		// the run was minted before the transaction (the portal add writes) and
		// survives the rollback EMPTY: no Time Machine row carries it
		const run = mustGet(result.bulk_process_id, 'the run minted before the transaction');
		const carried = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE bulk_process_id = $1',
			[run],
		)) as { n: number }[];
		expect(carried[0]?.n).toBe(0);
	}, 60_000);

	test('R4 control: the same portal import with a value the door stores links the child and writes both roles', async () => {
		const host = await scratchRecord();
		stage(`${TOKEN}-r4.jpg`);
		const result = await runImport(portalRequest(host, `${TOKEN}-r4.jpg`, [{ value: 7 }]));
		const children = await portalChildrenOf(host);
		scratchIds.push(...children);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(children).toHaveLength(1);
		expect(await mediaOf(mustGet(children[0], 'child'))).not.toBeNull();
		const names = (await filenameOf(host)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual([`${TOKEN}-r4.jpg`]);
		const numbers = (await numberOf(host)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
	}, 120_000);

	test('R5 no portal: a later role VALUE the door refuses leaves the earlier filename role unwritten and mints no run (RCZ-117)', async () => {
		const target = await scratchRecord();
		const staged = stage(`${TOKEN}-r5.jpg`);
		const request = preMatched(target, `${TOKEN}-r5.jpg`, [filenameRole, VALUE_ROLE]);
		const result = await runImport({
			...request,
			components_temp_data: [{ ...VALUE_ROLE, entries: ['not an item'] }],
		});
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(`${TOKEN}-r5.jpg`);
		expect(await filenameOf(target)).toEqual([]);
		expect(await numberOf(target)).toEqual([]);
		expect(await mediaOf(target)).toBeNull();
		expect(result.bulk_process_id).toBeNull();
		expect(existsSync(staged)).toBe(true);
	}, 60_000);
	test('R6 a portal import + a target_date role: the capture date is read once, OUTSIDE the file transaction', async () => {
		const host = await scratchRecord();
		stage(`${TOKEN}-r6.jpg`);
		const request = portalRequest(host, `${TOKEN}-r6.jpg`, [{ value: 7 }]);
		(request.tool_config.ddo_map as unknown[]).push(DATE_ROLE);
		const reads: boolean[] = [];
		const reader = spyOn(fileDate, 'getMediaFileDate').mockImplementation(async () => {
			reads.push(isInTransaction());
			return null;
		});
		let result: ImportData;
		try {
			result = await runImport(request);
		} finally {
			reader.mockRestore();
		}
		const children = await portalChildrenOf(host);
		scratchIds.push(...children);
		expect(reads).toEqual([false]);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(children).toHaveLength(1);
	}, 120_000);

	/** A test processor: one copy of the upload, added through PORTAL on the host (importIntoPortal). */
	const PROCESSOR = 'zz_rcz117_split';
	/** The `section_id` every test processor was handed, in call order. */
	const processorHosts: unknown[] = [];
	registerFileProcessor(PROCESSOR, async (input) => {
		processorHosts.push(input.section_id);
		const source = String(input.file_path);
		const tmpName = `${String(input.file_name).replace(/\.jpg$/, '')}_out.jpg`;
		copyFileSync(source, join(stagingDir(USER_ID, KEY_DIR), tmpName));
		return {
			ok: true,
			message: '',
			outputs: [{ tmpName, fileName: tmpName, portalComponentTipo: PORTAL }],
		};
	});

	/** A processor-flow request onto `host` (default mode): filename role, then the number role. */
	const processorRequest = (host: number, name: string, numberEntries: unknown[]) => {
		const request = portalRequest(host, name, numberEntries);
		(request.tool_config as Record<string, unknown>).file_processor = [
			{ function_name: PROCESSOR },
		];
		request.files_data = [
			{ name, tmp_name: name, extension: 'jpg', file_processor: PROCESSOR } as never,
		];
		return request;
	};

	test("R7 the file-processor path: a refused later VALUE rolls back the processor output's child, the link and the filename (RCZ-117)", async () => {
		const host = await scratchRecord();
		const staged = stage(`${TOKEN}-r7.jpg`);
		const before = await test3Ceiling();
		const result = await runImport(processorRequest(host, `${TOKEN}-r7.jpg`, ['not an item']));
		const after = await test3Ceiling();
		for (let id = before + 1; id <= after; id++) {
			if ((await readMatrixRecord('matrix_test', SECTION, id)) !== null) scratchIds.push(id);
		}
		expect(result.imported).toBe(0);
		expect(result.errors.length).toBeGreaterThan(0);
		expect(await portalChildrenOf(host)).toEqual([]);
		expect(await filenameOf(host)).toEqual([]);
		expect(await numberOf(host)).toEqual([]);
		for (let id = before + 1; id <= after; id++) {
			expect(await readMatrixRecord('matrix_test', SECTION, id), `child ${id}`).toBeNull();
		}
		expect(existsSync(staged)).toBe(true);
	}, 60_000);

	test('R8 control: the processor path with a stored value links the output and writes both roles', async () => {
		const host = await scratchRecord();
		const source = stage(`${TOKEN}-r8.jpg`);
		const handed = processorHosts.length;
		const result = await runImport(processorRequest(host, `${TOKEN}-r8.jpg`, [{ value: 7 }]));
		// an EXISTING host: the processor is handed its id
		expect(processorHosts.slice(handed)).toEqual([host]);
		const children = await portalChildrenOf(host);
		scratchIds.push(...children);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(children).toHaveLength(1);
		const names = (await filenameOf(host)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual([`${TOKEN}-r8.jpg`]);
		const numbers = (await numberOf(host)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
		// RDA-728: the outputs took the source's place — it is no pending file any more
		expect(existsSync(source)).toBe(false);
	}, 120_000);

	test('R19 a stopped run says so, names the files it left and keeps the Values form (RDA-768)', async () => {
		const names = ['a', 'b', 'c'].map((n) => `${TOKEN}-r19${n}.jpg`);
		for (const name of names) stage(name);
		const job = new AbortController();
		const cleared = spyOn(temporalStore, 'clearTemporalScratch');
		try {
			const before = await test3Ceiling();
			const result = await runImport(createdHostRequest(names, [{ value: 7 }]), {
				signal: job.signal,
				publishProgress: () => job.abort(), // published once the first file settled
			});
			await survivorsSince(before);
			expect(result).toMatchObject({
				imported: 1,
				stopped: true,
				files_not_reached: [names[1], names[2]],
			});
			expect(result.summary).toStartWith('Stopped. Imported 1 of 3');
			expect(cleared).not.toHaveBeenCalled();
		} finally {
			cleared.mockRestore();
		}
	}, 120_000);

	test('R20 a matched file with two targets never writes its copy over another upload (RDA-700)', async () => {
		const fileName = `${TOKEN}-r20.jpg`;
		const [first, second] = [await scratchRecord(fileName), await scratchRecord(fileName)];
		const caller = await scratchRecord();
		const staged = stage(fileName);
		const [low, high] = [Math.min(first, second), Math.max(first, second)];
		// the operator's own upload, under the name either copy would take
		const others = [low, high].map((id) => stage(`${TOKEN}-r20_${id}.jpg`));
		for (const other of others) writeFileSync(other, 'another upload');
		const result = await runImport(matchRequest(fileName, fileName, { callerId: caller }));
		expect(result.imported).toBe(1);
		expect(await mediaOf(first)).not.toBeNull();
		expect(await mediaOf(second)).not.toBeNull();
		expect(others.map((other) => readFileSync(other, 'utf8'))).toEqual([
			'another upload',
			'another upload',
		]);
		expect(existsSync(staged)).toBe(false);
		// no generated copy stays staged either
		const left = readdirSync(stagingDir(USER_ID, KEY_DIR)).filter((n) => n.includes('-r20'));
		expect(left.sort()).toEqual(others.map((other) => basename(other)).sort());
	}, 120_000);

	test('R9 a birth the file transaction rolled back is forgotten: the handed-back id is probed for scope when a later file names it', async () => {
		// File 1 links a child (the counter's next id N) and is refused by value: the
		// child rolls back, N returns to the counter. Another create takes N (here,
		// right before file 2's existence read of N). File 2 names N by its filename
		// (enumerate): N is an EXISTING record now — someone else's — and must be
		// asked the record-scope rule, never admitted as "born in this run".
		const host = await scratchRecord();
		const first = `${TOKEN}-r9a.jpg`;
		const reissued = (await currentCounterFloor('matrix_test', SECTION)) + 1;
		const second = `${reissued}-${TOKEN}-r9b.jpg`;
		stage(first);
		stage(second);
		const before = await test3Ceiling();
		// every portal child born INSIDE a transaction (file 1's must be N)
		const bornInside: number[] = [];
		const originalSave = saveModule.saveComponentData;
		const saver = spyOn(saveModule, 'saveComponentData').mockImplementation(async (options) => {
			const outcome = await originalSave(options);
			const created = (outcome as { created_section_id?: number }).created_section_id;
			if (created != null && isInTransaction()) bornInside.push(created);
			return outcome;
		});
		const original = matrixModule.readMatrixRecord;
		let taken = false;
		const reader = spyOn(matrixModule, 'readMatrixRecord').mockImplementation(
			async (table, sectionTipo, sectionId, ...rest) => {
				if (!taken && sectionTipo === SECTION && sectionId === reissued && !isInTransaction()) {
					taken = true;
					await createSectionRecord(SECTION, USER_ID, new Date(), reissued);
					scratchIds.push(reissued);
				}
				return original(table, sectionTipo, sectionId, ...rest);
			},
		);
		const probed: string[] = [];
		const probe = spyOn(recordScope, 'assertRecordWriteTarget').mockImplementation(
			async (sectionTipo: string, sectionId: number, _principal: unknown, door?: string) => {
				probed.push(`${sectionTipo}/${sectionId} ${door}`);
			},
		);
		let result: ImportData;
		try {
			result = await runImport({
				section_tipo: SECTION,
				tipo: MEDIA,
				key_dir: KEY_DIR,
				tool_config: {
					import_mode: 'section',
					import_file_name_mode: 'enumerate',
					ddo_map: [
						{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
						{ role: 'component_option', tipo: PORTAL, section_tipo: SECTION },
						filenameRole,
						VALUE_ROLE,
					],
				},
				components_temp_data: [{ ...VALUE_ROLE, entries: ['not an item'] }],
				files_data: [
					{ name: first, tmp_name: first, section_id: host, component_option: PORTAL },
					{ name: second, tmp_name: second, component_option: PORTAL },
				],
			});
		} finally {
			reader.mockRestore();
			probe.mockRestore();
			saver.mockRestore();
			// red runs: whatever this leg left at test3 goes to the sweep
			for (let id = before + 1; id <= (await test3Ceiling()); id++) {
				if (
					!scratchIds.includes(id) &&
					(await readMatrixRecord('matrix_test', SECTION, id)) !== null
				) {
					scratchIds.push(id);
				}
			}
		}
		// the situation was built: file 1 was refused by value AFTER its child took N
		// (a birth inside the transaction), N went back, another create took it
		expect(result.errors.some((line) => line.startsWith(`${first}: `))).toBe(true);
		expect(bornInside[0]).toBe(reissued);
		expect(taken).toBe(true);
		// the RECORD binding's own probe (assertWritableRecord's door) — the role writes'
		// authorization probes the record under their own doors whatever the memo says
		expect(probed).toContain(`${SECTION}/${reissued} tool_import_files.import_files`);
	}, 120_000);
	/** The test3 records above `before` that exist now (every one goes to the sweep). */
	async function survivorsSince(before: number): Promise<number[]> {
		const survivors: number[] = [];
		for (let id = before + 1; id <= (await test3Ceiling()); id++) {
			if ((await readMatrixRecord('matrix_test', SECTION, id)) !== null) survivors.push(id);
		}
		for (const id of survivors) if (!scratchIds.includes(id)) scratchIds.push(id);
		return survivors;
	}

	/** A section-mode request with NO caller record: the import creates each file's host. */
	const createdHostRequest = (
		names: string[],
		numberEntries: unknown[],
		options: { nameMode?: string; processor?: string } = {},
	) => ({
		section_tipo: SECTION,
		tipo: MEDIA,
		key_dir: KEY_DIR,
		tool_config: {
			import_mode: 'section',
			...(options.nameMode === undefined ? {} : { import_file_name_mode: options.nameMode }),
			ddo_map: [
				{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
				{ role: 'component_option', tipo: PORTAL, section_tipo: SECTION },
				filenameRole,
				VALUE_ROLE,
			],
			...(options.processor === undefined
				? {}
				: { file_processor: [{ function_name: options.processor }] }),
		},
		components_temp_data: [{ ...VALUE_ROLE, entries: numberEntries }],
		files_data: names.map((name) => ({
			name,
			tmp_name: name,
			component_option: PORTAL,
			...(options.processor === undefined
				? {}
				: { extension: 'jpg', file_processor: options.processor }),
		})),
	});

	/**
	 * Refuse the `nth` save of the number role (1-based) as the save door refuses a
	 * value (record.save_failed, inside the file's transaction); every other save runs.
	 */
	function refuseNumberSave(nth: number): { restore: () => void; refusedOn: number[] } {
		const original = saveModule.saveComponentData;
		const refusedOn: number[] = [];
		let seen = 0;
		const spy = spyOn(saveModule, 'saveComponentData').mockImplementation(async (options) => {
			if (options.componentTipo === NUMBER && ++seen === nth) {
				refusedOn.push(options.sectionId);
				throw new DedaloError('record.save_failed', {
					coordinates: { tool: 'tool_import_files', tipo: NUMBER },
					message: 'refused by the gate',
				});
			}
			return original(options);
		});
		return { restore: () => spy.mockRestore(), refusedOn };
	}

	/** A copy of `ids`, ascending. */
	const ascending = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

	/** The one created host among `survivors` (the record whose portal holds children). */
	async function hostAmong(survivors: number[]): Promise<number> {
		const hosts: number[] = [];
		for (const id of survivors) if ((await portalChildrenOf(id)).length > 0) hosts.push(id);
		expect(hosts).toHaveLength(1);
		return mustGet(hosts[0], 'the created host');
	}

	test('R10 an "Add images" import refused by value leaves NO host record: the creation joins the file transaction (RCZ-117)', async () => {
		// Coordinator ruling 2026-12-17 (after the owner's (b)): the host the import
		// creates for the file (section mode, no caller record) is created INSIDE the
		// file's transaction, so a refused value rolls it back with the child, the
		// link and the roles. It used to commit before the transaction and survive.
		const name = `${TOKEN}-r10.jpg`;
		const staged = stage(name);
		const before = await test3Ceiling();
		const result = await runImport(createdHostRequest([name], ['not an item']));
		const survivors = await survivorsSince(before);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain(name);
		expect(survivors).toEqual([]);
		expect(existsSync(staged)).toBe(true);
		// the run, minted before the transaction (it creates the host), survives EMPTY
		const run = mustGet(result.bulk_process_id, 'the run minted before the transaction');
		const carried = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE bulk_process_id = $1',
			[run],
		)) as { n: number }[];
		expect(carried[0]?.n).toBe(0);
	}, 60_000);

	test('R11 control: the same "Add images" import with a stored value creates the host, links the child, writes both roles', async () => {
		const name = `${TOKEN}-r11.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const result = await runImport(createdHostRequest([name], [{ value: 7 }]));
		const survivors = await survivorsSince(before);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		const host = await hostAmong(survivors);
		const children = await portalChildrenOf(host);
		expect(children).toHaveLength(1);
		expect(ascending(survivors)).toEqual(ascending([host, ...children]));
		expect(await mediaOf(mustGet(children[0], 'child'))).not.toBeNull();
		const names = (await filenameOf(host)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual([name]);
		const numbers = (await numberOf(host)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
	}, 120_000);

	test("R12 'named': a group's first file refused by value takes its host with it — the group's next file creates the host anew", async () => {
		// The group remembers its host only once the file COMMITTED: remembered at the
		// create, the next file would bind a record the rollback removed.
		const first = `${TOKEN}-r12-a.jpg`;
		const second = `${TOKEN}-r12-b.jpg`;
		stage(first);
		stage(second);
		const before = await test3Ceiling();
		const refusal = refuseNumberSave(1);
		let result: ImportData;
		try {
			result = await runImport(
				createdHostRequest([first, second], [{ value: 7 }], { nameMode: 'named' }),
			);
		} finally {
			refusal.restore();
		}
		const survivors = await survivorsSince(before);
		// the situation: file 1's number save was refused, on the host it created
		expect(refusal.refusedOn).toHaveLength(1);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.startsWith(`${first}: `)).toBe(true);
		expect(result.imported).toBe(1);
		// ONE host — file 2's — holding file 2's child and roles, nothing of file 1
		const host = await hostAmong(survivors);
		const children = await portalChildrenOf(host);
		expect(children).toHaveLength(1);
		expect(ascending(survivors)).toEqual(ascending([host, ...children]));
		const names = (await filenameOf(host)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual([second]);
		const numbers = (await numberOf(host)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
		// born by its own create: the host's creation row carries the run
		const created = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM matrix_time_machine
			  WHERE section_tipo = $1 AND section_id = $2 AND bulk_process_id = $3 AND tipo = $1`,
			[SECTION, host, mustGet(result.bulk_process_id, 'the run')],
		)) as { n: number }[];
		expect(created[0]?.n).toBe(1);
	}, 120_000);

	test("R13 'enumerate', a FREE id: the value refused ON the host born at the id — no record there, the counter where it was, the run empty", async () => {
		const free = (await currentCounterFloor('matrix_test', SECTION)) + 1;
		const name = `${free}-${TOKEN}-r13.jpg`;
		stage(name);
		const floor = await currentCounterFloor('matrix_test', SECTION);
		const before = await test3Ceiling();
		const refusal = refuseNumberSave(1);
		let result: ImportData;
		try {
			result = await runImport(
				createdHostRequest([name], [{ value: 7 }], { nameMode: 'enumerate' }),
			);
		} finally {
			refusal.restore();
		}
		const survivors = await survivorsSince(before);
		// the situation: the number save ran on the record the transaction bore at `free`
		expect(refusal.refusedOn).toEqual([free]);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.startsWith(`${name}: `)).toBe(true);
		expect(await readMatrixRecord('matrix_test', SECTION, free)).toBeNull();
		expect(survivors).toEqual([]);
		expect(await currentCounterFloor('matrix_test', SECTION)).toBe(floor);
		const run = mustGet(result.bulk_process_id, 'the run minted before the transaction');
		const carried = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE bulk_process_id = $1',
			[run],
		)) as { n: number }[];
		expect(carried[0]?.n).toBe(0);
	}, 60_000);

	test("R13c control: the same 'enumerate' file with a stored value creates the record AT the id, the number written", async () => {
		const free = (await currentCounterFloor('matrix_test', SECTION)) + 1;
		const name = `${free}-${TOKEN}-r13c.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const result = await runImport(
			createdHostRequest([name], [{ value: 7 }], { nameMode: 'enumerate' }),
		);
		const survivors = await survivorsSince(before);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(await hostAmong(survivors)).toBe(free);
		const numbers = (await numberOf(free)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
	}, 120_000);

	/** A test processor that SPLITS the upload in two, both added through PORTAL on the host. */
	const PAIR = 'zz_rcz117_pair';
	/** The same split, whose FIRST output it never stages (its ingest fails after the commit). */
	const PAIR_GONE = 'zz_rcz117_pair_gone';
	/** The same split staging NEITHER output (every ingest fails after the commit). */
	const PAIR_NONE = 'zz_rcz117_pair_none';
	/** The same split, whose outputs are of a format the image component does not take. */
	const PAIR_TXT = 'zz_rda1707_pair_txt';
	/** A split whose outputs name NO portal (the host's own media), the first never staged. */
	const PAIR_HOST_GONE = 'zz_rcz117_pair_host_gone';
	for (const [name, staged, portal, ext] of [
		[PAIR, [true, true], true, 'jpg'],
		[PAIR_GONE, [false, true], true, 'jpg'],
		[PAIR_NONE, [false, false], true, 'jpg'],
		[PAIR_TXT, [true, true], true, 'txt'],
		[PAIR_HOST_GONE, [false, true], false, 'jpg'],
	] as const) {
		registerFileProcessor(name, async (input) => {
			processorHosts.push(input.section_id);
			const source = String(input.file_path);
			const stem = String(input.file_name).replace(/\.jpg$/, '');
			const outputs = ['_obverse', '_reverse'].map((suffix, index) => {
				const tmpName = `${stem}${suffix}.${ext}`;
				if (staged[index]) copyFileSync(source, join(stagingDir(USER_ID, KEY_DIR), tmpName));
				return portal
					? { tmpName, fileName: tmpName, portalComponentTipo: PORTAL }
					: { tmpName, fileName: tmpName };
			});
			return { ok: true, message: '', outputs };
		});
	}

	/** The staged files whose name starts with `stem`. */
	const stagedOf = (stem: string): string[] =>
		readdirSync(stagingDir(USER_ID, KEY_DIR)).filter((entry) => entry.startsWith(`${stem}`));

	test('R14 a processor that splits the upload, on a host the import creates: the SECOND output refused by value rolls back the host and BOTH children (one transaction per upload)', async () => {
		const name = `${TOKEN}-r14.jpg`;
		const staged = stage(name);
		const before = await test3Ceiling();
		const refusal = refuseNumberSave(2);
		const handed = processorHosts.length;
		let result: ImportData;
		try {
			result = await runImport(createdHostRequest([name], [{ value: 7 }], { processor: PAIR }));
		} finally {
			refusal.restore();
		}
		const survivors = await survivorsSince(before);
		// the situation: output 1's roles saved, output 2's number refused
		expect(refusal.refusedOn).toHaveLength(1);
		// a host the import creates does not exist while the processor runs: no id
		expect(processorHosts.slice(handed)).toEqual([null]);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.startsWith(`${name}: `)).toBe(true);
		expect(survivors).toEqual([]);
		expect(existsSync(staged)).toBe(true);
		// RDA-1642: the split's files are gone (a retry splits again), the photo stays
		expect(stagedOf(`${TOKEN}-r14`)).toEqual([name]);
	}, 60_000);

	test('R14b a split whose outputs the image component does not take is refused before any record is written', async () => {
		const name = `${TOKEN}-r14b.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const result = await runImport(
			createdHostRequest([name], [{ value: 7 }], { processor: PAIR_TXT }),
		);
		expect(result.errors).toHaveLength(1);
		expect(result.imported).toBe(0);
		expect(await survivorsSince(before)).toEqual([]);
		expect(stagedOf(`${TOKEN}-r14b`)).toEqual([name]);
	}, 60_000);

	test('R15 control: the same split upload with no refusal creates ONE host holding both children', async () => {
		const name = `${TOKEN}-r15.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const handed = processorHosts.length;
		const result = await runImport(createdHostRequest([name], [{ value: 7 }], { processor: PAIR }));
		const survivors = await survivorsSince(before);
		expect(processorHosts.slice(handed)).toEqual([null]);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(2);
		const host = await hostAmong(survivors);
		const children = await portalChildrenOf(host);
		expect(children).toHaveLength(2);
		expect(ascending(survivors)).toEqual(ascending([host, ...children]));
	}, 120_000);

	test("R16 a split upload whose FIRST output's ingest fails after the commit: the second output is still ingested — the failure is its own line", async () => {
		// The children commit together; the ingests run after (disk work joins no
		// transaction). One failed ingest used to stop the loop: the next committed
		// child stayed linked with no media, and a retry added two more children.
		const name = `${TOKEN}-r16.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const result = await runImport(
			createdHostRequest([name], [{ value: 7 }], { processor: PAIR_GONE }),
		);
		const survivors = await survivorsSince(before);
		const stem = `${TOKEN}-r16`;
		expect(result.errors.filter((line) => !line.includes('derivative'))).toHaveLength(1);
		expect(result.errors[0]?.startsWith(`${stem}_obverse.jpg: `)).toBe(true);
		expect(result.imported).toBe(1);
		const host = await hostAmong(survivors);
		const [first, second] = await portalChildrenOf(host);
		expect(await mediaOf(mustGet(first, 'the first child'))).toBeNull();
		expect(await mediaOf(mustGet(second, 'the second child'))).not.toBeNull();
	}, 120_000);

	/** A section_resource request with NO caller record and no pre-match: the import creates the host. */
	const resourceHostRequest = (name: string, numberEntries: unknown[]) => ({
		section_tipo: SECTION,
		tipo: MEDIA,
		key_dir: KEY_DIR,
		tool_config: {
			import_mode: 'section_resource',
			ddo_map: [
				{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
				filenameRole,
				VALUE_ROLE,
			],
		},
		components_temp_data: [{ ...VALUE_ROLE, entries: numberEntries }],
		files_data: [{ name, tmp_name: name }],
	});

	test('R17 no portal, a host the import creates (section_resource): a refused value leaves no record, the run empty', async () => {
		const name = `${TOKEN}-r17.jpg`;
		const staged = stage(name);
		const before = await test3Ceiling();
		const result = await runImport(resourceHostRequest(name, ['not an item']));
		const survivors = await survivorsSince(before);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.startsWith(`${name}: `)).toBe(true);
		expect(survivors).toEqual([]);
		expect(existsSync(staged)).toBe(true);
		const run = mustGet(result.bulk_process_id, 'the run minted before the transaction');
		const carried = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE bulk_process_id = $1',
			[run],
		)) as { n: number }[];
		expect(carried[0]?.n).toBe(0);
	}, 60_000);

	test('R17c control: the same section_resource import with a stored value creates ONE record holding the media and both roles', async () => {
		const name = `${TOKEN}-r17c.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const result = await runImport(resourceHostRequest(name, [{ value: 7 }]));
		const survivors = await survivorsSince(before);
		expect(result.errors.filter((line) => !line.includes('derivative'))).toEqual([]);
		expect(result.imported).toBe(1);
		expect(survivors).toHaveLength(1);
		const record = mustGet(survivors[0], 'the created record');
		expect(await mediaOf(record)).not.toBeNull();
		const names = (await filenameOf(record)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual([name]);
		const numbers = (await numberOf(record)) as { value?: unknown }[];
		expect(numbers.map((item) => item.value)).toEqual([7]);
	}, 120_000);

	test('R18 a component_option the ddo_map does not declare: the file is skipped BEFORE any host exists — no record, no run', async () => {
		const name = `${TOKEN}-r18.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const request = createdHostRequest([name], [{ value: 7 }]);
		request.files_data = [{ name, tmp_name: name, component_option: 'test999' }] as never;
		const result = await runImport(request);
		const survivors = await survivorsSince(before);
		expect(result.imported).toBe(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain('empty target_ddo');
		expect(survivors).toEqual([]);
		expect(result.bulk_process_id).toBeNull();
	}, 60_000);

	test('R16b a split whose outputs BOTH fail their ingest: one line per output, no "produced no importable output" line', async () => {
		const name = `${TOKEN}-r16b.jpg`;
		stage(name);
		const before = await test3Ceiling();
		const result = await runImport(
			createdHostRequest([name], [{ value: 7 }], { processor: PAIR_NONE }),
		);
		const survivors = await survivorsSince(before);
		const stem = `${TOKEN}-r16b`;
		const lines = result.errors.filter((line) => !line.includes('derivative'));
		expect(lines).toHaveLength(2);
		expect(lines[0]?.startsWith(`${stem}_obverse.jpg: `)).toBe(true);
		expect(lines[1]?.startsWith(`${stem}_reverse.jpg: `)).toBe(true);
		expect(lines.some((line) => line.includes('produced no importable output'))).toBe(false);
		expect(result.imported).toBe(0);
		// the children committed (the ingests follow the commit) and hold no media
		const host = await hostAmong(survivors);
		const children = await portalChildrenOf(host);
		expect(children).toHaveLength(2);
		for (const child of children) expect(await mediaOf(child)).toBeNull();
	}, 120_000);

	test('R16c no-portal outputs on an EXISTING host (the rehearsed path), the first unstaged: its line, the second still ingested', async () => {
		const host = await scratchRecord();
		const name = `${TOKEN}-r16c.jpg`;
		stage(name);
		const handed = processorHosts.length;
		const result = await runImport({
			section_tipo: SECTION,
			tipo: MEDIA,
			key_dir: KEY_DIR,
			tool_config: {
				import_mode: 'section_resource',
				ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }, filenameRole],
				file_processor: [{ function_name: PAIR_HOST_GONE }],
			},
			files_data: [
				{
					name,
					tmp_name: name,
					section_id: host,
					extension: 'jpg',
					file_processor: PAIR_HOST_GONE,
				},
			],
		});
		const stem = `${TOKEN}-r16c`;
		expect(processorHosts.slice(handed)).toEqual([host]);
		const lines = result.errors.filter((line) => !line.includes('derivative'));
		expect(lines).toHaveLength(1);
		expect(lines[0]?.startsWith(`${stem}_obverse.jpg: `)).toBe(true);
		expect(result.imported).toBe(1);
		expect(await mediaOf(host)).not.toBeNull();
	}, 120_000);
});
