/**
 * A 3D RECORD'S SERVED MODEL IS BUILT FROM A GLB ORIGINAL ONLY (RCY-313).
 *
 * component_3d's one builder is a BYTE COPY into `web/<id>.glb` (regenerate3d)
 * and nothing in the engine converts a mesh. With component_3d marked
 * `any_upload`, an obj/fbx/dae/gltf/zip original admitted by an operator-widened
 * DEDALO_3D_EXTENSIONS_SUPPORTED was copied into `web/<id>.glb` — served and
 * published as a glb no viewer reads — and a later one OVERWROTE a good web copy
 * (the raw extension is tried first) and retired its posterframe and thumb.
 *
 * Now (DERIVATIVE_SOURCE_BY_MODEL component_3d = 'default_extension'):
 *   1  an obj uploaded over a glb record leaves web glb, posterframe and thumb
 *      byte-identical, stores the obj as an original, and says which glb drives
 *      the viewer;
 *   2  an obj on a record with no glb builds no web copy and says so;
 *   3  resolveMasterSource / regenerate3d never take the obj (the repair and
 *      rebuild doors) — and a glb beside it still builds (positive control);
 *   4  a glb upload still rebuilds web and retires the stale posterframe/thumb.
 * Mutant: component_3d back to 'any_upload' → 1, 2, 3 red.
 *
 * SITUATION: the generic `test` TLD — section test3, component_3d test26 — one
 * scratch record per case (swept), a scratch media root (scratchMediaRoot). The
 * widened allowlist is a spec copy (what the operator's config would produce),
 * never the process config.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type MediaTypeSpec, mediaTypeOf } from '../../src/core/concepts/media.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
	mediaThumbLocation,
	posterframeLocation,
} from '../../src/core/media/path.ts';
import { regenerate3d, resolveMasterSource } from '../../src/core/media/processing.ts';
import { regenerateMissingDerivatives } from '../../src/core/media/repair.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const SECTION = 'test3';
const MODEL = 'test26';
const USER_ID = -1;
const KEY_DIR = 'kd_3d_glb_source';
const baseSpec = mustGet(mediaTypeOf('component_3d'), 'component_3d spec');
/** The operator-widened allowlist (DEDALO_3D_EXTENSIONS_SUPPORTED=["glb","obj"]). */
const spec: MediaTypeSpec = { ...baseSpec, allowedExtensions: ['glb', 'obj'] };
const ROOT = scratchMediaRoot('3d_glb_source');
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: 1000, mediaRoot: ROOT };

/** A glb header (magic 'glTF', version 2) and a stand-in body — bytes only, never parsed here. */
const GLB_BYTES = Buffer.concat([
	Buffer.from('glTF'),
	Buffer.from([2, 0, 0, 0, 28, 0, 0, 0]),
	Buffer.from('glb stand-in body'),
]);
/** An ASCII Wavefront obj — NOT a glb. */
const OBJ_BYTES = Buffer.from('# obj stand-in\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
const POSTER_BYTES = Buffer.from('posterframe of the glb model');
const THUMB_BYTES = Buffer.from('thumb of the glb model');

const records: number[] = [];
let table = '';

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	records.push(id);
	return id;
}

const identityOf = (sectionId: number): MediaIdentity => ({
	componentTipo: MODEL,
	sectionTipo: SECTION,
	sectionId,
	lang: null,
});

const fileOf = (sectionId: number, quality: string, extension: string): string =>
	buildMediaLocation(spec, identityOf(sectionId), quality, extension, pathOpts).absolutePath;

function place(path: string, bytes: Buffer): void {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, bytes);
}

/** A record with a glb original, its web copy, a posterframe and a thumb. */
function glbRecord(sectionId: number): { web: string; poster: string; thumb: string } {
	place(fileOf(sectionId, spec.originalQuality, 'glb'), GLB_BYTES);
	const web = fileOf(sectionId, spec.defaultQuality, 'glb');
	place(web, GLB_BYTES);
	const poster = mustGet(
		posterframeLocation(spec, identityOf(sectionId), pathOpts),
		'poster',
	).absolutePath;
	place(poster, POSTER_BYTES);
	const thumb = mustGet(
		mediaThumbLocation(spec, identityOf(sectionId), pathOpts),
		'thumb',
	).absolutePath;
	place(thumb, THUMB_BYTES);
	return { web, poster, thumb };
}

function stage(tmpName: string, bytes: Buffer): void {
	const dir = stagingDir(USER_ID, KEY_DIR, ROOT);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, tmpName), bytes);
}

async function ingest(sectionId: number, tmpName: string, extension: string) {
	return processUploadedFile({
		spec,
		identity: identityOf(sectionId),
		pathOpts,
		userId: USER_ID,
		keyDir: KEY_DIR,
		tmpName,
		extension,
	});
}

const same = (path: string, bytes: Buffer): boolean =>
	existsSync(path) && readFileSync(path).equals(bytes);

beforeAll(async () => {
	await assertTestDatabase('media_3d_glb_source_native');
	table = mustGet(await getMatrixTableFromTipo(SECTION), 'test3 table');
}, 60_000);

afterAll(async () => {
	for (const id of records) {
		await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`, [
			SECTION,
			id,
		]);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
		await sweepRecordActivityRows(SECTION, [id]);
	}
	rmSync(ROOT, { recursive: true, force: true });
}, 60_000);

describe('component_3d: only a glb original feeds the served model (RCY-313)', () => {
	test('1 — an obj over a glb record: web glb, posterframe and thumb untouched; the operator is told', async () => {
		const id = await newRecord();
		const { web, poster, thumb } = glbRecord(id);
		stage('upload_1.obj', OBJ_BYTES);

		const result = await ingest(id, 'upload_1.obj', 'obj');

		expect(same(fileOf(id, spec.originalQuality, 'obj'), OBJ_BYTES)).toBe(true);
		expect(same(web, GLB_BYTES)).toBe(true);
		expect(same(poster, POSTER_BYTES)).toBe(true);
		expect(same(thumb, THUMB_BYTES)).toBe(true);
		const notice = result.notices.find((n) => n.includes('cannot convert'));
		expect(notice, JSON.stringify(result.notices)).toBeDefined();
		expect(notice).toContain(`${MODEL}_${SECTION}_${id}.glb`);
	}, 60_000);

	test('2 — an obj on a record with no glb builds no web copy; the operator is told', async () => {
		const id = await newRecord();
		stage('upload_2.obj', OBJ_BYTES);

		const result = await ingest(id, 'upload_2.obj', 'obj');

		expect(same(fileOf(id, spec.originalQuality, 'obj'), OBJ_BYTES)).toBe(true);
		expect(existsSync(fileOf(id, spec.defaultQuality, 'glb'))).toBe(false);
		const notice = result.notices.find((n) => n.includes('no viewable model'));
		expect(notice, JSON.stringify(result.notices)).toBeDefined();
	}, 60_000);

	test('3 — the rebuild doors never take the obj; a glb beside it still builds', async () => {
		const id = await newRecord();
		place(fileOf(id, spec.originalQuality, 'obj'), OBJ_BYTES);
		const web = fileOf(id, spec.defaultQuality, 'glb');

		expect(resolveMasterSource(spec, identityOf(id), pathOpts, 'obj')).toBeNull();
		expect(await regenerate3d(spec, identityOf(id), pathOpts, 'obj')).toEqual([]);
		expect(existsSync(web)).toBe(false);

		// Positive control: the SAME door, a glb beside the obj — built from the glb.
		place(fileOf(id, spec.originalQuality, 'glb'), GLB_BYTES);
		const rebuilt = await regenerate3d(spec, identityOf(id), pathOpts, 'obj');
		expect(rebuilt).toHaveLength(1);
		expect(rebuilt[0]).toBe(web);
		expect(same(web, GLB_BYTES)).toBe(true);
	}, 60_000);

	// RDA-265: the items of a file scan name no original; delete_normalized_files took the
	// web copy away, nothing was built back and the run said nothing.
	test('5 — a regeneration rebuilds the web copy of an item that names no original', async () => {
		const id = await newRecord();
		const { web } = glbRecord(id);
		const regenerate = (deleteNormalized: boolean) =>
			regenerateMissingDerivatives('component_3d', spec, identityOf(id), pathOpts, {
				...{ rawExtension: null, deleteNormalized, bulkProcessId: null },
			});
		expect({ errors: await regenerate(true) }).toEqual({ errors: [] });
		expect(same(web, GLB_BYTES)).toBe(true);
		expect(readdirSync(join(web, '..', 'deleted'))).toHaveLength(1); // replaced, not kept

		rmSync(web);
		expect({ errors: await regenerate(false) }).toEqual({ errors: [] });
		expect(same(web, GLB_BYTES)).toBe(true);
	}, 60_000);

	test('4 — a glb upload still rebuilds web and retires the stale posterframe/thumb', async () => {
		const id = await newRecord();
		const { web, poster, thumb } = glbRecord(id);
		const fresh = Buffer.concat([GLB_BYTES, Buffer.from(' — a new scan')]);
		stage('upload_4.glb', fresh);

		const result = await ingest(id, 'upload_4.glb', 'glb');

		expect(same(web, fresh)).toBe(true);
		expect(existsSync(poster)).toBe(false);
		expect(existsSync(thumb)).toBe(false);
		expect(result.notices.some((n) => n.includes('cannot convert'))).toBe(false);
	}, 60_000);
});
