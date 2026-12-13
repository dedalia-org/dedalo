/**
 * THE IMAGE_ID STEM RULES HOLD ON THE WHOLE-RECORD WRITE AND THE BIRTH TOO
 * (RCY-061 / RCX-089; record_write.ts §3i; WC-2026-11-12-image-id-media-file-stem
 * addendum 2026-12-13).
 *
 * C20 (a stem another live record holds is refused) and C22 (a stem is not
 * changed while files exist under it) ran only on the key-write entries. The
 * Time Machine section restore (persistRecordColumns) and the undelete
 * (persistRecordBirth) wrote the sibling unruled: two live records shared one
 * stem — one record's view showed the other's picture, and a later delete of
 * one moved the other's files away — or a stem changed under live files,
 * orphaning them.
 *
 * Legs:
 *   1. birth (undelete) of a record whose stem another LIVE record took since →
 *      media.stem_in_use, nothing inserted; through the Time Machine section
 *      restore door too.
 *   2. whole-record write moving to a stem another live record holds →
 *      media.stem_in_use, row unchanged.
 *   3. whole-record write changing (or DROPPING) the stem while a file exists
 *      under it → media.stem_locked, row unchanged.
 *   4. positive controls: an unchanged stem with files is written; a free
 *      stem with no files is written, stored TRIMMED.
 *
 * Scratch: TLD `zzswr` (dropped after), records created at runtime in
 * matrix_test; one file planted by path in the suite's marked media root and
 * removed by path.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { MATRIX_JSONB_COLUMNS } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import { buildMediaLocation } from '../../src/core/media/path.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	persistRecordBirth,
	persistRecordColumns,
} from '../../src/core/section_record/record_write.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { mustGet } from '../helpers/assert.ts';

const SECTION = 'zzswr1';
const IMAGE = 'zzswr3';
const STEM_SIBLING = 'zzswr4';
const TABLE = 'matrix_test';
const USER_ID = -1;
const image = mustGet(mediaTypeOf('component_image'), 'the component_image spec');
const RUN = `zzswr${String(process.pid)}`;

const SITUATION = situation({
	tld: 'zzswr',
	name: 'stem rules on the whole-record doors',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: 'zzswr2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: IMAGE,
			parent: 'zzswr2',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: 1000, image_id: STEM_SIBLING },
		},
		{ tipo: STEM_SIBLING, parent: 'zzswr2', model: 'component_input_text', order_number: 2 },
	],
});

const scratch: number[] = [];
const planted = new Set<string>();

async function mint(stem: string | null): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	scratch.push(id);
	if (stem !== null) await setStem(id, stem);
	return id;
}

async function setStem(sectionId: number, stem: string): Promise<void> {
	const result = await saveComponentData({
		componentTipo: STEM_SIBLING,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value: stem, lang: 'lg-nolan' }] }],
		userId: USER_ID,
	});
	expect(result.ok, result.message).toBe(true);
}

async function storedStem(sectionId: number): Promise<string | null | undefined> {
	const rows = (await sql.unsafe(
		`SELECT string->$3->0->>'value' AS stem FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, STEM_SIBLING],
	)) as { stem: string | null }[];
	return rows.length === 0 ? undefined : (rows[0]?.stem ?? null);
}

async function liveColumns(sectionId: number): Promise<Record<string, unknown>> {
	const list = MATRIX_JSONB_COLUMNS.map((column) => `"${column}"`).join(', ');
	const rows = (await sql.unsafe(
		`SELECT ${list} FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as Record<string, unknown>[];
	const row = mustGet(rows[0], 'the live row');
	return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
}

/** The columns with the sibling set to `stem` (or removed, `null`). */
function withStem(columns: Record<string, unknown>, stem: string | null): Record<string, unknown> {
	const string = { ...((columns.string as Record<string, unknown> | undefined) ?? {}) };
	if (stem === null) delete string[STEM_SIBLING];
	else string[STEM_SIBLING] = [{ id: 1, lang: 'lg-nolan', value: stem }];
	return { ...columns, string };
}

/** Plant one managed file under the record's CURRENT stem (the lock asks only that it exists). */
async function plantFile(sectionId: number): Promise<string> {
	const resolved = await resolveMediaPathOptions(IMAGE, SECTION, sectionId);
	const file = buildMediaLocation(
		image,
		{ componentTipo: IMAGE, sectionTipo: SECTION, sectionId, lang: null },
		'original',
		'jpg',
		resolved,
	).absolutePath;
	if (existsSync(file)) throw new Error(`refusing to adopt an existing file: ${file}`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, 'not-a-jpeg: the lock asks only whether the file exists');
	planted.add(file);
	return file;
}

async function codeOf(work: () => Promise<unknown>): Promise<string | null> {
	return work().then(
		() => null,
		(error: unknown) => (error as { code?: string }).code ?? String(error),
	);
}

const target = (sectionId: number) => ({ table: TABLE, sectionTipo: SECTION, sectionId });
const audit = { userId: USER_ID };
const derived = { actor: USER_ID };

beforeAll(async () => {
	await ensureSituation(SITUATION);
});

afterAll(async () => {
	for (const file of planted) rmSync(file, { force: true });
	if (scratch.length > 0) {
		await sql.unsafe(
			`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			[SECTION, scratch],
		);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
			[SECTION, scratch],
		);
	}
	await dropSituation(SITUATION);
});

describe('§3i on the birth (undelete)', () => {
	test('1a. an undelete whose stem another live record took since is refused — nothing inserted', async () => {
		const stem = `${RUN}_coin_a`;
		const x = await mint(stem);
		const snapshot = await liveColumns(x);
		await deleteSectionRecord(SECTION, x, USER_ID);
		const y = await mint(stem); // free again while X is gone: Y claims it
		expect(await storedStem(y)).toBe(stem);
		expect(
			await codeOf(() => persistRecordBirth(target(x), snapshot as never, false, derived)),
		).toBe('media.stem_in_use');
		expect(await storedStem(x), 'nothing inserted').toBeUndefined();
		// POSITIVE CONTROL: once Y lets the stem go, the undelete lands.
		await setStem(y, `${RUN}_coin_a_y`);
		expect(await persistRecordBirth(target(x), snapshot as never, false, derived)).not.toBeNull();
		expect(await storedStem(x)).toBe(stem);
	});

	test('1b. the Time Machine section restore door refuses it too', async () => {
		const stem = `${RUN}_coin_b`;
		const x = await mint(stem);
		await deleteSectionRecord(SECTION, x, USER_ID);
		await mint(stem);
		const rows = (await sql.unsafe(
			`SELECT id FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $1 ORDER BY id DESC LIMIT 1`,
			[SECTION, x],
		)) as { id: number }[];
		const deleteRow = mustGet(rows[0], 'the delete snapshot row');
		const code = await codeOf(async () =>
			toolTimeMachineApplyValue({
				principal: await resolvePrincipal(USER_ID),
				userId: USER_ID,
				options: {
					section_tipo: SECTION,
					section_id: x,
					tipo: SECTION,
					lang: 'lg-nolan',
					matrix_id: deleteRow.id,
				},
				background: false,
			} as never),
		);
		expect(code).toBe('media.stem_in_use');
		expect(await storedStem(x), 'not undeleted').toBeUndefined();
	});
});

describe('§3i on the whole-record write (section restore)', () => {
	test('2. moving to a stem another live record holds is refused, row unchanged', async () => {
		const x = await mint(`${RUN}_own_x`);
		await mint(`${RUN}_held_y`);
		const columns = withStem(await liveColumns(x), `${RUN}_held_y`);
		expect(
			await codeOf(() => persistRecordColumns(target(x), columns as never, audit, derived)),
		).toBe('media.stem_in_use');
		expect(await storedStem(x)).toBe(`${RUN}_own_x`);
	});

	test('3. changing or DROPPING the stem while a file exists under it is refused, row unchanged', async () => {
		const x = await mint(`${RUN}_locked`);
		const file = await plantFile(x);
		const live = await liveColumns(x);
		for (const next of [`${RUN}_locked_new`, null]) {
			expect(
				await codeOf(() =>
					persistRecordColumns(target(x), withStem(live, next) as never, audit, derived),
				),
				`stem → ${String(next)}`,
			).toBe('media.stem_locked');
			expect(await storedStem(x)).toBe(`${RUN}_locked`);
		}
		expect(existsSync(file)).toBe(true);
		// 4a. POSITIVE CONTROL: the same stem with files under it is no change — written.
		await persistRecordColumns(target(x), live as never, audit, derived);
		expect(await storedStem(x)).toBe(`${RUN}_locked`);
	});

	test('4b. POSITIVE CONTROL: a free stem with no files is written, stored TRIMMED', async () => {
		const x = await mint(`${RUN}_free`);
		const columns = withStem(await liveColumns(x), `  ${RUN}_free_moved `);
		await persistRecordColumns(target(x), columns as never, audit, derived);
		expect(await storedStem(x)).toBe(`${RUN}_free_moved`);
	});
});
