/**
 * IMAGE_ID STEM UNIQUENESS AT THE MEDIA ADDRESS (RCD-37) — the C20 (c) rule
 * judged "a stem is unique in its section", but the file a stem names is
 * `folder + initial_media_path + /<quality> + bucket + /<stem>.<ext>`: no section
 * in it. A real section and its virtual (one component_image, one sibling, one
 * folder) — or two unrelated sections whose images share a folder — could each
 * hold the stem `inv001` in bucket 0, and an upload to one moved the other's
 * master to `deleted/` and replaced it.
 *
 * The rule now also refuses a stem whose RESOLVED ADDRESS (folder +
 * initial_media_path + bucket) another record's image already names, whatever
 * its section or sibling; the section rule itself is unchanged (bucket-agnostic,
 * as ruled). Controls: a different initial_media_path and a different bucket are
 * different addresses and save.
 *
 * RCD-37 review legs: the NAMED bucket (`additional_path`) is part of the address
 * (A6); a write of the bucket sibling itself — alone, or together with the stem —
 * is judged at the bucket it leaves (A7); a holder whose stored bucket the path
 * law refuses is no holder, never a 500 (A8); every holder is read, never a
 * capped first page (A9).
 *
 * Scratch discipline: scratch TLD `zzmiaddr` (swept after); its images live
 * under their own initial_media_path `/zzmiaddr…`, so no other gate's stems
 * share an address with these; every record is created at runtime; the upload
 * leg writes under a marked per-run scratch root.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import * as matrix from '../../src/core/db/matrix.ts';
import { updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import * as recordMemo from '../../src/core/db/record_memo.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { sweepFilesInfo } from '../../src/core/media/files_info_reconcile.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import {
	resolveAdditionalPathOverride,
	resolveFileIdOverride,
	resolveMediaPathOptions,
} from '../../src/core/media/ontology_path.ts';
import { buildMediaLocation } from '../../src/core/media/path.ts';
import { __test, HOLDER_PAGE_SIZE } from '../../src/core/media/stem_address.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { persistRecordKeys } from '../../src/core/section_record/index.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_stem_address');
const USER_ID = -1;
const image = mediaTypeOf('component_image');
if (image === null) throw new Error('component_image spec missing');

/** One bucket for every record (`max_items_folder` far above any id). */
const ONE_BUCKET = 1_000_000_000;
const SHARED_PATH = '/zzmiaddr';

/** REAL section R: image IMG names its files by SIB. */
const REAL = 'zzmiaddr1';
const IMG = 'zzmiaddr3';
const SIB = 'zzmiaddr4';
/** VIRTUAL of R, same initial_media_path → R's address. */
const VIRTUAL = 'zzmiaddr5';
/** VIRTUAL of R, its OWN initial_media_path → another address (control). */
const VIRTUAL_OTHER_PATH = 'zzmiaddr6';
/** UNRELATED real section P, own image + sibling, same folder as R. */
const PEER = 'zzmiaddr7';
const PEER_IMG = 'zzmiaddr9';
const PEER_SIB = 'zzmiaddr10';
/** UNRELATED real section Q, same folder, but one bucket PER RECORD (control). */
const BUCKETED = 'zzmiaddr11';
const BUCKETED_IMG = 'zzmiaddr13';
const BUCKETED_SIB = 'zzmiaddr14';
/** REAL section N: image NAMED_IMG names its files by NAMED_SIB, its folder by NAMED_BUCKET. */
const NAMED = 'zzmiaddr15';
const NAMED_IMG = 'zzmiaddr17';
const NAMED_SIB = 'zzmiaddr18';
const NAMED_BUCKET = 'zzmiaddr19';
/** VIRTUALS of N, same initial_media_path (two: the section rule is bucket-agnostic). */
const NAMED_V = 'zzmiaddr20';
const NAMED_V2 = 'zzmiaddr26';
/** REAL section PG, named buckets too: raw-planted PHP-era holders (A9; never createSectionRecord). */
const PAGED = 'zzmiaddr21';
const PAGED_IMG = 'zzmiaddr23';
const PAGED_SIB = 'zzmiaddr24';
const PAGED_BUCKET = 'zzmiaddr25';

/** A real section whose image_id image also names its folder by a bucket sibling (additional_path). */
function namedImageNodes(
	section: string,
	group: string,
	img: string,
	sib: string,
	bucket: string,
	order: number,
) {
	return [
		{
			tipo: section,
			parent: 'test1',
			model: 'section',
			order_number: order,
			properties: { initial_media_path: { [img]: SHARED_PATH } },
		},
		{ tipo: group, parent: section, model: 'section_group', order_number: 1 },
		{
			tipo: img,
			parent: group,
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: ONE_BUCKET, image_id: sib, additional_path: bucket },
		},
		{ tipo: sib, parent: group, model: 'component_input_text', order_number: 2 },
		{ tipo: bucket, parent: group, model: 'component_input_text', order_number: 3 },
	];
}

/** A virtual of `real` at the shared initial_media_path of `img`. */
function virtualNode(tipo: string, real: string, img: string, order: number) {
	return {
		tipo,
		parent: 'test1',
		model: 'section',
		order_number: order,
		relations: [{ tipo: real }, { tipo: 'test24' }],
		properties: { initial_media_path: { [img]: SHARED_PATH } },
	};
}

const ONTOLOGY = situation({
	name: 'image_id stem media address',
	tld: 'zzmiaddr',
	nodes: [
		{
			tipo: REAL,
			parent: 'test1',
			model: 'section',
			order_number: 93,
			properties: { initial_media_path: { [IMG]: SHARED_PATH } },
		},
		{ tipo: 'zzmiaddr2', parent: REAL, model: 'section_group', order_number: 1 },
		{
			tipo: IMG,
			parent: 'zzmiaddr2',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: ONE_BUCKET, image_id: SIB },
		},
		{ tipo: SIB, parent: 'zzmiaddr2', model: 'component_input_text', order_number: 2 },
		{
			tipo: VIRTUAL,
			parent: 'test1',
			model: 'section',
			order_number: 94,
			relations: [{ tipo: REAL }, { tipo: 'test24' }],
			properties: { initial_media_path: { [IMG]: SHARED_PATH } },
		},
		{
			tipo: VIRTUAL_OTHER_PATH,
			parent: 'test1',
			model: 'section',
			order_number: 95,
			relations: [{ tipo: REAL }, { tipo: 'test24' }],
			properties: { initial_media_path: { [IMG]: `${SHARED_PATH}_other` } },
		},
		{
			tipo: PEER,
			parent: 'test1',
			model: 'section',
			order_number: 96,
			properties: { initial_media_path: { [PEER_IMG]: SHARED_PATH } },
		},
		{ tipo: 'zzmiaddr8', parent: PEER, model: 'section_group', order_number: 1 },
		{
			tipo: PEER_IMG,
			parent: 'zzmiaddr8',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: ONE_BUCKET, image_id: PEER_SIB },
		},
		{ tipo: PEER_SIB, parent: 'zzmiaddr8', model: 'component_input_text', order_number: 2 },
		{
			tipo: BUCKETED,
			parent: 'test1',
			model: 'section',
			order_number: 97,
			properties: { initial_media_path: { [BUCKETED_IMG]: SHARED_PATH } },
		},
		{ tipo: 'zzmiaddr12', parent: BUCKETED, model: 'section_group', order_number: 1 },
		{
			tipo: BUCKETED_IMG,
			parent: 'zzmiaddr12',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: 1, image_id: BUCKETED_SIB },
		},
		{
			tipo: BUCKETED_SIB,
			parent: 'zzmiaddr12',
			model: 'component_input_text',
			order_number: 2,
		},
		...namedImageNodes(NAMED, 'zzmiaddr16', NAMED_IMG, NAMED_SIB, NAMED_BUCKET, 98),
		virtualNode(NAMED_V, NAMED, NAMED_IMG, 99),
		virtualNode(NAMED_V2, NAMED, NAMED_IMG, 101),
		...namedImageNodes(PAGED, 'zzmiaddr22', PAGED_IMG, PAGED_SIB, PAGED_BUCKET, 100),
	],
});

const scratch: { sectionTipo: string; sectionId: number }[] = [];
async function scratchRecord(sectionTipo: string): Promise<number> {
	const sectionId = await createSectionRecord(sectionTipo, USER_ID);
	scratch.push({ sectionTipo, sectionId });
	return sectionId;
}

/** A stem unique to this run and case (no digits after letters first: never a record's file name). */
let stemCounter = 0;
function freshStem(): string {
	stemCounter += 1;
	return `inv_${process.pid}_${Date.now()}_${stemCounter}`;
}

interface Refusal {
	code?: string;
	details?: Record<string, unknown>;
}

/** Save `stem` on `sibling` of the record: null when it saved, the error otherwise. */
async function saveStem(
	sectionTipo: string,
	sectionId: number,
	sibling: string,
	stem: string,
): Promise<Refusal | null> {
	return saveComponentData({
		componentTipo: sibling,
		sectionTipo,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value: stem, lang: 'lg-nolan' }] }],
		userId: USER_ID,
	}).then(
		(result) => {
			if (!result.ok) throw new Error(`saveStem ${sectionTipo}/${sectionId}: ${result.message}`);
			return null;
		},
		(error: unknown) => error as Refusal,
	);
}

/** A real 16x16 jpeg (ImageMagick) at an absolute path. */
async function makeJpeg(absolute: string, colour: string): Promise<void> {
	mkdirSync(dirname(absolute), { recursive: true });
	await runBinary([resolveMagick(), '-size', '16x16', `xc:${colour}`, absolute], {
		nice: false,
		env: magickTestEnv(),
	});
}

beforeAll(async () => {
	await ensureSituation(ONTOLOGY);
	resetMediaRoot(ROOT);
});

afterAll(async () => {
	const failures: string[] = [];
	for (const { sectionTipo, sectionId } of scratch) {
		try {
			const outcome = await deleteSectionRecord(sectionTipo, sectionId, USER_ID);
			if (outcome.removed !== true) failures.push(`${sectionTipo}/${sectionId}`);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[sectionTipo, sectionId],
			);
		} catch (error) {
			failures.push(`${sectionTipo}/${sectionId}: ${(error as Error).message}`);
		}
	}
	const pagedTable = await getMatrixTableFromTipo(PAGED);
	if (pagedTable !== null) {
		await sql.unsafe(`DELETE FROM "${pagedTable}" WHERE section_tipo = $1`, [PAGED]);
	}
	rmSync(ROOT, { recursive: true, force: true });
	expect(await dropSituation(ONTOLOGY)).toBe(0);
	if (failures.length > 0) throw new Error(`scratch records left behind: ${failures.join(' | ')}`);
});

describe('A1 the situation: R and its virtual V resolve ONE address for the same stem', () => {
	test('same folder + initial_media_path + bucket, no section in the path', async () => {
		const r = await resolveMediaPathOptions(IMG, REAL);
		const v = await resolveMediaPathOptions(IMG, VIRTUAL);
		expect(r.initialMediaPath).toBe(SHARED_PATH);
		expect(v.initialMediaPath).toBe(SHARED_PATH);
		expect(r.maxItemsFolder).toBe(v.maxItemsFolder);
	});
});

describe('A2 a stem another record holds AT THE SAME ADDRESS is refused, whatever its section', () => {
	test('virtual V claiming the stem real R holds is refused naming R (and the reverse)', async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		const v = await scratchRecord(VIRTUAL);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		const refusal = await saveStem(VIRTUAL, v, SIB, stem);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(REAL);
		expect(refusal?.details?.section_id).toBe(r);
		expect(await resolveFileIdOverride(IMG, VIRTUAL, v)).toBeNull();

		const second = freshStem();
		const v2 = await scratchRecord(VIRTUAL);
		const r2 = await scratchRecord(REAL);
		expect(await saveStem(VIRTUAL, v2, SIB, second)).toBeNull();
		const reverse = await saveStem(REAL, r2, SIB, second);
		expect(reverse?.code).toBe('media.stem_in_use');
		expect(reverse?.details?.section_tipo).toBe(VIRTUAL);
		expect(reverse?.details?.section_id).toBe(v2);
	}, 60_000);

	test("RCZ-039: the address probe folds case — V claiming R's stem in another case is refused", async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		const v = await scratchRecord(VIRTUAL);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		const refusal = await saveStem(VIRTUAL, v, SIB, stem.toUpperCase());
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(REAL);
		expect(refusal?.details?.section_id).toBe(r);
	}, 60_000);

	test('an UNRELATED section whose image shares the folder (another sibling) is refused too', async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		const p = await scratchRecord(PEER);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		const refusal = await saveStem(PEER, p, PEER_SIB, stem);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(REAL);
		expect(refusal?.details?.section_id).toBe(r);
		expect(await resolveFileIdOverride(PEER_IMG, PEER, p)).toBeNull();
	}, 60_000);

	test('the same-section sentence is unchanged; the cross-section one names the shared folder', async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		const r2 = await scratchRecord(REAL);
		const v = await scratchRecord(VIRTUAL);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		const same = (await saveStem(REAL, r2, SIB, stem)) as { publicMessage?: string } | null;
		expect(same?.publicMessage).toBe(
			`The file name '${stem}' is already used by record ${REAL}/${r} of this section: choose another one`,
		);
		const cross = (await saveStem(VIRTUAL, v, SIB, stem)) as { publicMessage?: string } | null;
		expect(cross?.publicMessage).toBe(
			`The file name '${stem}' is already used by record ${REAL}/${r}, whose media files share this folder: choose another one`,
		);
	}, 60_000);
});

describe('A3 controls: another address is free', () => {
	test('a virtual with its OWN initial_media_path takes the stem R holds', async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		const w = await scratchRecord(VIRTUAL_OTHER_PATH);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		expect(await saveStem(VIRTUAL_OTHER_PATH, w, SIB, stem)).toBeNull();
		expect(await resolveFileIdOverride(IMG, VIRTUAL_OTHER_PATH, w)).toBe(stem);
	}, 60_000);

	test('the same folder in ANOTHER BUCKET takes the stem (bucket is part of the address)', async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		// BUCKETED's bucket is its own section_id (max_items_folder 1): never R's '/0'.
		const q = await scratchRecord(BUCKETED);
		expect(q).toBeGreaterThan(0);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		expect(await saveStem(BUCKETED, q, BUCKETED_SIB, stem)).toBeNull();
		expect(await resolveFileIdOverride(BUCKETED_IMG, BUCKETED, q)).toBe(stem);
	}, 60_000);
});

describe('A4 two claims of one address at the same moment: exactly one commits', () => {
	test('R and V claiming one fresh stem concurrently never both store it', async () => {
		for (let round = 0; round < 6; round += 1) {
			const stem = freshStem();
			const r = await scratchRecord(REAL);
			const v = await scratchRecord(VIRTUAL);
			const outcomes = await Promise.all([
				saveStem(REAL, r, SIB, stem),
				saveStem(VIRTUAL, v, SIB, stem),
			]);
			const saved = outcomes.filter((outcome) => outcome === null).length;
			expect(saved).toBe(1);
			const refused = outcomes.find((outcome) => outcome !== null);
			expect(refused?.code).toBe('media.stem_in_use');
		}
	}, 120_000);
});

describe('A5 the upload door: a PHP-era cross-section pair never overwrites the other master', () => {
	test("uploading to V under the stem R's master already uses is refused; R's master is untouched", async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		const v = await scratchRecord(VIRTUAL);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		// Plant the shared stem on V UNDER the save rule (a PHP-era row: the writer home).
		const table = await getMatrixTableFromTipo(VIRTUAL);
		await updateMatrixKeyData(table as string, VIRTUAL, v, 'string', SIB, [
			{ id: 1, value: stem, lang: 'lg-nolan' },
		]);
		expect(await resolveFileIdOverride(IMG, VIRTUAL, v)).toBe(stem);
		// R's master, where both records' original lands.
		const master = `${ROOT}/image${SHARED_PATH}/original/0/${stem}.jpg`;
		await makeJpeg(master, 'red');
		const before = readFileSync(master);
		const keyDir = `kd_addr_${v}`;
		const staged = `${stagingDir(USER_ID, keyDir, ROOT)}/staged.jpg`;
		await makeJpeg(staged, 'blue');
		const sectionScoped = await resolveMediaPathOptions(IMG, VIRTUAL);
		const refusal = await processUploadedFile({
			spec: image,
			identity: { componentTipo: IMG, sectionTipo: VIRTUAL, sectionId: v, lang: null },
			pathOpts: { ...sectionScoped, mediaRoot: ROOT },
			userId: USER_ID,
			keyDir,
			tmpName: 'staged.jpg',
			extension: 'jpg',
		}).then(
			() => null,
			(error: unknown) => error as Refusal,
		);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(REAL);
		expect(refusal?.details?.section_id).toBe(r);
		// R's master: same bytes, same place; nothing moved to deleted/; V's file still staged.
		expect(existsSync(master)).toBe(true);
		expect(readFileSync(master).equals(before)).toBe(true);
		expect(existsSync(`${ROOT}/image${SHARED_PATH}/original/0/deleted`)).toBe(false);
		expect(existsSync(staged)).toBe(true);
	}, 60_000);
});

/** A text value as the sibling stores it. */
function textItems(value: string) {
	return [{ id: 1, value, lang: 'lg-nolan' }];
}

/** A record of `sectionTipo` with `bucket` saved on `bucketTipo` and, when given, `stem` on `sibling`. */
async function placedRecord(
	sectionTipo: string,
	bucketTipo: string,
	bucket: string,
	sibling: string,
	stem: string | null,
): Promise<number> {
	const id = await scratchRecord(sectionTipo);
	expect(await saveStem(sectionTipo, id, bucketTipo, bucket)).toBeNull();
	if (stem !== null) expect(await saveStem(sectionTipo, id, sibling, stem)).toBeNull();
	return id;
}

describe('A6 the NAMED bucket (additional_path) is part of the address', () => {
	test('another named folder is free; the same named folder is refused', async () => {
		const stem = freshStem();
		const n = await placedRecord(NAMED, NAMED_BUCKET, '/fa', NAMED_SIB, stem);
		expect(await resolveAdditionalPathOverride(NAMED_IMG, NAMED, n)).toBe('/fa');
		const other = await placedRecord(NAMED_V, NAMED_BUCKET, '/fb', NAMED_SIB, null);
		expect(await saveStem(NAMED_V, other, NAMED_SIB, stem)).toBeNull();
		const same = await placedRecord(NAMED_V2, NAMED_BUCKET, '/fa', NAMED_SIB, null);
		const refusal = await saveStem(NAMED_V2, same, NAMED_SIB, stem);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(NAMED);
		expect(refusal?.details?.section_id).toBe(n);
	}, 60_000);

	test("a named folder spelling the numeric bucket ('0') collides with a numbered record", async () => {
		const stem = freshStem();
		const r = await scratchRecord(REAL);
		expect(await saveStem(REAL, r, SIB, stem)).toBeNull();
		const v = await placedRecord(NAMED_V, NAMED_BUCKET, '0', NAMED_SIB, null);
		const refusal = await saveStem(NAMED_V, v, NAMED_SIB, stem);
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(REAL);
		expect(refusal?.details?.section_id).toBe(r);
	}, 60_000);

	test('RDA-597: one folder in another spelling (empty segment, case, NFD) is the same address', async () => {
		const held = '/Año/Fotos';
		const pathOf = async (section: string, id: number) =>
			buildMediaLocation(
				image,
				{ componentTipo: NAMED_IMG, sectionTipo: section, sectionId: id, lang: null },
				'original',
				'jpg',
				await resolveMediaPathOptions(NAMED_IMG, section, id),
			).absolutePath;
		for (const spelling of ['Año//Fotos/', 'año/FOTOS', held.normalize('NFD')]) {
			const stem = freshStem();
			const n = await placedRecord(NAMED, NAMED_BUCKET, held, NAMED_SIB, stem);
			const v = await placedRecord(NAMED_V, NAMED_BUCKET, spelling, NAMED_SIB, null);
			const refusal = await saveStem(NAMED_V, v, NAMED_SIB, stem);
			expect(refusal?.code, spelling).toBe('media.stem_in_use');
			expect(refusal?.details?.section_id, spelling).toBe(n);
			// The premise, measured: the two records' files share one path under the volume's equality.
			const fold = (path: string) => dirname(path).normalize('NFC').toLowerCase();
			expect(fold(await pathOf(NAMED_V, v)), spelling).toBe(fold(await pathOf(NAMED, n)));
			// ...and the bucket write is judged the same way (the stem first, then the folder).
			const late = await placedRecord(NAMED_V2, NAMED_BUCKET, '/free', NAMED_SIB, stem);
			expect((await saveStem(NAMED_V2, late, NAMED_BUCKET, spelling))?.code, spelling).toBe(
				'media.stem_in_use',
			);
		}
	}, 60_000);
});

describe('A7 a write of the BUCKET sibling is judged at the bucket it leaves', () => {
	test("moving a record's bucket onto a folder where another record holds its stem is refused", async () => {
		const stem = freshStem();
		const n = await placedRecord(NAMED, NAMED_BUCKET, '/ma', NAMED_SIB, stem);
		const v = await placedRecord(NAMED_V, NAMED_BUCKET, '/mb', NAMED_SIB, stem);
		const refusal = await saveStem(NAMED, n, NAMED_BUCKET, '/mb');
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(NAMED_V);
		expect(refusal?.details?.section_id).toBe(v);
		expect(await resolveAdditionalPathOverride(NAMED_IMG, NAMED, n)).toBe('/ma');
		// Control: a free folder moves.
		expect(await saveStem(NAMED, n, NAMED_BUCKET, '/mc')).toBeNull();
		expect(await resolveAdditionalPathOverride(NAMED_IMG, NAMED, n)).toBe('/mc');
	}, 60_000);

	test('RCY-211: moving the bucket while files exist under the CURRENT address is refused (C22); after they are gone it moves', async () => {
		// The lock reads the CONFIGURED (suite) media root: one file planted there by path.
		for (const stem of [freshStem(), null]) {
			const n = await placedRecord(NAMED, NAMED_BUCKET, '/la', NAMED_SIB, stem);
			const resolved = await resolveMediaPathOptions(NAMED_IMG, NAMED, n);
			expect(resolved.additionalPathOverride).toBe('/la');
			const identity = { componentTipo: NAMED_IMG, sectionTipo: NAMED, sectionId: n, lang: null };
			const file = buildMediaLocation(image, identity, 'original', 'jpg', resolved);
			if (existsSync(file.absolutePath)) {
				throw new Error(`refusing to adopt an existing file: ${file.absolutePath}`);
			}
			mkdirSync(dirname(file.absolutePath), { recursive: true });
			writeFileSync(file.absolutePath, 'not-a-jpeg: the lock asks only whether the file exists');
			try {
				const refusal = await saveStem(NAMED, n, NAMED_BUCKET, '/lb');
				expect(refusal?.code).toBe('media.stem_locked');
				expect(String(refusal?.details?.files)).toContain(file.relativePath);
				expect(await resolveAdditionalPathOverride(NAMED_IMG, NAMED, n)).toBe('/la');
				expect(existsSync(file.absolutePath)).toBe(true);
				rmSync(file.absolutePath);
				expect(await saveStem(NAMED, n, NAMED_BUCKET, '/lb')).toBeNull();
				expect(await resolveAdditionalPathOverride(NAMED_IMG, NAMED, n)).toBe('/lb');
			} finally {
				rmSync(file.absolutePath, { force: true });
			}
		}
	}, 60_000);

	test('one write setting the stem AND the bucket is judged at the NEW bucket (both ways)', async () => {
		const stem = freshStem();
		const table = (await getMatrixTableFromTipo(NAMED)) as string;
		await placedRecord(NAMED_V, NAMED_BUCKET, '/sb', NAMED_SIB, stem);
		const write = (id: number, bucket: string) =>
			persistRecordKeys(
				{ table, sectionTipo: NAMED, sectionId: id },
				[
					{ column: 'string', key: NAMED_SIB, value: textItems(stem) },
					{ column: 'string', key: NAMED_BUCKET, value: textItems(bucket) },
				],
				false,
				{ actor: USER_ID },
			).then(
				() => null,
				(error: unknown) => error as Refusal,
			);
		// Stored '/sa' (free), written '/sb' (held): refused.
		const onto = await placedRecord(NAMED, NAMED_BUCKET, '/sa', NAMED_SIB, null);
		const refusal = await write(onto, '/sb');
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(NAMED_V);
		expect(await resolveFileIdOverride(NAMED_IMG, NAMED, onto)).toBeNull();
		// Stored '/sb' (held), written '/sc' (free): saved.
		const away = await placedRecord(NAMED, NAMED_BUCKET, '/sb', NAMED_SIB, null);
		expect(await write(away, '/sc')).toBeNull();
		expect(await resolveFileIdOverride(NAMED_IMG, NAMED, away)).toBe(stem);
	}, 60_000);
});

describe('A8 a holder whose stored bucket the path law refuses is no holder (never a 500)', () => {
	test("a PHP-era '..' bucket on the holder lets another record's claim save", async () => {
		const stem = freshStem();
		const n = await placedRecord(NAMED, NAMED_BUCKET, '/pa', NAMED_SIB, stem);
		const table = (await getMatrixTableFromTipo(NAMED)) as string;
		await updateMatrixKeyData(table, NAMED, n, 'string', NAMED_BUCKET, textItems('a/../b'));
		const v = await placedRecord(NAMED_V, NAMED_BUCKET, '/pa', NAMED_SIB, null);
		expect(await saveStem(NAMED_V, v, NAMED_SIB, stem)).toBeNull();
	}, 60_000);
});

describe('A9 every holder is read: one past the first page still refuses', () => {
	test(`a holder at position ${HOLDER_PAGE_SIZE + 1} of one stem in a peer is found`, async () => {
		await assertTestDatabase('media_stem_address_native A9');
		const stem = freshStem();
		const table = (await getMatrixTableFromTipo(PAGED)) as string;
		const hit = HOLDER_PAGE_SIZE + 1;
		// PG is raw-planted only (never createSectionRecord): a killed run's rows are swept first.
		await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1`, [PAGED]);
		await sql.unsafe(
			`INSERT INTO "${table}" (section_tipo, section_id, string)
			 SELECT $1, g, jsonb_build_object(
			   $2::text, jsonb_build_array(jsonb_build_object('id', 1, 'value', $3::text, 'lang', 'lg-nolan')),
			   $4::text, jsonb_build_array(jsonb_build_object('id', 1, 'lang', 'lg-nolan',
			     'value', CASE WHEN g = $5 THEN '/pg_hit' ELSE '/pg_other' END)))
			 FROM generate_series(1, $5) AS g`,
			[PAGED, PAGED_SIB, stem, PAGED_BUCKET, hit],
		);
		const n = await placedRecord(NAMED, NAMED_BUCKET, '/pg_hit', NAMED_SIB, null);
		// RDA-241: this runs under the address lock. The batch was read and then thrown away
		// (its records were looked into at the wrong level), and each holder read again.
		const batches = spyOn(matrix, 'readMatrixRecordBatch');
		const singles = spyOn(recordMemo, 'memoizedReadMatrixRecord');
		let refusal: Refusal | null;
		try {
			refusal = await saveStem(NAMED, n, NAMED_SIB, stem);
			const sizes = batches.mock.calls.filter((c) => c[1] === PAGED).map((c) => c[2].length);
			expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(hit);
			expect(Math.max(...sizes)).toBe(__test.HOLDER_RECORDS_PAGE);
			const read = singles.mock.calls.map((c) => c[1]);
			expect(read.length).toBeGreaterThan(0);
			expect(read).not.toContain(PAGED);
		} finally {
			batches.mockRestore();
			singles.mockRestore();
		}
		expect(refusal?.code).toBe('media.stem_in_use');
		expect(refusal?.details?.section_tipo).toBe(PAGED);
		expect(refusal?.details?.section_id).toBe(hit);
	}, 120_000);
});

describe('RDA-382 a run over many records does not stop at one whose stored name the path law refuses', () => {
	/** Three records of R with one image item each; the middle one stores a PHP-era stem. */
	async function threeRecords(): Promise<{ ids: number[]; files: string[]; table: string }> {
		const table = (await getMatrixTableFromTipo(REAL)) as string;
		const ids: number[] = [];
		const files: string[] = [];
		for (const stem of [freshStem(), 'R&D_1', freshStem()]) {
			const id = await scratchRecord(REAL);
			ids.push(id);
			await updateMatrixKeyData(table, REAL, id, 'string', SIB, textItems(stem));
			await updateMatrixKeyData(table, REAL, id, 'media', IMG, [
				{ id: 1, lang: 'lg-nolan', files_info: [] },
			]);
			if (stem.includes('&')) continue;
			// The suite's own media root: the run resolves the configured one.
			const file = buildMediaLocation(
				image as NonNullable<typeof image>,
				{ componentTipo: IMG, sectionTipo: REAL, sectionId: id, lang: null },
				image?.defaultQuality as string,
				'jpg',
				await resolveMediaPathOptions(IMG, REAL, id),
			).absolutePath;
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, 'x');
			files.push(file);
		}
		return { ids, files, table };
	}

	const indexed = async (table: string, id: number): Promise<number> => {
		const record = await matrix.readMatrixRecord(table, REAL, id);
		const items = (record?.columns.media as Record<string, { files_info: unknown[] }[]>)[IMG];
		return items?.[0]?.files_info.length ?? -1;
	};

	test('files_info sweep: both healthy records repaired, the refused one counted and named', async () => {
		const { ids, files, table } = await threeRecords();
		const lines: string[] = [];
		try {
			mkdirSync(`${config.media.rootPath}/image/original`, { recursive: true });
			const summary = await sweepFilesInfo({
				apply: true,
				section: REAL,
				log: (line) => lines.push(line),
			});
			expect(summary.refused).toBe(1);
			expect(lines.some((line) => line.includes('REFUSED') && line.includes('R&D_1'))).toBe(true);
			expect(await Promise.all(ids.map((id) => indexed(table, id)))).toEqual([1, 0, 1]);
		} finally {
			for (const file of files) rmSync(file, { force: true });
		}
	}, 60_000);

	test('update_cache: both healthy records refreshed, the refused one an error line', async () => {
		const { ids, files, table } = await threeRecords();
		try {
			const loaded = await getLoadedTool('tool_update_cache');
			const response = await loaded?.module.apiActions.update_cache?.handler({
				principal: await resolvePrincipal(USER_ID),
				userId: USER_ID,
				background: true,
				options: {
					section_tipo: REAL,
					components_selection: [{ tipo: IMG }],
					sqo: {
						section_tipo: [REAL],
						filter_by_locators: ids.map((id) => ({ section_tipo: REAL, section_id: String(id) })),
					},
				},
			});
			const run = response?.data as { errors: string[]; processed: number; records: number };
			expect([run.records, run.processed]).toEqual([3, 3]);
			expect(await Promise.all(ids.map((id) => indexed(table, id)))).toEqual([1, 0, 1]);
			const said = run.errors.filter((line) => line.includes(`#${ids[1]}:`));
			expect(said).toHaveLength(1);
			expect(said[0]).toContain('nothing written');
		} finally {
			for (const file of files) rmSync(file, { force: true });
		}
	}, 60_000);
});
