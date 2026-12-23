/**
 * tool_import_files FILL-WHEN-EMPTY DECIDES ON THE LOCKED ROW (RCD-40 twin).
 *
 * The finding (audit 2026-11-27 completeness critic): the target_filename and
 * target_date roles of setComponentsData read the destination record UNLOCKED
 * (readMatrixRecord, no transaction) to decide "fill only when empty", then
 * sent `set_data`. The destination may be a pre-existing record, so a human
 * save committed between the check and the write was OVERWRITTEN — breaking
 * the stated rule that re-importing never overwrites a manually edited value.
 *
 * THE INTERLEAVE (two connections, identity-proven, never a sleep): the
 * curator T2 holds an uncommitted save of the component; the door T1 runs and
 * must provably WAIT on T2's lock (`pg_blocking_pids` names T2 — the
 * anti-vacuity check, true before and after the fix: the old code waited in the
 * save); T2 commits; T1 finishes. The outcome is judged on the committed row.
 *
 * LEGS
 *   F1 target_filename: a concurrent curator value stands, the door writes nothing.
 *   F2 target_date: a concurrent curator date stands, the door writes nothing.
 *   F3 control: an empty record with no curator IS filled by both roles (the
 *      door writes at all — the date leg proves the media date reader ran).
 *   F4 control: an already-filled record is left alone (the plain skip).
 *   F5 a role naming a component_alias: what a curator filled in its TARGET stands (RDA-353).
 *
 * SITUATION: a `zzifl` scratch section (→ matrix_test) with one
 * component_input_text and one component_date; records created at runtime.
 * assertTestDatabase before the first write; the situation drop asserts zero
 * residue.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { setComponentsData } from '../../tools/tool_import_files/server/index.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const SECTION = 'zzifl1';
const FILENAME = 'zzifl2';
const DATE = 'zzifl3';
/** component_alias nodes of the two: their data is the target's. */
const FILENAME_ALIAS = 'zzifl4';
const DATE_ALIAS = 'zzifl5';
const TABLE = 'matrix_test';
const USER_ID = -1;

const SITUATION = situation({
	tld: 'zzifl',
	name: 'tool_import_files locked fill-when-empty',
	nodes: [
		{ tipo: SECTION, model: 'section', parent: 'dd14' },
		{ tipo: FILENAME, model: 'component_input_text', parent: SECTION },
		{ tipo: DATE, model: 'component_date', parent: SECTION },
		{
			tipo: FILENAME_ALIAS,
			model: 'component_alias',
			parent: SECTION,
			properties: { alias_of: FILENAME },
		},
		{ tipo: DATE_ALIAS, model: 'component_alias', parent: SECTION, properties: { alias_of: DATE } },
	],
});

/** A valid 2x2 JPEG: identify answers its %[date:modify] (file mtime) — a non-null date. */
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

const MEDIA_DIR = scratchDir('import_files_fill_locked');
const MEDIA_FILE = join(MEDIA_DIR, 'IMG_0001.jpg');

type Role = 'target_filename' | 'target_date';
const ROLE_TIPO: Record<Role, string> = { target_filename: FILENAME, target_date: DATE };
const CURATOR_VALUE: Record<Role, unknown> = {
	target_filename: { value: 'curator edited name', lang: 'lg-nolan' },
	target_date: { start: { year: 1999, month: 1, day: 2 } },
};

async function storedItems(sectionId: number, tipo: string): Promise<unknown[]> {
	const model = await getModelByTipo(tipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (column === null) throw new Error(`no column for '${tipo}'`);
	const rows = (await sql.unsafe(
		`SELECT "${column}"->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, tipo],
	)) as { items: unknown[] | null }[];
	if (rows.length === 0) throw new Error(`record ${sectionId} vanished`);
	return rows[0]?.items ?? [];
}

async function curatorSave(sectionId: number, role: Role): Promise<void> {
	const saved = await saveComponentData({
		componentTipo: ROLE_TIPO[role],
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [CURATOR_VALUE[role]] }],
		userId: USER_ID,
	});
	if (!saved.ok) throw new Error(`curator save refused: ${saved.message}`);
}

async function drive(sectionId: number, roles: Role[], tipos = ROLE_TIPO): Promise<void> {
	await setComponentsData({
		ddoMap: roles.map((role) => ({ role, tipo: tipos[role], section_tipo: SECTION })),
		sectionTipo: SECTION,
		sectionId,
		targetSectionTipo: SECTION,
		targetSectionId: sectionId,
		currentFileName: 'IMG_0001.jpg',
		mediaFilePath: MEDIA_FILE,
		targetComponentModel: 'component_image',
		componentsTempData: [],
		userId: USER_ID,
		principal: await resolvePrincipal(USER_ID),
		dataLang: 'lg-spa',
	});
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

/** T2 holds the curator save uncommitted; T1 runs the door and must wait on T2; T2 commits. */
async function interleave(sectionId: number, role: Role): Promise<boolean> {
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
		await curatorSave(sectionId, role);
		wrote();
		await hold;
	});
	await written;
	expect(curatorPid).toBeGreaterThan(0);
	const run = drive(sectionId, [role]);
	const blocked = await waitUntilBlockedBy(curatorPid, 20_000);
	release();
	await curator;
	await run;
	return blocked;
}

beforeAll(async () => {
	await assertTestDatabase('import_files_fill_when_empty_locked_native');
	await ensureSituation(SITUATION);
	expect<unknown>(await getMatrixTableFromTipo(SECTION)).toBe(TABLE);
	expect(await getModelByTipo(FILENAME)).toBe('component_input_text');
	expect(await getModelByTipo(DATE)).toBe('component_date');
	writeFileSync(MEDIA_FILE, BASE_JPEG);
}, 60_000);

afterAll(async () => {
	removeScratchDir(MEDIA_DIR);
	await sweepActivityRows(SECTION);
	expect(await countActivityRows(SECTION), 'zzifl activity residue').toBe(0);
	expect(await dropSituation(SITUATION), 'zzifl residue after drop').toBe(0);
});

describe('RCD-40 twin — import fill-when-empty is decided on the row under the lock', () => {
	test('F1 target_filename: a concurrent curator value stands', async () => {
		const id = await createSectionRecord(SECTION, USER_ID);
		const blocked = await interleave(id, 'target_filename');
		expect(blocked, 'the door never waited on the curator (vacuous interleave)').toBe(true);
		const items = (await storedItems(id, FILENAME)) as { value?: unknown }[];
		expect(items.map((item) => item.value)).toEqual(['curator edited name']);
	}, 30_000);

	test('F2 target_date: a concurrent curator date stands', async () => {
		const id = await createSectionRecord(SECTION, USER_ID);
		const blocked = await interleave(id, 'target_date');
		expect(blocked, 'the door never waited on the curator (vacuous interleave)').toBe(true);
		const items = (await storedItems(id, DATE)) as { start?: { year?: number } }[];
		expect(items.map((item) => item.start?.year)).toEqual([1999]);
	}, 30_000);

	test('F3 control: an empty record is filled by both roles', async () => {
		const id = await createSectionRecord(SECTION, USER_ID);
		await drive(id, ['target_filename', 'target_date']);
		const names = (await storedItems(id, FILENAME)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual(['IMG_0001.jpg']);
		const dates = (await storedItems(id, DATE)) as { start?: { year?: number } }[];
		expect(dates.length, 'the media date reader produced no date (identify missing?)').toBe(1);
		expect(dates[0]?.start?.year).toBeGreaterThan(2000);
	}, 30_000);

	test('F4 control: an already-filled record is left alone', async () => {
		const id = await createSectionRecord(SECTION, USER_ID);
		await curatorSave(id, 'target_filename');
		await curatorSave(id, 'target_date');
		await drive(id, ['target_filename', 'target_date']);
		const names = (await storedItems(id, FILENAME)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual(['curator edited name']);
		const dates = (await storedItems(id, DATE)) as { start?: { year?: number } }[];
		expect(dates.map((item) => item.start?.year)).toEqual([1999]);
	}, 30_000);

	test('F5 roles naming a component_alias: the curator values of the target stand; an empty one is filled', async () => {
		const aliases = { target_filename: FILENAME_ALIAS, target_date: DATE_ALIAS };
		const filled = await createSectionRecord(SECTION, USER_ID);
		await curatorSave(filled, 'target_filename');
		await curatorSave(filled, 'target_date');
		await drive(filled, ['target_filename', 'target_date'], aliases);
		const names = (await storedItems(filled, FILENAME)) as { value?: unknown }[];
		expect(names.map((item) => item.value)).toEqual(['curator edited name']);
		const dates = (await storedItems(filled, DATE)) as { start?: { year?: number } }[];
		expect(dates.map((item) => item.start?.year)).toEqual([1999]);

		const empty = await createSectionRecord(SECTION, USER_ID);
		await drive(empty, ['target_filename', 'target_date'], aliases);
		expect(await storedItems(empty, FILENAME)).toHaveLength(1);
		expect(await storedItems(empty, DATE)).toHaveLength(1);
	}, 30_000);
});
