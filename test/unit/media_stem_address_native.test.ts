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
 * Scratch discipline: scratch TLD `zzmiaddr` (swept after); its images live
 * under their own initial_media_path `/zzmiaddr…`, so no other gate's stems
 * share an address with these; every record is created at runtime; the upload
 * leg writes under a marked per-run scratch root.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import {
	resolveFileIdOverride,
	resolveMediaPathOptions,
} from '../../src/core/media/ontology_path.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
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
