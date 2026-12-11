/**
 * One writer per media component, for every model but pdf (RCX-094).
 *
 * The component claim began as av's (v6's build lock). An image, svg or 3d upload
 * took none, so two concurrent ingests of one component — or an ingest racing a
 * Regenerate, a version build or a rotation — interleaved their master moves,
 * derivative builds and files_info write-backs. The ingest now claims the
 * component like av does, and the ingest DOOR (ingestAndPersist) holds it THROUGH
 * its persist (holdThroughPersist; released by releaseBuildClaim); the synchronous rebuild doors
 * take the same claim (withAvComponentClaim). pdf is the deliberate exception:
 * its live OCR job is superseded by a new master, not a reason to refuse one.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import {
	holdsComponentClaim,
	withAvComponentClaim,
} from '../../src/core/media/av_component_claim.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../src/core/media/ingest/ingest_and_persist.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import type { MediaPathOptions } from '../../src/core/media/path.ts';
import * as filesInfoPersist from '../../src/core/media/tools/files_info_persist.ts';
import { mustGet } from '../helpers/assert.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';

const ROOT = scratchMediaRoot('ingest_component_hold');
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const image = mustGet(mediaTypeOf('component_image'), 'component_image');
const pdf = mustGet(mediaTypeOf('component_pdf'), 'component_pdf');
const identity = { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 9_094, lang: null };
const USER = 77;
const KEY = 'kd_hold';
const HAVE_MAGICK = Bun.which(config.media.binaries.magick) !== null;

async function stageJpeg(name: string): Promise<void> {
	const dir = stagingDir(USER, KEY, ROOT);
	mkdirSync(dir, { recursive: true });
	await runBinary([resolveMagick(), '-size', '40x20', 'xc:green', join(dir, name)], {
		nice: false,
	});
}

const upload = (tmpName: string, holdThroughPersist = true) =>
	processUploadedFile({
		holdThroughPersist,
		spec: image,
		identity,
		pathOpts,
		userId: USER,
		keyDir: KEY,
		tmpName,
		extension: 'jpg',
	});

describe('RCX-094: an image component has one writer at a time', () => {
	test('the model rule: every media model holds its component but pdf', () => {
		expect(holdsComponentClaim(image)).toBe(true);
		expect(holdsComponentClaim(pdf)).toBe(false);
	});

	test.if(HAVE_MAGICK)(
		'an ingest holds the component until its caller releases it (after the persist), refusing a second upload and every rebuild door',
		async () => {
			await stageJpeg('first.jpg');
			await stageJpeg('second.jpg');
			const first = await upload('first.jpg');
			try {
				// The ingest RETURNED, its persist not yet run: still held.
				expect((await refusalOf(upload('second.jpg'))).code).toBe('media.build_running');
				const rebuild = await refusalOf(
					withAvComponentClaim(image, identity, 'regenerate', async () => 'ran'),
				);
				expect(rebuild.code).toBe('media.build_running');
			} finally {
				first.releaseBuildClaim();
			}
			// Released: the next upload and rebuild proceed.
			await stageJpeg('third.jpg');
			const third = await upload('third.jpg');
			third.releaseBuildClaim();
			expect(await withAvComponentClaim(image, identity, 'regenerate', async () => 'ran')).toBe(
				'ran',
			);
		},
		60_000,
	);

	test.if(HAVE_MAGICK)(
		'THE DOOR holds it through the persist: an upload landing during the first one’s files_info write-back is refused',
		async () => {
			await stageJpeg('door_first.jpg');
			await stageJpeg('door_second.jpg');
			let during = null as string | null;
			// The persist is where the claim used to be gone already: try the second
			// upload from INSIDE it (no DB write — the leg is about the hold).
			const persist = spyOn(filesInfoPersist, 'persistUploadedMedia').mockImplementation(
				async () => {
					during = (await refusalOf(upload('door_second.jpg', false))).code;
				},
			);
			try {
				await ingestAndPersist(
					{
						spec: image,
						identity,
						pathOpts,
						userId: USER,
						keyDir: KEY,
						tmpName: 'door_first.jpg',
						extension: 'jpg',
					},
					{ originalFileName: 'door_first.jpg', bulkProcessId: null },
				);
			} finally {
				persist.mockRestore();
			}
			expect(during).toBe('media.build_running');
			// …and given back after it.
			expect(await withAvComponentClaim(image, identity, 'regenerate', async () => 'ran')).toBe(
				'ran',
			);
		},
		60_000,
	);
});
