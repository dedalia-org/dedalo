/**
 * THE SVG ENVELOPE IS WRITTEN ON THE ROW WRITE'S COMMIT, NEVER BEFORE IT
 * (RCX-049 / RCY-043; WC-2026-08-09-image-svg-envelope-preserved addendum 2026-12-13;
 * section_record/record_write.ts §4).
 *
 * A component_image item carrying `svg_file_data` is turned into the .svg
 * overlay file by the record-write chokepoint. The file used to be written
 * BEFORE the row write and outside its transaction, so a write that rolled back
 * still replaced the live overlay. The Time Machine client probes EVERY Apply
 * with `dry_run: true` (a rolled-back restore): picking an old drawing and then
 * cancelling the confirm left every image view showing the old drawing while
 * lib_data kept the live layers.
 *
 * Contract, per chokepoint entry that writes a media bag (the CLASS): a write
 * that rolls back leaves the overlay file byte-identical; the same write
 * committed publishes it; a payload the envelope verdict refuses still fails
 * the write before anything is written (the verdict did not move).
 *   1. key entry (saveComponentData → persistRecordKeys / writeKeys);
 *   2. the Time Machine apply_value dry run (persistRestoredKeys under the
 *      tool's rolled-back transaction) — the reported scenario;
 *   3. the whole-record write (persistRecordColumns);
 *   4. the birth (persistRecordBirth — the undelete);
 *   5. the atomic append (persistAppendedKeyItems);
 *   6. a refused payload: nothing written, row unchanged.
 *
 * Scratch: TLD `zzsvgc` (dropped after), records created at runtime in
 * matrix_test, envelopes in the suite's marked media root, removed after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { MATRIX_JSONB_COLUMNS } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import { svgOverlayLocation } from '../../src/core/media/svg_overlay.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	persistAppendedKeyItems,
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

const SECTION = 'zzsvgc1';
const IMAGE = 'zzsvgc3';
const TABLE = 'matrix_test';
const USER_ID = -1;
const image = mustGet(mediaTypeOf('component_image'), 'the component_image spec');

const SITUATION = situation({
	tld: 'zzsvgc',
	name: 'svg envelope on commit',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: 'zzsvgc2', parent: SECTION, model: 'section_group', order_number: 1 },
		{ tipo: IMAGE, parent: 'zzsvgc2', model: 'component_image', order_number: 1 },
	],
});

const scratch: number[] = [];
const planted = new Set<string>();

/** A valid, inert envelope whose body names `marker`. */
function drawing(marker: string): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><g id="${marker}"/></svg>`;
}

/** The stored media item carrying the drawing (the vector editor's save shape). */
function item(marker: string): Record<string, unknown> {
	return { id: 1, lib_data: [{ layer_id: marker }], svg_file_data: drawing(marker) };
}

async function mint(): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	scratch.push(id);
	return id;
}

async function overlayPath(sectionId: number): Promise<string> {
	const pathOpts = await resolveMediaPathOptions(IMAGE, SECTION, sectionId);
	const path = svgOverlayLocation(
		image,
		{ componentTipo: IMAGE, sectionTipo: SECTION, sectionId, lang: null },
		pathOpts,
	).absolutePath;
	planted.add(path);
	return path;
}

/** The overlay's body marker (`<g id="…">`), or null when no file. */
async function overlayMarker(sectionId: number): Promise<string | null> {
	const path = await overlayPath(sectionId);
	if (!existsSync(path)) return null;
	return /<g id="([^"]+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? '<unmarked>';
}

/** The stored lib_data layer marker. */
async function rowMarker(sectionId: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT media->$3->0->'lib_data'->0->>'layer_id' AS marker FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, IMAGE],
	)) as { marker: string | null }[];
	return rows[0]?.marker ?? null;
}

async function saveDrawing(sectionId: number, marker: string): Promise<void> {
	const result = await saveComponentData({
		componentTipo: IMAGE,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'update', id: null, value: item(marker) }],
		userId: USER_ID,
	} as never);
	expect(result.ok, result.message).toBe(true);
}

/** Run `work` inside a transaction that is then rolled back (a dry run's shape). */
async function rolledBack(work: () => Promise<unknown>): Promise<void> {
	const ROLLBACK = new Error('zzsvgc: deliberate rollback');
	const thrown = await withTransaction(async () => {
		await work();
		throw ROLLBACK;
	}).then(
		() => null,
		(error: unknown) => error,
	);
	expect(thrown).toBe(ROLLBACK);
}

/** The live whole row (every jsonb column), for a whole-record write. */
async function liveColumns(sectionId: number): Promise<Record<string, unknown>> {
	const list = MATRIX_JSONB_COLUMNS.map((column) => `"${column}"`).join(', ');
	const rows = (await sql.unsafe(
		`SELECT ${list} FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as Record<string, unknown>[];
	const row = mustGet(rows[0], 'the live row');
	return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
}

const target = (sectionId: number) => ({ table: TABLE, sectionTipo: SECTION, sectionId });

beforeAll(async () => {
	await ensureSituation(SITUATION);
});

afterAll(async () => {
	for (const path of planted) rmSync(path, { force: true });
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

describe('the svg envelope follows the COMMIT of the row write that carries it', () => {
	test('1. key entry: committed → published; rolled back → the overlay is untouched', async () => {
		const id = await mint();
		await saveDrawing(id, 'live');
		expect(await overlayMarker(id), 'POSITIVE CONTROL: a committed save publishes').toBe('live');
		await rolledBack(() => saveDrawing(id, 'ghost'));
		expect(await rowMarker(id)).toBe('live');
		expect(await overlayMarker(id), 'a rolled-back save never touches the overlay').toBe('live');
	});

	test('2. the Time Machine Apply dry run of an old drawing leaves the live overlay', async () => {
		const id = await mint();
		await saveDrawing(id, 'old');
		await saveDrawing(id, 'live');
		expect(await overlayMarker(id)).toBe('live');
		const rows = (await sql.unsafe(
			`SELECT id, data->0->'lib_data'->0->>'layer_id' AS marker FROM matrix_time_machine
			 WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 ORDER BY id`,
			[SECTION, id, IMAGE],
		)) as { id: number; marker: string | null }[];
		const old = mustGet(
			rows.find((row) => row.marker === 'old'),
			'the old drawing history row',
		);
		const apply = async (dryRun: boolean) =>
			toolTimeMachineApplyValue({
				principal: await resolvePrincipal(USER_ID),
				userId: USER_ID,
				options: {
					section_tipo: SECTION,
					section_id: id,
					tipo: IMAGE,
					lang: 'lg-nolan',
					matrix_id: old.id,
					dry_run: dryRun,
				},
				background: false,
			} as never);
		const probe = (await apply(true)) as { ok: boolean; data?: unknown };
		expect(probe.ok).toBe(true);
		expect(probe.data, 'FLOOR: the probe saw a change').toMatchObject({ changed: true });
		expect(await rowMarker(id)).toBe('live');
		expect(await overlayMarker(id), 'the dry run never touches the overlay').toBe('live');
		// POSITIVE CONTROL: the real apply publishes the restored drawing.
		expect(((await apply(false)) as { ok: boolean }).ok).toBe(true);
		expect(await rowMarker(id)).toBe('old');
		expect(await overlayMarker(id)).toBe('old');
	});

	test('3. whole-record write: rolled back → untouched; committed → published', async () => {
		const id = await mint();
		await saveDrawing(id, 'live');
		const columns = await liveColumns(id);
		const restored = { ...columns, media: { [IMAGE]: [item('whole')] } };
		const write = () =>
			persistRecordColumns(target(id), restored as never, { userId: USER_ID }, { actor: USER_ID });
		await rolledBack(write);
		expect(await overlayMarker(id), 'a rolled-back whole-record write').toBe('live');
		await write();
		expect(await rowMarker(id)).toBe('whole');
		expect(await overlayMarker(id), 'a committed whole-record write publishes').toBe('whole');
	});

	test('4. birth (undelete): rolled back → no overlay; committed → published', async () => {
		const id = await mint();
		await saveDrawing(id, 'born');
		const columns = await liveColumns(id);
		await deleteSectionRecord(SECTION, id, USER_ID);
		rmSync(await overlayPath(id), { force: true });
		const birth = () => persistRecordBirth(target(id), columns as never, false, { actor: USER_ID });
		await rolledBack(birth);
		expect(await overlayMarker(id), 'a rolled-back birth writes no overlay').toBeNull();
		expect(await birth()).not.toBeNull();
		expect(await overlayMarker(id), 'a committed birth publishes').toBe('born');
	});

	test('5. atomic append: rolled back → no overlay; committed → published', async () => {
		const id = await mint();
		const append = () =>
			persistAppendedKeyItems(
				target(id),
				'media',
				IMAGE,
				[item('appended')],
				{ userId: USER_ID },
				{ actor: USER_ID },
			);
		await rolledBack(append);
		expect(await overlayMarker(id), 'a rolled-back append writes no overlay').toBeNull();
		await append();
		expect(await overlayMarker(id), 'a committed append publishes').toBe('appended');
	});

	test('6. a refused payload fails the write before anything is written', async () => {
		const id = await mint();
		await saveDrawing(id, 'live');
		const refused = await saveComponentData({
			componentTipo: IMAGE,
			sectionTipo: SECTION,
			sectionId: id,
			lang: 'lg-nolan',
			changedData: [
				{
					action: 'update',
					id: null,
					value: {
						id: 1,
						lib_data: [{ layer_id: 'evil' }],
						svg_file_data:
							'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
					},
				},
			],
			userId: USER_ID,
		} as never).then(
			(result) => result,
			(error: unknown) => error as { code?: string },
		);
		expect((refused as { code?: string }).code).toBe('media.upload_rejected');
		expect(await rowMarker(id)).toBe('live');
		expect(await overlayMarker(id)).toBe('live');
	});
});
