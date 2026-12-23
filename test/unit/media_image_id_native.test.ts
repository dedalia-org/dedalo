/**
 * IMAGE_ID FILE STEM GATE (T1-10 / O06) — a `component_image` declaring
 * `properties.image_id` names its FILES by a sibling component's value on the
 * record (PHP component_image::get_id, class.component_image.php:158-219; v6
 * identical): rsc29 → rsc34 'Filename' writes `photo_2.jpg`, not
 * `rsc29_rsc170_7.jpg`.
 *
 * Before T1-10 only the indexation grid read the property: upload, regenerate,
 * rescan, the edit view's `base_svg_url`, record delete/restore and duplicate
 * all addressed the identifier, so a PHP-era record lost its vector envelope in
 * edit, its index on the first rescan, and its derivatives on the first upload —
 * and a delete left its files live.
 *
 * T1-10 OD-1/OD-3 (owner rulings 2026-11-13, WC addendum): a stem another record
 * of the section holds is REFUSED on the sibling's save and at the upload door
 * (L12, `media.stem_in_use`); the sibling is LOCKED while managed files exist
 * under its stem (L13, `media.stem_locked`); the duplicate CLEARS the clone's
 * sibling so its files land under its own identifier (L8).
 *
 * Scratch discipline: the situation is built HERE (scratch TLD `zzmiid`, swept
 * after), every record is created at runtime and deleted, every media byte lands
 * under a marked per-run scratch root — except the one `base_svg_url` case,
 * whose emitter reads the configured (suite) root: it plants one file there by
 * path and removes it by path.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileNameFoldSql } from '../../src/core/concepts/file_name_fold.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { type MatrixRecord, readMatrixRecord } from '../../src/core/db/matrix.ts';
import { updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { mediaEmitHook } from '../../src/core/media/component_emit.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import {
	duplicateSectionMediaFiles,
	moveToDeleted,
	removeSectionMediaFiles,
	restoreDeletedSectionMediaFiles,
} from '../../src/core/media/file_ops.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import {
	completeMediaPathOptions,
	flatItemsValue,
	normalizeAdditionalPath,
	resolveFileIdOverride,
	resolveMediaPathOptions,
} from '../../src/core/media/ontology_path.ts';
import {
	assertMediaFileStem,
	buildMediaIdentifier,
	buildMediaLocation,
	buildStoredStemLocation,
	foldStem,
	isMediaFileStemName,
	isStoredStemSegment,
	type MediaIdentity,
	type MediaPathOptions,
	mediaUrlOf,
} from '../../src/core/media/path.ts';
import { regenerateMediaDerivatives, rescanMediaItems } from '../../src/core/media/repair.ts';
import {
	buildDefaultSvgString,
	defaultRasterUrl,
	svgOverlayLocation,
} from '../../src/core/media/svg_overlay.ts';
import { resolveMediaToolContext } from '../../src/core/media/tool_support.ts';
import { deleteVersionCore } from '../../src/core/media/tools/versions.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { duplicateSectionRecordWithVerdict } from '../../src/core/section/record/duplicate_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_image_id');
const USER_ID = -1;
const image = mediaTypeOf('component_image');
if (image === null) throw new Error('component_image spec missing');

const SECTION = 'zzmiid1';
/** component_image declaring image_id → STEM_SIBLING. */
const IMAGE = 'zzmiid3';
const STEM_SIBLING = 'zzmiid4';
/** component_image WITHOUT image_id. */
const PLAIN_IMAGE = 'zzmiid5';
/** A NON-image (component_pdf) declaring image_id → PDF_SIBLING: inert (PHP: image-only). */
const PDF_SIBLING = 'zzmiid6';
const PDF = 'zzmiid7';

const ONTOLOGY = situation({
	name: 'image_id file stem',
	tld: 'zzmiid',
	nodes: [
		{
			tipo: SECTION,
			parent: 'test1',
			model: 'section',
			order_number: 92,
			term: { 'lg-eng': 'image_id stem — section' },
			relations: [{ tipo: 'test24' }],
		},
		{ tipo: 'zzmiid2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: IMAGE,
			parent: 'zzmiid2',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: 1000, image_id: STEM_SIBLING },
		},
		{
			tipo: STEM_SIBLING,
			parent: 'zzmiid2',
			model: 'component_input_text',
			order_number: 2,
			term: { 'lg-eng': 'Filename' },
		},
		{
			tipo: PLAIN_IMAGE,
			parent: 'zzmiid2',
			model: 'component_image',
			order_number: 3,
			properties: { max_items_folder: 1000 },
		},
		{
			tipo: PDF_SIBLING,
			parent: 'zzmiid2',
			model: 'component_input_text',
			order_number: 4,
			term: { 'lg-eng': 'Not a stem' },
		},
		{
			tipo: PDF,
			parent: 'zzmiid2',
			model: 'component_pdf',
			order_number: 5,
			properties: { max_items_folder: 1000, image_id: PDF_SIBLING },
		},
	],
});

const scratch: number[] = [];
async function scratchRecord(): Promise<number> {
	const sectionId = await createSectionRecord(SECTION, USER_ID);
	scratch.push(sectionId);
	return sectionId;
}

async function setValue(sectionId: number, componentTipo: string, value: string): Promise<void> {
	const result = await saveComponentData({
		componentTipo,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value, lang: 'lg-nolan' }] }],
		userId: USER_ID,
	});
	if (!result.ok) throw new Error(`setValue ${componentTipo}: ${result.message}`);
}

async function readRecord(sectionId: number): Promise<MatrixRecord> {
	const table = await getMatrixTableFromTipo(SECTION);
	if (table === null) throw new Error('no matrix table');
	const record = await readMatrixRecord(table, SECTION, sectionId);
	if (record === null) throw new Error(`record ${SECTION}/${sectionId} missing`);
	return record;
}

/** The sibling's STORED value, read raw (the record form would re-assert a refused stem). */
async function readStoredStem(sectionId: number): Promise<string> {
	const strings = (await readRecord(sectionId)).columns.string as Record<string, unknown> | null;
	return flatItemsValue(strings?.[STEM_SIBLING]).trim();
}

function identityOf(sectionId: number, componentTipo = IMAGE): MediaIdentity {
	return { componentTipo, sectionTipo: SECTION, sectionId, lang: null };
}

/** A stem unique to the record (one underscore: never parses as a record's file). */
function stemFor(sectionId: number): string {
	return `photo_${sectionId}`;
}

function bucketOf(sectionId: number): number {
	return 1000 * Math.floor(sectionId / 1000);
}

/** A real NxN jpeg (ImageMagick) at an absolute path. */
async function makeJpeg(absolute: string): Promise<void> {
	mkdirSync(dirname(absolute), { recursive: true });
	await runBinary([resolveMagick(), '-size', '16x16', 'xc:red', absolute], {
		nice: false,
		env: magickTestEnv(),
	});
}

/** A record with its stem sibling filled, plus its record-scoped options on the scratch root. */
async function stemRecord(): Promise<{ sectionId: number; stem: string; opts: MediaPathOptions }> {
	const sectionId = await scratchRecord();
	const stem = stemFor(sectionId);
	await setValue(sectionId, STEM_SIBLING, stem);
	const opts = { ...(await resolveMediaPathOptions(IMAGE, SECTION, sectionId)), mediaRoot: ROOT };
	return { sectionId, stem, opts };
}

beforeAll(async () => {
	await ensureSituation(ONTOLOGY);
	resetMediaRoot(ROOT);
});

afterAll(async () => {
	const failures: string[] = [];
	for (const sectionId of scratch) {
		try {
			const outcome = await deleteSectionRecord(SECTION, sectionId, USER_ID);
			if (outcome.removed !== true) failures.push(`${sectionId}: ${JSON.stringify(outcome)}`);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[SECTION, sectionId],
			);
		} catch (error) {
			failures.push(`${sectionId}: ${(error as Error).message}`);
		}
	}
	rmSync(ROOT, { recursive: true, force: true });
	expect(await dropSituation(ONTOLOGY)).toBe(0);
	if (failures.length > 0) throw new Error(`scratch records left behind: ${failures.join(' | ')}`);
});

describe('L1 the resolver: image_id is a record value, image-only, three states', () => {
	test('a filled sibling is the TRIMMED stem; empty → null; section-scoped → undefined', async () => {
		const sectionId = await scratchRecord();
		expect((await resolveMediaPathOptions(IMAGE, SECTION, sectionId)).fileIdOverride).toBeNull();
		await setValue(sectionId, STEM_SIBLING, `  ${stemFor(sectionId)} `);
		expect((await resolveMediaPathOptions(IMAGE, SECTION, sectionId)).fileIdOverride).toBe(
			stemFor(sectionId),
		);
		expect((await resolveMediaPathOptions(IMAGE, SECTION)).fileIdOverride).toBeUndefined();
	});

	test('an image without image_id, and a NON-image declaring it, resolve null', async () => {
		const sectionId = await scratchRecord();
		await setValue(sectionId, STEM_SIBLING, stemFor(sectionId));
		await setValue(sectionId, PDF_SIBLING, 'not_a_stem');
		expect(
			(await resolveMediaPathOptions(PLAIN_IMAGE, SECTION, sectionId)).fileIdOverride,
		).toBeNull();
		expect((await resolveMediaPathOptions(PDF, SECTION, sectionId)).fileIdOverride).toBeNull();
	});

	test('completeMediaPathOptions fills the stem and never overrides a resolved one', async () => {
		const { sectionId, stem } = await stemRecord();
		const filled = await completeMediaPathOptions(identityOf(sectionId), {
			initialMediaPath: '',
			maxItemsFolder: 1000,
		});
		expect(filled.fileIdOverride).toBe(stem);
		const kept = await completeMediaPathOptions(identityOf(sectionId), {
			initialMediaPath: '',
			maxItemsFolder: 1000,
			fileIdOverride: null,
		});
		expect(kept.fileIdOverride).toBeNull();
	});
});

describe('L2 the grammar: the stem names the files, the identifier stays the clone signature', () => {
	test('quality files and the SVG envelope are <stem>.<ext>', async () => {
		const { sectionId, stem, opts } = await stemRecord();
		const bucket = bucketOf(sectionId);
		expect(
			buildMediaLocation(image, identityOf(sectionId), '1.5MB', 'jpg', opts).relativePath,
		).toBe(`/image/1.5MB/${bucket}/${stem}.jpg`);
		expect(svgOverlayLocation(image, identityOf(sectionId), opts).relativePath).toBe(
			`/image/svg/${bucket}/${stem}.svg`,
		);
		expect(buildMediaIdentifier(identityOf(sectionId))).toBe(`${IMAGE}_${SECTION}_${sectionId}`);
	});
});

describe('L3 upload: the ingest writes under the stem (tool_upload call shape)', () => {
	test('section-scoped options in, <stem>.jpg out — original, default quality and envelope', async () => {
		const sectionId = await scratchRecord();
		const stem = stemFor(sectionId);
		await setValue(sectionId, STEM_SIBLING, stem);
		const keyDir = `kd_stem_${sectionId}`;
		await makeJpeg(`${stagingDir(USER_ID, keyDir, ROOT)}/staged.jpg`);
		const sectionScoped = await resolveMediaPathOptions(IMAGE, SECTION);
		const result = await processUploadedFile({
			spec: image,
			identity: identityOf(sectionId),
			pathOpts: { ...sectionScoped, mediaRoot: ROOT },
			userId: USER_ID,
			keyDir,
			tmpName: 'staged.jpg',
			extension: 'jpg',
		});
		const bucket = bucketOf(sectionId);
		expect(result.originalFileName).toBe(`${stem}.jpg`);
		expect(existsSync(`${ROOT}/image/original/${bucket}/${stem}.jpg`)).toBe(true);
		expect(existsSync(`${ROOT}/image/${image.defaultQuality}/${bucket}/${stem}.jpg`)).toBe(true);
		expect(existsSync(`${ROOT}/image/svg/${bucket}/${stem}.svg`)).toBe(true);
		expect(
			existsSync(`${ROOT}/image/original/${bucket}/${IMAGE}_${SECTION}_${sectionId}.jpg`),
		).toBe(false);
		const indexed = result.filesInfo
			.filter((entry) => entry.file_exist)
			.map((entry) => entry.file_path ?? '');
		expect(indexed.length).toBeGreaterThan(0);
		for (const path of indexed) expect(path).toContain(`/${stem}.`);
	}, 60_000);
});

describe('L4 regenerate: the media tools resolve the stem (resolveMediaToolContext)', () => {
	test('derivatives are rebuilt from a PHP-era <stem> original', async () => {
		const sectionId = await scratchRecord();
		const stem = stemFor(sectionId);
		await setValue(sectionId, STEM_SIBLING, stem);
		const ctx = await resolveMediaToolContext({
			tipo: IMAGE,
			section_tipo: SECTION,
			section_id: sectionId,
		});
		expect(ctx.pathOpts.fileIdOverride).toBe(stem);
		const pathOpts = { ...ctx.pathOpts, mediaRoot: ROOT };
		const bucket = bucketOf(sectionId);
		await makeJpeg(`${ROOT}/image/original/${bucket}/${stem}.jpg`);
		const errors = await regenerateMediaDerivatives({
			componentTipo: IMAGE,
			sectionTipo: SECTION,
			sectionId,
			model: 'component_image',
			items: [{ lang: null, files_info: [] }],
			pathOpts,
		});
		expect(errors).toEqual([]);
		expect(existsSync(`${ROOT}/image/${image.defaultQuality}/${bucket}/${stem}.jpg`)).toBe(true);
	}, 60_000);
});

describe('L5 rescan: a PHP-era record GROWS its index from the stem files', () => {
	test('rescanMediaItems lists <stem> files (record-scoped options)', async () => {
		const { sectionId, stem, opts } = await stemRecord();
		const bucket = bucketOf(sectionId);
		await makeJpeg(`${ROOT}/image/original/${bucket}/${stem}.jpg`);
		await makeJpeg(`${ROOT}/image/${image.defaultQuality}/${bucket}/${stem}.jpg`);
		const { items } = rescanMediaItems([{ lang: null, files_info: [] }], {
			spec: image,
			identityBase: { componentTipo: IMAGE, sectionTipo: SECTION, sectionId },
			pathOpts: opts,
			holdShrink: true,
		});
		const filesInfo = (items[0] as { files_info: { file_exist: boolean; file_path: string }[] })
			.files_info;
		const existing = filesInfo.filter((entry) => entry.file_exist).map((entry) => entry.file_path);
		expect(existing).toContain(`/image/original/${bucket}/${stem}.jpg`);
		expect(existing).toContain(`/image/${image.defaultQuality}/${bucket}/${stem}.jpg`);
	});
});

describe('L6 emit: the edit view finds the <stem>.svg envelope (base_svg_url)', () => {
	test('section read edit mode carries the stem envelope URL', async () => {
		const sectionId = await scratchRecord();
		const stem = stemFor(sectionId);
		await setValue(sectionId, STEM_SIBLING, stem);
		// The emitter reads the CONFIGURED root (the suite's marked media tree).
		const resolved = await resolveMediaPathOptions(IMAGE, SECTION, sectionId);
		const envelope = svgOverlayLocation(image, identityOf(sectionId), resolved);
		expect(envelope.relativePath.endsWith(`/${stem}.svg`)).toBe(true);
		if (existsSync(envelope.absolutePath)) {
			throw new Error(`refusing to adopt an existing file: ${envelope.absolutePath}`);
		}
		mkdirSync(dirname(envelope.absolutePath), { recursive: true });
		writeFileSync(envelope.absolutePath, '<svg/>');
		try {
			const record = await readRecord(sectionId);
			const emission = new EmissionContext();
			await mediaEmitHook.emitItem?.({
				ddo: { tipo: IMAGE, section_tipo: SECTION } as never,
				record,
				row: { section_tipo: SECTION, section_id: sectionId },
				model: 'component_image',
				ddoMode: 'edit',
				ddoLang: 'lg-nolan',
				defaultMode: 'edit',
				defaultLang: 'lg-nolan',
				callerTipo: SECTION,
				emission,
				door: 'read',
				principal: undefined,
			});
			const url = (emission.items[0] as { base_svg_url?: unknown }).base_svg_url;
			expect(typeof url).toBe('string');
			expect(String(url)).toContain(`${envelope.relativePath}?dv=`);
		} finally {
			rmSync(envelope.absolutePath, { force: true });
		}
	});
});

describe('L7 record delete/restore sweeps the stem files (post-commit snapshot path)', () => {
	test('the snapshot sibling names the files even when the row no longer does', async () => {
		const { sectionId, stem } = await stemRecord();
		const bucket = bucketOf(sectionId);
		const live = `${ROOT}/image/${image.defaultQuality}/${bucket}/${stem}.jpg`;
		await makeJpeg(live);
		const snapshot = (await readRecord(sectionId)).columns as Record<string, unknown>;
		const mediaColumn = { [IMAGE]: [{ lang: null, files_info: [] }] };
		// The row's sibling is gone (emptied / deleted) — only the snapshot knows the stem.
		await setValue(sectionId, STEM_SIBLING, '');
		const removed = await removeSectionMediaFiles(SECTION, sectionId, mediaColumn, {
			mediaRoot: ROOT,
			snapshot,
		});
		expect(removed.errors).toEqual([]);
		expect(existsSync(live)).toBe(false);
		expect(removed.files.some((path) => path.includes(`/deleted/${stem}_deleted_`))).toBe(true);
		const restored = await restoreDeletedSectionMediaFiles(SECTION, sectionId, mediaColumn, {
			mediaRoot: ROOT,
			snapshot,
		});
		expect(restored.errors).toEqual([]);
		expect(existsSync(live)).toBe(true);
	}, 60_000);
});

describe("L7b RCZ-015: an undelete restores ITS OWN record's deleted bytes, never another holder's", () => {
	/** Put `bytes` at the record's live default-quality file, then delete the record's media. */
	async function holdThenDelete(
		sectionId: number,
		stem: string,
		bytes: string,
		now: Date,
	): Promise<Record<string, unknown>> {
		await setValue(sectionId, STEM_SIBLING, stem);
		const live = `${ROOT}/image/${image?.defaultQuality}/${bucketOf(sectionId)}/${stem}.jpg`;
		mkdirSync(dirname(live), { recursive: true });
		writeFileSync(live, bytes);
		const snapshot = (await readRecord(sectionId)).columns as Record<string, unknown>;
		const removed = await removeSectionMediaFiles(SECTION, sectionId, MEDIA_COLUMN, {
			mediaRoot: ROOT,
			snapshot,
			now,
		});
		expect(removed.errors).toEqual([]);
		expect(removed.files.some((path) => path.endsWith(`_rzzmiid1_${sectionId}.jpg`))).toBe(true);
		await setValue(sectionId, STEM_SIBLING, ''); // the stem is free for the next holder
		return snapshot;
	}
	const MEDIA_COLUMN = { [IMAGE]: [{ lang: null, files_info: [] }] };

	test('two records held one image_id at different times, both deleted: each undelete takes its own version', async () => {
		// One bucket folder is the collision: consecutive ids straddle a bucket edge at most once.
		let first = await scratchRecord();
		let second = await scratchRecord();
		if (bucketOf(first) !== bucketOf(second)) [first, second] = [second, await scratchRecord()];
		expect(bucketOf(second)).toBe(bucketOf(first));
		const stem = `shared_${first}`;
		const firstSnapshot = await holdThenDelete(first, stem, 'FIRST', new Date(2026, 0, 1, 10, 0));
		// The second holder is deleted LATER: its version is the newest in deleted/.
		const secondSnapshot = await holdThenDelete(
			second,
			stem,
			'SECOND',
			new Date(2026, 0, 2, 10, 0),
		);
		const live = `${ROOT}/image/${image.defaultQuality}/${bucketOf(first)}/${stem}.jpg`;

		const restoredFirst = await restoreDeletedSectionMediaFiles(SECTION, first, MEDIA_COLUMN, {
			mediaRoot: ROOT,
			snapshot: firstSnapshot,
		});
		expect(restoredFirst.errors).toEqual([]);
		expect(readFileSync(live, 'utf8'), 'the FIRST record gets its own bytes back').toBe('FIRST');

		rmSync(live); // the first holder's file goes again; the second's undelete follows
		const restoredSecond = await restoreDeletedSectionMediaFiles(SECTION, second, MEDIA_COLUMN, {
			mediaRoot: ROOT,
			snapshot: secondSnapshot,
		});
		expect(restoredSecond.errors).toEqual([]);
		expect(readFileSync(live, 'utf8')).toBe('SECOND');
		rmSync(live);
	}, 60_000);

	test('a version of ANOTHER section with the same section_id is never taken (the tag names section_tipo AND section_id)', async () => {
		const sectionId = await scratchRecord();
		const stem = `cross_${sectionId}`;
		const snapshot = await holdThenDelete(sectionId, stem, 'MINE', new Date(2026, 0, 1, 10, 0));
		// A record of another section sharing the type folder held the stem later, with
		// the same section_id (ids are per section): its version is the NEWEST.
		const dir = `${ROOT}/image/${image?.defaultQuality}/${bucketOf(sectionId)}`;
		const theirs = `${dir}/deleted/${stem}_deleted_2026-01-02_1000_rzzother1_${sectionId}.jpg`;
		writeFileSync(theirs, 'THEIRS');
		const restored = await restoreDeletedSectionMediaFiles(SECTION, sectionId, MEDIA_COLUMN, {
			mediaRoot: ROOT,
			snapshot,
		});
		expect(restored.errors).toEqual([]);
		expect(readFileSync(`${dir}/${stem}.jpg`, 'utf8')).toBe('MINE');
		expect(readFileSync(theirs, 'utf8')).toBe('THEIRS');
		rmSync(`${dir}/${stem}.jpg`);
		rmSync(theirs);
	}, 60_000);

	test('a FILE-level retirement names its record (`_f`) and STAYS retired: the undelete takes only the record deletion (`_r`)', async () => {
		const sectionId = await scratchRecord();
		const stem = `filelevel_${sectionId}`;
		await setValue(sectionId, STEM_SIBLING, stem);
		const pathOpts = {
			...(await resolveMediaPathOptions(IMAGE, SECTION, sectionId)),
			mediaRoot: ROOT,
		};
		const identity = { componentTipo: IMAGE, sectionTipo: SECTION, sectionId, lang: null };
		const modified = buildMediaLocation(image, identity, 'modified', 'jpg', pathOpts).absolutePath;
		mkdirSync(dirname(modified), { recursive: true });
		writeFileSync(modified, 'EDIT');
		// the operator deletes the 'modified' quality while the record lives
		const retired = deleteVersionCore(image, identity, pathOpts, 'modified', 'jpg');
		expect(retired ?? '').toEndWith(`_f${SECTION}_${sectionId}.jpg`);
		const snapshot = await holdThenDelete(sectionId, stem, 'MINE', new Date(2026, 0, 3, 10, 0));
		const restored = await restoreDeletedSectionMediaFiles(SECTION, sectionId, MEDIA_COLUMN, {
			mediaRoot: ROOT,
			snapshot,
		});
		expect(restored.errors, 'an attributed file-level version is no unattributed line').toEqual([]);
		expect(existsSync(modified), 'the deliberately deleted quality stays deleted').toBe(false);
		expect(existsSync(retired ?? ''), 'still in deleted/').toBe(true);
		expect(restored.files.length).toBe(1); // the record deletion's own default-quality file
		for (const path of [...restored.files, retired ?? '']) rmSync(path, { force: true });
	}, 60_000);

	test("the NEWEST of the record's own history decides: a later `_f` keeps an older backup and an older `_r` deleted", async () => {
		// An IDENTIFIER stem (no image_id): its ownerless backups are the record's own history.
		const sectionId = await scratchRecord();
		const pathOpts = {
			...(await resolveMediaPathOptions(PLAIN_IMAGE, SECTION, sectionId)),
			mediaRoot: ROOT,
		};
		const identity = identityOf(sectionId, PLAIN_IMAGE);
		const live = buildMediaLocation(
			image,
			identity,
			image.defaultQuality,
			'jpg',
			pathOpts,
		).absolutePath;
		const { dir, base } = {
			dir: `${dirname(live)}/deleted`,
			base: live.slice(dirname(live).length + 1, -4),
		};
		mkdirSync(dir, { recursive: true });
		const history = [
			`${dir}/${base}_deleted_2026-01-01_1000_r${SECTION}_${sectionId}.jpg`, // an earlier deletion
			`${dir}/${base}_deleted_2026-01-02_1000.jpg`, // an overwrite backup
			`${dir}/${base}_deleted_2026-01-03_1000_f${SECTION}_${sectionId}.jpg`, // the operator deleted it
		];
		for (const path of history) writeFileSync(path, path);
		const restored = await restoreDeletedSectionMediaFiles(
			SECTION,
			sectionId,
			{ [PLAIN_IMAGE]: [{ lang: null, files_info: [] }] },
			{ mediaRoot: ROOT },
		);
		expect(restored.errors).toEqual([]);
		expect(existsSync(live), 'the quality the record outlived stays deleted').toBe(false);
		for (const path of history) expect(existsSync(path)).toBe(true);
		// …and when the record's DELETION is newest, it is taken (the control)
		const deletion = `${dir}/${base}_deleted_2026-01-04_1000_r${SECTION}_${sectionId}.jpg`;
		writeFileSync(deletion, 'DELETION');
		await restoreDeletedSectionMediaFiles(
			SECTION,
			sectionId,
			{ [PLAIN_IMAGE]: [{ lang: null, files_info: [] }] },
			{ mediaRoot: ROOT },
		);
		expect(readFileSync(live, 'utf8')).toBe('DELETION');
		for (const path of [live, ...history]) rmSync(path, { force: true });
	}, 60_000);

	test('image_id stem: "not restored" only when an UNTAGGED version is newer than the record\'s own history', async () => {
		const sectionId = await scratchRecord();
		const stem = `order_${sectionId}`;
		await setValue(sectionId, STEM_SIBLING, stem);
		const snapshot = (await readRecord(sectionId)).columns as Record<string, unknown>;
		const dir = `${ROOT}/image/${image.defaultQuality}/${bucketOf(sectionId)}/deleted`;
		mkdirSync(dir, { recursive: true });
		const own = `${dir}/${stem}_deleted_2026-01-02_1000_f${SECTION}_${sectionId}.jpg`;
		const older = `${dir}/${stem}_deleted_2026-01-01_1000.jpg`;
		const newer = `${dir}/${stem}_deleted_2026-01-03_1000.jpg`;
		writeFileSync(own, 'OWN_F');
		writeFileSync(older, 'OLDER');
		const restore = () =>
			restoreDeletedSectionMediaFiles(SECTION, sectionId, MEDIA_COLUMN, {
				mediaRoot: ROOT,
				snapshot,
			});
		const quiet = await restore();
		expect(quiet.files).toEqual([]);
		expect(quiet.errors, "the record's own `_f` is newer: its history says retired").toEqual([]);
		writeFileSync(newer, 'NEWER');
		const loud = await restore();
		expect(loud.files).toEqual([]);
		expect(loud.errors.some((line) => line.includes('not restored'))).toBe(true);
		for (const path of [own, older, newer]) {
			expect(existsSync(path)).toBe(true);
			rmSync(path);
		}
		await setValue(sectionId, STEM_SIBLING, '');
	}, 60_000);

	test('one minute, several retirements: the shared `-n` ladder is event order, whatever the tags or mtimes', async () => {
		const sectionId = await scratchRecord();
		const pathOpts = {
			...(await resolveMediaPathOptions(PLAIN_IMAGE, SECTION, sectionId)),
			mediaRoot: ROOT,
		};
		const identity = identityOf(sectionId, PLAIN_IMAGE);
		const live = buildMediaLocation(
			image,
			identity,
			image.defaultQuality,
			'jpg',
			pathOpts,
		).absolutePath;
		mkdirSync(dirname(live), { recursive: true });
		const column = { [PLAIN_IMAGE]: [{ lang: null, files_info: [] }] };
		const minute = new Date(2026, 1, 1, 10, 30);
		/** Retire `bytes` from the live slot; its mtime is set AGAINST event order (an old upload). */
		const retire = (bytes: string, mtimeYear: number, kind: 'backup' | 'f' | 'r'): string => {
			writeFileSync(live, bytes);
			const mtime = new Date(mtimeYear, 0, 1);
			utimesSync(live, mtime, mtime);
			const moved = moveToDeleted(live, {
				now: minute,
				mediaRoot: ROOT,
				owner: kind === 'backup' ? null : identity,
				...(kind === 'r' ? { ofRecordDeletion: true as const } : {}),
			});
			if (moved === null) throw new Error('nothing moved');
			return moved;
		};
		const undelete = () =>
			restoreDeletedSectionMediaFiles(SECTION, sectionId, column, { mediaRoot: ROOT });
		// (a) backup, then `_f`, then the record deletion — all in one minute: the DELETION comes back
		const a = [
			retire('BACKUP', 2030, 'backup'),
			retire('EDIT', 2029, 'f'),
			retire('DELETION', 2020, 'r'),
		];
		expect(a.map((path) => path.match(/-(\d+)\.jpg$/)?.[1] ?? '0')).toEqual(['0', '1', '2']);
		await undelete();
		expect(readFileSync(live, 'utf8')).toBe('DELETION');
		for (const path of [live, ...a]) rmSync(path, { force: true });
		// (b) a data wipe's `_r`, a re-upload, then the operator deletes it (`_f`) — one minute:
		// the record outlived that file, nothing comes back
		const b = [retire('WIPED', 2030, 'r'), retire('EDIT', 2020, 'f')];
		const quietB = await undelete();
		expect(quietB.files).toEqual([]);
		expect(quietB.errors).toEqual([]);
		expect(existsSync(live), 'the `_f` is the newest entry').toBe(false);
		for (const path of b) rmSync(path, { force: true });
		// (c) same DAY, different minutes: an earlier `_r` never beats a later `_f`
		const dir = `${dirname(live)}/deleted`;
		const base = live.slice(dirname(live).length + 1, -4);
		const c = [
			`${dir}/${base}_deleted_2026-02-02_0900_r${SECTION}_${sectionId}.jpg`,
			`${dir}/${base}_deleted_2026-02-02_1030_f${SECTION}_${sectionId}.jpg`,
		];
		for (const path of c) writeFileSync(path, path);
		const quietC = await undelete();
		expect(quietC.files).toEqual([]);
		expect(quietC.errors).toEqual([]);
		expect(existsSync(live)).toBe(false);
		for (const path of c) expect(existsSync(path)).toBe(true);
		// positive control: without the later `_f`, the hand-built `_r` name IS read and taken
		rmSync(c[1] as string);
		await undelete();
		expect(readFileSync(live, 'utf8')).toBe(c[0] ?? '');
		rmSync(live);
	}, 60_000);

	test('census: every moveToDeleted retirement names its record — only the overwrite backup is ownerless', () => {
		const root = resolve(import.meta.dir, '../..');
		const calls: {
			file: string;
			ownerless: boolean;
			inBackup: boolean;
			recordKind: boolean;
			enclosing: string;
		}[] = [];
		for (const file of new Bun.Glob('{src,tools}/**/*.ts').scanSync({ cwd: root })) {
			const source = readFileSync(join(root, file), 'utf8');
			for (const match of source.matchAll(/\bmoveToDeleted\(/g)) {
				const at = match.index ?? 0;
				if (source.slice(Math.max(0, at - 16), at).includes('function ')) continue;
				let depth = 0;
				let end = at + 'moveToDeleted'.length;
				for (; end < source.length; end++) {
					if (source[end] === '(') depth++;
					if (source[end] === ')' && --depth === 0) break;
				}
				const args = source.slice(at, end);
				const owner = /\bowner:\s*([^,\n}]+)/.exec(args)?.[1]?.trim();
				const enclosing =
					source
						.slice(0, at)
						.match(/function (\w+)\s*\(/g)
						?.at(-1) ?? '';
				calls.push({
					file,
					ownerless: owner === undefined || owner === 'null',
					inBackup: enclosing.includes('renameOldFiles'),
					// fail-closed: ANY ofRecordDeletion spelling or a spread may lay `_r`
					recordKind: /\bofRecordDeletion\b|\.\.\./.test(args),
					enclosing,
				});
			}
		}
		const ownerless = calls.filter((call) => call.ownerless);
		expect(ownerless.map((call) => `${call.file}${call.inBackup ? ' (backup)' : ''}`)).toEqual([
			'src/core/media/file_ops.ts (backup)',
		]);
		// floor: the retirement doors the census sees (record deletion — one walk over recordMediaPaths, twins ×2, repair,
		// thumb, overlay, posterframe, ingest ×2, versions ×3, backup) — a scan that finds
		// nothing would pass vacuously
		expect(calls.length).toBeGreaterThanOrEqual(13);
		// the `_r` kind — the one an undelete takes — is the record deletion's ALONE
		expect(
			calls.filter((call) => call.recordKind).map((call) => `${call.file} ${call.enclosing}`),
		).toEqual(['src/core/media/file_ops.ts function removeSectionMediaFiles(']);
	});

	test('an OWNERLESS version of a shared stem is never taken: the restore says so, nothing moves', async () => {
		const sectionId = await scratchRecord();
		const stem = `legacy_${sectionId}`;
		await setValue(sectionId, STEM_SIBLING, stem);
		const snapshot = (await readRecord(sectionId)).columns as Record<string, unknown>;
		const dir = `${ROOT}/image/${image.defaultQuality}/${bucketOf(sectionId)}`;
		const ownerless = `${dir}/deleted/${stem}_deleted_2025-01-01_1000.jpg`;
		mkdirSync(dirname(ownerless), { recursive: true });
		writeFileSync(ownerless, 'WHOSE');
		const restored = await restoreDeletedSectionMediaFiles(SECTION, sectionId, MEDIA_COLUMN, {
			mediaRoot: ROOT,
			snapshot,
		});
		expect(restored.files).toEqual([]);
		expect(restored.errors.some((line) => line.includes('not restored'))).toBe(true);
		expect(restored.errors.join(' ')).not.toContain(ROOT); // a wire sentence, no path
		expect(existsSync(`${dir}/${stem}.jpg`)).toBe(false);
		expect(readFileSync(ownerless, 'utf8')).toBe('WHOSE');
		rmSync(ownerless);
		await setValue(sectionId, STEM_SIBLING, '');
	}, 60_000);
});

describe('L8 duplicate: the clone names its files by ITS identifier, never by the source stem (OD-1 ruled b)', () => {
	test('the file walk copies <stem>.jpg to <IMAGE>_<SECTION>_<clone>.jpg; the source stays intact', async () => {
		const { sectionId, stem } = await stemRecord();
		const target = await scratchRecord();
		const bucket = bucketOf(sectionId);
		const source = `${ROOT}/image/original/${bucket}/${stem}.jpg`;
		await makeJpeg(source);
		const before = readFileSync(source);
		const sourceColumns = {
			...((await readRecord(sectionId)).columns as Record<string, unknown>),
			media: { [IMAGE]: [{ lang: null, files_info: [] }] },
		};
		const { perComponent } = await duplicateSectionMediaFiles(
			SECTION,
			sectionId,
			target,
			sourceColumns,
			{ mediaRoot: ROOT },
		);
		const copy = perComponent.find((entry) => entry.tipo === IMAGE);
		expect(copy?.sourceFiles).toBe(1);
		expect(copy?.copiedFiles).toBe(1);
		expect(copy?.error).toBeUndefined();
		const cloneFile = `${ROOT}/image/original/${bucketOf(target)}/${IMAGE}_${SECTION}_${target}.jpg`;
		expect(existsSync(cloneFile)).toBe(true);
		expect(readFileSync(cloneFile).equals(before)).toBe(true);
		expect(readFileSync(source).equals(before)).toBe(true);
	}, 60_000);

	test('the record duplicate CLEARS the clone sibling, reports it, and the clone index names its own files', async () => {
		const { sectionId, stem } = await stemRecord();
		const bucket = bucketOf(sectionId);
		const source = `${ROOT}/image/original/${bucket}/${stem}.jpg`;
		await makeJpeg(source);
		// The source's index claims its stem file, so the duplicate has a media copy to make.
		const table = await getMatrixTableFromTipo(SECTION);
		await updateMatrixKeyData(table as string, SECTION, sectionId, 'media', IMAGE, [
			{
				lang: null,
				files_info: [
					{
						quality: 'original',
						extension: 'jpg',
						file_exist: true,
						file_path: `/image/original/${bucket}/${stem}.jpg`,
					},
				],
			},
		]);
		const { sectionId: clone, media } = await duplicateSectionRecordWithVerdict(
			SECTION,
			sectionId,
			USER_ID,
			new Date(),
			new Set(),
			{ mediaRoot: ROOT },
		);
		scratch.push(clone);
		// The clone does NOT carry the sibling: its stem resolves to null (the identifier).
		const cloneRecord = await readRecord(clone);
		const siblingItems = (cloneRecord.columns.string as Record<string, unknown> | null)?.[
			STEM_SIBLING
		];
		expect(siblingItems).toBeUndefined();
		expect(await resolveFileIdOverride(IMAGE, SECTION, clone)).toBeNull();
		// Reported on the image's verdict, complete, under the clone's identifier.
		const verdict = media.find((entry) => entry.tipo === IMAGE);
		expect(verdict?.clearedStemSibling).toBe(STEM_SIBLING);
		expect(verdict?.incomplete).toBe(false);
		expect(verdict?.copiedFiles).toBe(1);
		const cloneFile = `${ROOT}/image/original/${bucketOf(clone)}/${IMAGE}_${SECTION}_${clone}.jpg`;
		expect(existsSync(cloneFile)).toBe(true);
		expect(existsSync(source)).toBe(true);
		// The source keeps its stem (nothing of the source was touched).
		expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(stem);
	}, 60_000);
});

describe('L12 a stem another record of the section holds is refused on save AND upload (OD-1 ruled c)', () => {
	test("saving record B's sibling to record A's stem is refused (media.stem_in_use, naming A); a free stem saves", async () => {
		const { sectionId: a, stem } = await stemRecord();
		const b = await scratchRecord();
		const refusal = await setValue(b, STEM_SIBLING, stem).then(
			() => null,
			(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
		);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_id).toBe(a);
		// Nothing written on B — the refusal rolled the save back.
		expect(await resolveFileIdOverride(IMAGE, SECTION, b)).toBeNull();
		// The same value with surrounding whitespace is the same stem (the resolver trims).
		const padded = await setValue(b, STEM_SIBLING, `  ${stem} `).then(
			() => null,
			(error: unknown) => (error as { code?: string }).code ?? 'other',
		);
		expect(padded).toBe('media.stem_in_use');
		// Control: a free stem saves, and re-saving A's OWN stem on A is not "another record".
		await setValue(b, STEM_SIBLING, stemFor(b));
		expect(await resolveFileIdOverride(IMAGE, SECTION, b)).toBe(stemFor(b));
		await setValue(a, STEM_SIBLING, stem);
		expect(await resolveFileIdOverride(IMAGE, SECTION, a)).toBe(stem);
	}, 60_000);

	test('the SQL fold of a stem equals the JS one whatever the database ctype (RDA-187)', async () => {
		// `COLLATE "C"` on the input is what a value of a C-ctype database carries
		for (const stem of ['ÁNFORA_1', 'A\u0301NFORA_1', 'ΑΜΦΟΡΑ', 'МОНЕТА', 'MI-001', 'ΣΑΣ']) {
			const [row] = (await sql.unsafe(
				`SELECT ${fileNameFoldSql('$1::text COLLATE "C"')} AS fold, lower($1::text COLLATE "C") AS plain`,
				[stem],
			)) as { fold: string; plain: string }[];
			expect(row?.fold).toBe(foldStem(stem));
			// FLOOR: the ctype under test really folds ASCII only
			if (stem === 'МОНЕТА') expect(row?.plain).toBe(stem);
		}
		// every character with letter case this server's Unicode version knows
		const cased = Array.from({ length: 0x1ffff }, (_, code) => code)
			.filter((code) => code > 0 && !(code >= 0xd800 && code <= 0xdfff))
			.map((code) => String.fromCodePoint(code))
			.filter((character) => /\p{Changes_When_Casemapped}/u.test(character));
		expect(cased.length).toBeGreaterThan(2_500);
		const rows = (await sql.unsafe(
			`SELECT ${fileNameFoldSql('c')} AS fold, unicode_assigned(c) AS known FROM unnest(string_to_array($1::text, ' ')) WITH ORDINALITY AS t(c, n) ORDER BY n`,
			[cased.join(' ')],
		)) as { fold: string; known: boolean }[];
		expect(rows.filter((row) => row.known).length).toBeGreaterThan(2_500);
		const apart = cased.filter(
			(character, index) => rows[index]?.known && rows[index]?.fold !== foldStem(character),
		);
		expect(apart).toEqual([]);
	});

	test('names a case-folding volume keeps in one file are one name, and only those (RDA-640)', () => {
		for (const [one, other] of [
			['ΣΑΣ', 'σας'],
			['ΣΑΣ', 'σασ'],
			['straße', 'STRASSE'],
			['STRAẞE', 'strasse'],
			['İznik', 'i\u0307znik'],
			['ᾠδή', 'ὨΙΔΉ'],
			['ﬁbula', 'FIBULA'],
			['µm', 'ΜM'],
		] as const) {
			expect({ one, other, fold: foldStem(one) }).toEqual({ one, other, fold: foldStem(other) });
		}
		// Turkish dotless ı is its own letter, and a superscript is not a digit
		expect(foldStem('ısı')).not.toBe(foldStem('isi'));
		expect(foldStem('m²')).not.toBe(foldStem('m2'));
	});

	test('a save of ΣΑΣ or STRASSE is refused while another record holds σας or straße (RDA-640)', async () => {
		for (const [held, asked] of [
			['σας', 'ΣΑΣ'],
			['straße', 'STRASSE'],
		] as const) {
			const holder = await scratchRecord();
			const claimant = await scratchRecord();
			await setValue(holder, STEM_SIBLING, `${held}_${holder}`);
			const code = await setValue(claimant, STEM_SIBLING, `${asked}_${holder}`).then(
				() => null,
				(error: unknown) => (error as { code?: string }).code ?? 'other',
			);
			expect({ asked, code }).toEqual({ asked, code: 'media.stem_in_use' });
		}
	}, 60_000);

	test('a PADDED holder is matched too: the sibling is STORED TRIMMED, so " photo_N" on A and "photo_N" on B cannot coexist (2026-11-14)', async () => {
		const a = await scratchRecord();
		const b = await scratchRecord();
		const stem = stemFor(a);
		await setValue(a, STEM_SIBLING, `  ${stem} `);
		// The stored byte IS the stem (the probe reads the stored value byte-exact).
		const stored = (await readRecord(a)).columns.string as Record<
			string,
			{ value?: unknown }[]
		> | null;
		expect(stored?.[STEM_SIBLING]?.map((item) => item.value)).toEqual([stem]);
		expect(await resolveFileIdOverride(IMAGE, SECTION, a)).toBe(stem);
		// Before: A's padded value missed B's exact probe and both resolved photo_N.
		const refusal = await setValue(b, STEM_SIBLING, stem).then(
			() => null,
			(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
		);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_id).toBe(a);
		expect(await resolveFileIdOverride(IMAGE, SECTION, b)).toBeNull();
	}, 60_000);

	test('RCZ-039: a stem differing only by CASE or Unicode normalization is the same file on a case-insensitive volume — refused', async () => {
		const { sectionId: a, stem } = await stemRecord();
		const b = await scratchRecord();
		for (const variant of [stem.toUpperCase(), `Photo_${a}`]) {
			const refusal = await setValue(b, STEM_SIBLING, variant).then(
				() => null,
				(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
			);
			expect(refusal?.code, variant).toBe('media.stem_in_use');
			expect(refusal?.details?.section_id, variant).toBe(a);
		}
		// NFC vs NFD: 'é' composed on A, decomposed on C
		const c = await scratchRecord();
		const d = await scratchRecord();
		await setValue(c, STEM_SIBLING, `caf\u00e9_${c}`);
		const nfd = await setValue(d, STEM_SIBLING, `CAFE\u0301_${c}`).then(
			() => null,
			(error: unknown) => (error as { code?: string }).code ?? 'other',
		);
		expect(nfd).toBe('media.stem_in_use');
		expect(await resolveFileIdOverride(IMAGE, SECTION, b)).toBeNull();
	}, 60_000);

	test('a PHP-era pair already sharing a stem: the UPLOAD to one is refused before anything moves', async () => {
		const { sectionId: a, stem } = await stemRecord();
		const b = await scratchRecord();
		// Plant the shared stem UNDER the save rule (a PHP-era row): the writer home, no chokepoint.
		const table = await getMatrixTableFromTipo(SECTION);
		await updateMatrixKeyData(table as string, SECTION, b, 'string', STEM_SIBLING, [
			{ id: 1, value: stem, lang: 'lg-nolan' },
		]);
		expect(await resolveFileIdOverride(IMAGE, SECTION, b)).toBe(stem);
		const keyDir = `kd_shared_${b}`;
		const staged = `${stagingDir(USER_ID, keyDir, ROOT)}/staged.jpg`;
		await makeJpeg(staged);
		const sectionScoped = await resolveMediaPathOptions(IMAGE, SECTION);
		const refusal = await processUploadedFile({
			spec: image,
			identity: identityOf(b),
			pathOpts: { ...sectionScoped, mediaRoot: ROOT },
			userId: USER_ID,
			keyDir,
			tmpName: 'staged.jpg',
			extension: 'jpg',
		}).then(
			() => null,
			(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
		);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_id).toBe(a);
		// The staged file is still staged; nothing landed under the shared stem.
		expect(existsSync(staged)).toBe(true);
		expect(existsSync(`${ROOT}/image/original/${bucketOf(b)}/${stem}.jpg`)).toBe(false);
	}, 60_000);
});

describe('L13 the sibling is LOCKED while managed files exist under its stem (OD-3 ruled c)', () => {
	test('changing a stem with a file under it is refused naming the file; after the file is gone it saves', async () => {
		// The lock reads the CONFIGURED (suite) media root — the chokepoint has no
		// scratch root to be handed — so, as L6 does, ONE file is planted there by
		// path and removed by path.
		const { sectionId, stem } = await stemRecord();
		const resolved = await resolveMediaPathOptions(IMAGE, SECTION, sectionId);
		const file = buildMediaLocation(image, identityOf(sectionId), 'original', 'jpg', resolved);
		expect(file.relativePath.endsWith(`/${stem}.jpg`)).toBe(true);
		if (existsSync(file.absolutePath)) {
			throw new Error(`refusing to adopt an existing file: ${file.absolutePath}`);
		}
		mkdirSync(dirname(file.absolutePath), { recursive: true });
		writeFileSync(file.absolutePath, 'not-a-jpeg: the lock asks only whether the file exists');
		try {
			const renamed = `${stem}_renamed`;
			const refusal = await setValue(sectionId, STEM_SIBLING, renamed).then(
				() => null,
				(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
			);
			expect(refusal?.code).toBe('media.stem_locked');
			expect(String(refusal?.details?.files)).toContain(file.relativePath);
			// The stored stem is unchanged, the file untouched.
			expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(stem);
			expect(existsSync(file.absolutePath)).toBe(true);
			// Re-saving the SAME stem is no change: accepted (padding included).
			await setValue(sectionId, STEM_SIBLING, ` ${stem}`);
			expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(stem);
			// Clearing the sibling while files exist is a change too: refused.
			const cleared = await saveComponentData({
				componentTipo: STEM_SIBLING,
				sectionTipo: SECTION,
				sectionId,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', id: null, value: [] }],
				userId: USER_ID,
			}).then(
				() => null,
				(error: unknown) => (error as { code?: string }).code ?? 'other',
			);
			expect(cleared).toBe('media.stem_locked');
			// The remedy: delete the media first — then the rename saves.
			rmSync(file.absolutePath);
			await setValue(sectionId, STEM_SIBLING, renamed);
			expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(renamed);
		} finally {
			rmSync(file.absolutePath, { force: true });
		}
	}, 60_000);

	test('files uploaded while the sibling was EMPTY sit under the IDENTIFIER: setting a first stem is refused naming them; after they are gone it saves (2026-11-14)', async () => {
		const sectionId = await scratchRecord();
		// An empty sibling resolves no stem: the upload lands under {component}_{section}_{id}.
		const resolved = await resolveMediaPathOptions(IMAGE, SECTION, sectionId);
		expect(resolved.fileIdOverride).toBeNull();
		const file = buildMediaLocation(image, identityOf(sectionId), 'original', 'jpg', resolved);
		expect(file.relativePath.endsWith(`/${IMAGE}_${SECTION}_${sectionId}.jpg`)).toBe(true);
		if (existsSync(file.absolutePath)) {
			throw new Error(`refusing to adopt an existing file: ${file.absolutePath}`);
		}
		mkdirSync(dirname(file.absolutePath), { recursive: true });
		writeFileSync(file.absolutePath, 'not-a-jpeg: the lock asks only whether the file exists');
		try {
			const stem = stemFor(sectionId);
			// Before: the lock ran only for a NON-EMPTY stored stem, so this saved and
			// the uploaded files were orphaned under the identifier (the PHP behaviour).
			const refusal = await setValue(sectionId, STEM_SIBLING, stem).then(
				() => null,
				(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
			);
			expect(refusal?.code).toBe('media.stem_locked');
			expect(String(refusal?.details?.files)).toContain(file.relativePath);
			expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBeNull();
			expect(existsSync(file.absolutePath)).toBe(true);
			// The remedy: delete the media first — then the first stem saves.
			rmSync(file.absolutePath);
			await setValue(sectionId, STEM_SIBLING, stem);
			expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(stem);
		} finally {
			rmSync(file.absolutePath, { force: true });
		}
	}, 60_000);

	test('a LEGACY stem the law now refuses (& # ? %, RCD-17) still LOCKS the files under it; the remedy is renaming them on disk (RCD-17 residual)', async () => {
		// The save admits any value (the law is at the media doors), so a pre-RCD-17
		// stem is stored the way it was then. Its master sits on disk under that
		// name; the record-form builder refuses the name, so the path is spelled
		// from a VALID stem's location with the last segment swapped.
		for (const char of ['&', '#', '?', '%']) {
			const sectionId = await scratchRecord();
			const legacy = `R${char}D_${sectionId}`;
			await setValue(sectionId, STEM_SIBLING, legacy);
			const valid = stemFor(sectionId);
			// Section-scoped (the record form re-asserts the legacy stem); the
			// numeric bucket needs no record.
			const resolved = {
				...(await resolveMediaPathOptions(IMAGE, SECTION)),
				fileIdOverride: valid,
			};
			const validFile = buildMediaLocation(
				image,
				identityOf(sectionId),
				'original',
				'jpg',
				resolved,
			);
			const legacyRelative = validFile.relativePath.replace(`/${valid}.jpg`, `/${legacy}.jpg`);
			const legacyAbsolute = validFile.absolutePath.replace(`/${valid}.jpg`, `/${legacy}.jpg`);
			expect(legacyRelative.endsWith(`/${legacy}.jpg`)).toBe(true);
			for (const path of [legacyAbsolute, validFile.absolutePath]) {
				if (existsSync(path)) throw new Error(`refusing to adopt an existing file: ${path}`);
			}
			mkdirSync(dirname(legacyAbsolute), { recursive: true });
			writeFileSync(legacyAbsolute, 'not-a-jpeg: the lock asks only whether the file exists');
			try {
				// Before: filesUnderStem answered [] for any value failing the stem
				// law, the rename saved and the master was orphaned under the old name.
				const refusal = await setValue(sectionId, STEM_SIBLING, valid).then(
					() => null,
					(error: unknown) =>
						error as { code?: string; message?: string; details?: Record<string, unknown> },
				);
				expect(refusal?.code).toBe('media.stem_locked');
				expect(String(refusal?.details?.files)).toContain(legacyRelative);
				expect(String(refusal?.message)).toContain('rename those files');
				expect(await readStoredStem(sectionId)).toBe(legacy);
				expect(existsSync(legacyAbsolute)).toBe(true);
				// The remedy the sentence names: rename the files on disk, then set it.
				renameSync(legacyAbsolute, validFile.absolutePath);
				await setValue(sectionId, STEM_SIBLING, valid);
				expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(valid);
				expect(existsSync(validFile.absolutePath)).toBe(true);
			} finally {
				rmSync(legacyAbsolute, { force: true });
				rmSync(validFile.absolutePath, { force: true });
			}
		}
	}, 60_000);

	test("a stored stem that names ANOTHER record's file, or is no path segment, is judged by the files alone: none → it renames", async () => {
		// 'x_test3_5' parses as test3/5's file (the media-protection grammar): the
		// record form refuses it, but the lock asks only whether files exist under
		// it. A value that is no single path segment ('..', 'a/b') can name no file.
		for (const stored of ['x_test3_5', '..', 'a/b']) {
			const sectionId = await scratchRecord();
			await setValue(sectionId, STEM_SIBLING, stored);
			expect(await readStoredStem(sectionId)).toBe(stored);
			await setValue(sectionId, STEM_SIBLING, stemFor(sectionId));
			expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(stemFor(sectionId));
		}
	}, 60_000);

	test("a stored stem naming ANOTHER record whose files those ARE (its own address) does not lock: the files stay that record's; when that record no longer names them, the lock holds (RCD-17 residual)", async () => {
		// Record A uploaded with an empty sibling: its file sits under its own
		// identifier. Record B stores A's identifier (written before the grammar
		// rule). Same bucket, so B's lock probe reaches A's file.
		let a = await scratchRecord();
		let b = await scratchRecord();
		while (bucketOf(a) !== bucketOf(b)) {
			a = b;
			b = await scratchRecord();
		}
		const aResolved = await resolveMediaPathOptions(IMAGE, SECTION, a);
		expect(aResolved.fileIdOverride).toBeNull();
		const aFile = buildMediaLocation(image, identityOf(a), 'original', 'jpg', aResolved);
		const aStem = buildMediaIdentifier(identityOf(a));
		expect(aFile.relativePath.endsWith(`/${aStem}.jpg`)).toBe(true);
		if (existsSync(aFile.absolutePath)) {
			throw new Error(`refusing to adopt an existing file: ${aFile.absolutePath}`);
		}
		mkdirSync(dirname(aFile.absolutePath), { recursive: true });
		writeFileSync(aFile.absolutePath, 'not-a-jpeg: the lock asks only whether the file exists');
		try {
			await setValue(b, STEM_SIBLING, aStem);
			expect(await readStoredStem(b)).toBe(aStem);
			// Before: media.stem_locked naming A's file, remedy "rename those files"
			// — following it would break A's media; B locked while A has media.
			await setValue(b, STEM_SIBLING, stemFor(b));
			expect(await resolveFileIdOverride(IMAGE, SECTION, b)).toBe(stemFor(b));
			expect(existsSync(aFile.absolutePath)).toBe(true);
			// Control: A names its files by its own stem now, so the file under A's
			// identifier is no longer A's: B's stored value locks it again.
			await setValue(b, STEM_SIBLING, aStem);
			// A's own lock refuses the set while the file sits under its identifier:
			// moved aside for A's set, then put back.
			renameSync(aFile.absolutePath, `${aFile.absolutePath}.aside`);
			try {
				await setValue(a, STEM_SIBLING, stemFor(a));
			} finally {
				renameSync(`${aFile.absolutePath}.aside`, aFile.absolutePath);
			}
			expect(await resolveFileIdOverride(IMAGE, SECTION, a)).toBe(stemFor(a));
			const refusal = await setValue(b, STEM_SIBLING, stemFor(b)).then(
				() => null,
				(error: unknown) =>
					error as { code?: string; message?: string; details?: Record<string, unknown> },
			);
			expect(refusal?.code).toBe('media.stem_locked');
			expect(String(refusal?.details?.files)).toContain(aFile.relativePath);
			expect(await readStoredStem(b)).toBe(aStem);
		} finally {
			rmSync(aFile.absolutePath, { force: true });
			rmSync(`${aFile.absolutePath}.aside`, { force: true });
		}
	}, 60_000);

	test('a record with NO files under its stem renames freely (the lock is the files, not the value)', async () => {
		const { sectionId, stem } = await stemRecord();
		await setValue(sectionId, STEM_SIBLING, `${stem}_b`);
		expect(await resolveFileIdOverride(IMAGE, SECTION, sectionId)).toBe(`${stem}_b`);
	}, 60_000);
});

describe('L9 refusals: a stem that is no file name, or names another record, is refused', () => {
	test('the stem law (pure)', () => {
		const own = identityOf(7);
		for (const bad of ['a/b', 'a\\b', '.', '..', 'x"y', 'a<b', 'a>b', 'a\0b', 'a\nb']) {
			expect(() => assertMediaFileStem(bad, own)).toThrow(/image_id file name/);
		}
		// another record's file name (the media-protection grammar maps it to 8 / zzother1)
		expect(() => assertMediaFileStem(`${IMAGE}_${SECTION}_8`, own)).toThrow(/names record/);
		expect(() => assertMediaFileStem('x_zzother1_7', own)).toThrow(/names record/);
		// its own identifier, a plain stem, and one mapping to itself are accepted
		expect(assertMediaFileStem(`${IMAGE}_${SECTION}_7`, own)).toBe(`${IMAGE}_${SECTION}_7`);
		expect(assertMediaFileStem('photo_2', own)).toBe('photo_2');
		expect(assertMediaFileStem(`scan_${SECTION}_7`, own)).toBe(`scan_${SECTION}_7`);
	});

	test('the stem LOCK spells a refused STORED stem as one path segment, never as a folder (RCD-17 residual)', () => {
		const own = identityOf(7);
		const opts = { maxItemsFolder: 1000, initialMediaPath: '', mediaRoot: ROOT };
		for (const legacy of ['R&D_1', 'inv#3', 'a?b', '50%_off', 'x"y', 'a\\b', 'x_zzother1_7']) {
			expect(isStoredStemSegment(legacy)).toBe(true);
			const location = buildStoredStemLocation(image, own, legacy, 'original', 'jpg', opts);
			expect(location.relativePath).toBe(`${image.folder}/original/0/${legacy}.jpg`);
		}
		for (const bad of ['', '.', '..', 'a/b', '/x', 'a\0b']) {
			expect(isStoredStemSegment(bad)).toBe(false);
			expect(() => buildStoredStemLocation(image, own, bad, 'original', 'jpg', opts)).toThrow(
				/no single path segment/,
			);
		}
	});

	test('a refused stem stops the upload before anything is written', async () => {
		for (const bad of ['a/b', '..', 'x"y', 'R&D_1', 'inv#3']) {
			const sectionId = await scratchRecord();
			await setValue(sectionId, STEM_SIBLING, bad);
			await expect(resolveFileIdOverride(IMAGE, SECTION, sectionId)).rejects.toThrow(
				/image_id file name/,
			);
		}
		const sectionId = await scratchRecord();
		await setValue(sectionId, STEM_SIBLING, `${IMAGE}_${SECTION}_${sectionId + 1}`);
		const keyDir = `kd_refused_${sectionId}`;
		const staged = `${stagingDir(USER_ID, keyDir, ROOT)}/staged.jpg`;
		await makeJpeg(staged);
		const sectionScoped = await resolveMediaPathOptions(IMAGE, SECTION);
		let refusal: unknown = null;
		try {
			await processUploadedFile({
				spec: image,
				identity: identityOf(sectionId),
				pathOpts: { ...sectionScoped, mediaRoot: ROOT },
				userId: USER_ID,
				keyDir,
				tmpName: 'staged.jpg',
				extension: 'jpg',
			});
		} catch (error) {
			refusal = error;
		}
		expect((refusal as { code?: string } | null)?.code).toBe('media.invalid_identifier');
		expect(existsSync(staged)).toBe(true);
		const dir = `${ROOT}/image/original/${bucketOf(sectionId)}`;
		expect(existsSync(`${dir}/${IMAGE}_${SECTION}_${sectionId + 1}.jpg`)).toBe(false);
		expect(existsSync(`${dir}/${IMAGE}_${SECTION}_${sectionId}.jpg`)).toBe(false);
	}, 60_000);
});

describe('L10 deleted versions match ONE stem exactly (T1-10 review)', () => {
	test("restoring 'coin_N' never takes 'coin_N_reverse''s soft-deleted bytes", async () => {
		const a = await scratchRecord();
		const b = await scratchRecord();
		const stemA = `coin_${a}`;
		const stemB = `coin_${a}_reverse`;
		await setValue(a, STEM_SIBLING, stemA);
		await setValue(b, STEM_SIBLING, stemB);
		const dirOf = (sectionId: number): string =>
			`${ROOT}/image/${image.defaultQuality}/${bucketOf(sectionId)}`;
		const liveA = `${dirOf(a)}/${stemA}.jpg`;
		const liveB = `${dirOf(b)}/${stemB}.jpg`;
		// The prefix collision needs both in ONE deleted/ folder.
		expect(dirOf(a)).toBe(dirOf(b));
		mkdirSync(dirOf(a), { recursive: true });
		writeFileSync(liveA, 'bytes of A');
		writeFileSync(liveB, 'bytes of B');
		const mediaColumn = { [IMAGE]: [{ lang: null, files_info: [] }] };
		const snapshotA = (await readRecord(a)).columns as Record<string, unknown>;
		const snapshotB = (await readRecord(b)).columns as Record<string, unknown>;
		const now = new Date(2026, 10, 12, 14, 0);
		for (const [sectionId, snapshot] of [
			[a, snapshotA],
			[b, snapshotB],
		] as const) {
			const removed = await removeSectionMediaFiles(SECTION, sectionId, mediaColumn, {
				mediaRoot: ROOT,
				snapshot,
				now,
			});
			expect(removed.errors).toEqual([]);
		}
		const deletedB = `${dirOf(b)}/deleted/${stemB}_deleted_2026-11-12_1400_r${SECTION}_${String(b)}.jpg`;
		expect(existsSync(deletedB)).toBe(true);
		const restored = await restoreDeletedSectionMediaFiles(SECTION, a, mediaColumn, {
			mediaRoot: ROOT,
			snapshot: snapshotA,
		});
		expect(restored.errors).toEqual([]);
		expect(readFileSync(liveA, 'utf8')).toBe('bytes of A');
		expect(existsSync(deletedB)).toBe(true);
		expect(existsSync(liveB)).toBe(false);
	});
});

describe('L11 camera / inventory names are stems: only a TIPO-shaped token names a record (T1-10 review)', () => {
	test('an all-digit "section" token names no record', () => {
		const own = identityOf(7);
		for (const name of ['IMG_20230512_142233', 'inv_1987_23', 'DSC_0001_2', 'scan_2024_07_15']) {
			expect(assertMediaFileStem(name, own)).toBe(name);
		}
		// tipo-shaped tokens still name a record
		expect(() => assertMediaFileStem('IMG_rsc170_142233', own)).toThrow(/names record/);
	});

	test('the media tools resolve a camera-name stem instead of refusing the record', async () => {
		const sectionId = await scratchRecord();
		await setValue(sectionId, STEM_SIBLING, 'IMG_20230512_142233');
		const ctx = await resolveMediaToolContext({
			tipo: IMAGE,
			section_tipo: SECTION,
			section_id: sectionId,
		});
		expect(ctx.pathOpts.fileIdOverride).toBe('IMG_20230512_142233');
	});
});

/**
 * RCD-17 — every stem the law ADMITS must survive the two places it is spelled
 * raw: the media URL (mediaUrlOf / defaultRasterUrl concatenate, the client does
 * too) and the SVG envelope's xlink:href attribute. Measured as an OUTCOME over
 * every printable ASCII character, not as a list of spellings: an admitted stem
 * whose URL parses to another path (`%`), loses its tail to a fragment (`#`) or
 * a query (`?`), or whose envelope is not well-formed XML (`&`), is a red.
 */
describe('L14 an admitted stem is URL- and XML-safe where it is spelled raw (RCD-17)', () => {
	const own = identityOf(7);
	// The module-level spec (narrowed at load): a describe-local null check does
	// not narrow inside the helper functions below.
	const spec = image;
	const pathOpts: MediaPathOptions = {
		initialMediaPath: '',
		maxItemsFolder: 1000,
		mediaRoot: ROOT,
	};
	const candidates: string[] = [];
	for (let code = 0x20; code <= 0x7e; code++) candidates.push(`a${String.fromCharCode(code)}b`);

	function urlDefect(stem: string): string | null {
		return urlDefectOf({ ...pathOpts, fileIdOverride: stem });
	}

	function urlDefectOf(opts: MediaPathOptions): string | null {
		for (const url of [
			mediaUrlOf(buildMediaLocation(spec, own, spec.defaultQuality, 'jpg', opts).relativePath),
			defaultRasterUrl(spec, own, opts),
		]) {
			const parsed = new URL(url, 'http://media.invalid');
			if (parsed.search !== '' || parsed.hash !== '') return `${url} splits (query/fragment)`;
			let decoded: string;
			try {
				decoded = decodeURIComponent(parsed.pathname);
			} catch {
				return `${url} does not decode`;
			}
			if (!decoded.endsWith(url)) return `${url} decodes to ${decoded}`;
		}
		return null;
	}

	function xmlDefect(stem: string): string | null {
		return xmlDefectOf({ ...pathOpts, fileIdOverride: stem });
	}

	function xmlDefectOf(opts: MediaPathOptions): string | null {
		const href = defaultRasterUrl(spec, own, opts);
		const svg = buildDefaultSvgString(10, 10, href);
		const attr = /xlink:href="([^"]*)"\/>/.exec(svg)?.[1];
		if (attr !== href) return `href attribute torn: ${svg}`;
		if (/[<&]/.test(attr)) return `href attribute not well-formed XML: ${attr}`;
		return null;
	}

	test('every admitted printable-ASCII stem yields an unsplit URL and a well-formed envelope', () => {
		const defects: string[] = [];
		for (const stem of candidates) {
			if (!isMediaFileStemName(stem)) continue;
			expect(assertMediaFileStem(stem, own)).toBe(stem);
			const why = urlDefect(stem) ?? xmlDefect(stem);
			if (why !== null) defects.push(`'${stem}': ${why}`);
		}
		expect(defects).toEqual([]);
	});

	test('& # ? % are refused by the law, with the refusal naming them', () => {
		for (const bad of ['R&D_1', 'inv#3', 'a?b', '50%_off', '%2e%2e']) {
			expect(isMediaFileStemName(bad)).toBe(false);
			expect(() => assertMediaFileStem(bad, own)).toThrow(/& # \? %/);
		}
	});

	// RCD-17 review: the additional_path FOLDER is spelled raw in the same URLs and
	// the same href, so its law must close the same sinks. Measured on the outcome
	// (the URL and the envelope), never on the refused-set spelling.
	test('every admitted printable-ASCII additional_path folder yields an unsplit URL and a well-formed envelope', () => {
		const defects: string[] = [];
		// Every ASCII code, controls included: a URL parser DROPS a tab or newline.
		const folders: string[] = [];
		for (let code = 0x00; code <= 0x7f; code++) folders.push(`a${String.fromCharCode(code)}b`);
		for (const raw of folders) {
			let folder: string;
			try {
				folder = normalizeAdditionalPath(raw);
			} catch {
				continue;
			}
			const opts = { ...pathOpts, additionalPathOverride: folder };
			const why = urlDefectOf(opts) ?? xmlDefectOf(opts);
			if (why !== null) defects.push(`'${raw}': ${why}`);
		}
		expect(defects).toEqual([]);
	});

	test('& # ? % in an additional_path folder are refused, with the refusal naming them', () => {
		for (const bad of ['R&D', 'box#2', 'q?x', '50%', 'oh/%2e%2e']) {
			expect(() => normalizeAdditionalPath(bad)).toThrow(/& # \? %/);
		}
	});

	test('the law still admits the ordinary inventory spellings', () => {
		for (const name of [
			'R-D_1',
			'inv 3',
			"o'brien",
			'coin(2)',
			'a+b',
			'a;b',
			'a=b',
			'a,b',
			'año_1',
		]) {
			expect(assertMediaFileStem(name, own)).toBe(name);
		}
	});
});
