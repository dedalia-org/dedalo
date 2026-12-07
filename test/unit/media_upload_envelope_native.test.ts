/**
 * AN UPLOAD NEVER REWRITES THE SVG ENVELOPE FROM THE STORED `svg_file_data`
 * (review fold ab146cd5f8 S2 #1; WC-2026-08-09-image-svg-envelope-preserved —
 * the disk envelope is the authority).
 *
 * The audited upload write-back goes through the record chokepoint, whose save
 * path turns an item's `svg_file_data` into the envelope file. An upload's item
 * still carried the drawing's stored `svg_file_data` (the box of the PREVIOUS
 * raster), so the write-back re-wrote the envelope the ingest had just
 * re-pointed at the new raster: a raster of another size was drawn inside the
 * old box. And a legacy `svg_file_data` the envelope gate refuses failed the
 * whole upload after its file was on disk. The upload's items now drop
 * `svg_file_data` (as the delete reset and the duplicate do):
 *
 *   1. a drawn image (layers in the envelope, `svg_file_data` stored) re-uploaded
 *      with a raster of another size: the envelope takes the NEW width, height,
 *      viewBox and raster href, the drawn layer survives, `lib_data` survives,
 *      and the stored item no longer carries `svg_file_data`;
 *   2. a stored legacy `svg_file_data` the envelope gate refuses (active
 *      content) does not fail the upload, and is never written to disk.
 *
 * Real ingest (magick-drawn jpegs staged in the marked suite media root, then
 * ingestAndPersist — the derivative build re-points the envelope); test3/test99
 * scratch records and their files swept after.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../src/core/media/ingest/ingest_and_persist.ts';
import { requireMediaSpec } from '../../src/core/media/ingest/process_uploaded_file.ts';
import { svgOverlayLocation } from '../../src/core/media/svg_overlay.ts';
import {
	readStoredMediaItems,
	resolveMediaToolContext,
} from '../../src/core/media/tool_support.ts';
import { nameKeysForQuality } from '../../src/core/media/tools/files_info_persist.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	sweepActivityRows,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';

const SECTION = 'test3';
/** test99 — the playground's (non-translatable) image component. */
const IMAGE = 'test99';
const TABLE = 'matrix_test';
const USER_ID = -1;
const RUN = `zzenv${Date.now()}`;
const scratch: number[] = [];
const keyDirs: string[] = [];

async function mint(): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	scratch.push(id);
	return id;
}

/** Stage a magick-drawn jpeg of `width`×`height` and ingest it through THE ingest door. */
async function uploadJpeg(sectionId: number, width: number, height: number): Promise<void> {
	const keyDir = `${RUN}_${sectionId}_${width}x${height}`;
	const name = `${keyDir}.jpg`;
	keyDirs.push(keyDir);
	mkdirSync(stagingDir(USER_ID, keyDir), { recursive: true });
	await runBinary(
		[
			resolveMagick(),
			'-size',
			`${width}x${height}`,
			'xc:red',
			join(stagingDir(USER_ID, keyDir), name),
		],
		{ nice: false, env: magickTestEnv() },
	);
	const spec = requireMediaSpec('component_image');
	const { identity, pathOpts } = await resolveMediaToolContext({
		component_tipo: IMAGE,
		section_tipo: SECTION,
		section_id: sectionId,
	});
	await ingestAndPersist(
		{ spec, identity, pathOpts, userId: USER_ID, keyDir, tmpName: name, extension: 'jpg' },
		{
			originalFileName: name,
			nameKeys: nameKeysForQuality(spec, undefined),
			bulkProcessId: null,
		},
	);
}

/** The record's envelope file content. */
async function envelopeOf(sectionId: number): Promise<string> {
	const spec = requireMediaSpec('component_image');
	const { identity, pathOpts } = await resolveMediaToolContext({
		component_tipo: IMAGE,
		section_tipo: SECTION,
		section_id: sectionId,
	});
	const path = svgOverlayLocation(spec, identity, pathOpts).absolutePath;
	expect(existsSync(path), `envelope at ${path}`).toBe(true);
	return readFileSync(path, 'utf8');
}

/** The envelope with one drawn layer added before its closing tag (the editor's export shape). */
function withLayer(envelope: string): string {
	const layer = '<g id="zzlayer"><path d="M1 1 L5 5" stroke="#f00"/></g>';
	return envelope.replace(/<\/svg>\s*$/, `${layer}</svg>`);
}

/** Every media file of a scratch record under the root: live, and retired to deleted/. */
function mediaFilesOf(root: string, id: number): string[] {
	const stem = `${IMAGE}_${SECTION}_${id}`;
	return [
		...new Bun.Glob(`**/${stem}.*`).scanSync({ cwd: root }),
		...new Bun.Glob(`**/${stem}_deleted_*`).scanSync({ cwd: root }),
	];
}

/** Residue: ANY file named after the scratch record (independent of mediaFilesOf's globs). */
function residueOf(root: string, id: number): string[] {
	const stem = `${IMAGE}_${SECTION}_${id}`;
	return [...new Bun.Glob(`**/${stem}*`).scanSync({ cwd: root })].filter((file) => {
		const next = (file.split('/').pop() as string).charAt(stem.length);
		return next === '.' || next === '_';
	});
}

afterAll(async () => {
	for (const keyDir of keyDirs)
		rmSync(stagingDir(USER_ID, keyDir), { recursive: true, force: true });
	const root = mustGet(config.media.rootPath, 'the suite media root');
	// CORPUS FLOOR: the residue walk must SEE the uploads' files before the sweep,
	// or its empty verdict below would pass on a glob that matches nothing.
	let seenBeforeSweep = 0;
	for (const id of scratch) {
		seenBeforeSweep += residueOf(root, id).length;
		// the live files AND the ones a re-upload retired to deleted/
		// (`<stem>_deleted_<stamp>.<ext>`, file_ops.ts moveToDeleted)
		for (const file of mediaFilesOf(root, id)) rmSync(join(root, file), { force: true });
		expect(residueOf(root, id)).toEqual([]);
		await deleteSectionRecord(SECTION, id, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
	}
	expect(seenBeforeSweep).toBeGreaterThan(0);
	const tmResidue = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[SECTION, scratch],
	)) as { n: number }[];
	expect(tmResidue[0]?.n).toBe(0);
	// the NEW / SAVE / DELETE activity rows of the scratch records
	await sweepActivityRows(SECTION, scratch);
	await sweepRecordActivityRows(SECTION, scratch);
	expect(await countActivityRows(SECTION, scratch)).toBe(0);
	expect(await countRecordActivityRows(SECTION, scratch)).toBe(0);
});

describe('an upload keeps the disk envelope the authority', () => {
	test('a drawn image re-uploaded at another size: the envelope takes the new box and raster, the layer and lib_data survive', async () => {
		const id = await mint();
		await uploadJpeg(id, 16, 16);
		const first = await envelopeOf(id);
		expect(first).toContain('width="16"'); // FLOOR: the ingest wrote the default envelope

		// The drawing, saved through the save door: layers in the envelope AND
		// `svg_file_data` on the stored item (the 16x16 box).
		const drawn = withLayer(first);
		const saved = await saveComponentData({
			componentTipo: IMAGE,
			sectionTipo: SECTION,
			sectionId: id,
			lang: 'lg-nolan',
			changedData: [
				{
					action: 'update',
					id: null,
					value: { id: 1, lib_data: [{ layer_id: 1 }], svg_file_data: drawn },
				},
			],
			userId: USER_ID,
		} as never);
		expect(saved.ok, saved.message).toBe(true);
		expect(JSON.stringify(await readStoredMediaItems(SECTION, id, IMAGE))).toContain(
			'svg_file_data',
		); // FLOOR: the stale container is stored

		await uploadJpeg(id, 40, 24);
		const envelope = await envelopeOf(id);
		expect(envelope, 'the new box').toContain('width="40"');
		expect(envelope).toContain('height="24"');
		expect(envelope).toContain('viewBox="0,0,40,24"');
		expect(envelope, 'the old box is gone').not.toContain('width="16"');
		expect(envelope, 'the drawn layer survives').toContain('id="zzlayer"');
		const items = await readStoredMediaItems(SECTION, id, IMAGE);
		expect(JSON.stringify(items), 'no stale container stored').not.toContain('svg_file_data');
		expect(JSON.stringify(items[0]?.lib_data)).toContain('layer_id');
	}, 60000);

	test('a refused legacy svg_file_data does not fail the upload and is never written', async () => {
		const id = await mint();
		await uploadJpeg(id, 16, 16);
		// A legacy stored container the envelope gate refuses (active content).
		const hostile = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
		await sql.unsafe(
			`UPDATE "${TABLE}"
			    SET media = jsonb_set(media, ARRAY[$3::text, '0', 'svg_file_data'], to_jsonb($4::text))
			  WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, id, IMAGE, hostile],
		);
		expect(JSON.stringify(await readStoredMediaItems(SECTION, id, IMAGE))).toContain('<script>'); // FLOOR

		await uploadJpeg(id, 40, 24); // throws on the regression
		const envelope = await envelopeOf(id);
		expect(envelope).not.toContain('<script>');
		expect(envelope).toContain('width="40"');
		expect(JSON.stringify(await readStoredMediaItems(SECTION, id, IMAGE))).not.toContain(
			'svg_file_data',
		);
	}, 60000);
});
