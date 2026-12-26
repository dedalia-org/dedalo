/**
 * BY-REFERENCE IMAGES HAVE A BOUNDED LIFETIME (RCY-023 review round 2 S3, 2026-12-13).
 *
 * A picture uploaded to be NAMED by a JSON request (`dd_identify_api` `image_ref`, the
 * assistant's `images[{key_dir, tmp_name}]`) is a query input nobody imports or deletes.
 * Before this gate the staging GC never collected a completed staged file, so each one
 * stayed in the user's staging quota — shared with real media uploads, freed by no UI —
 * until every upload was refused. Now (staging_gc.ts):
 *   - such a picture lives only in a reserved key_dir (`REFERENCE_IMAGE_KEY_DIRS`) — the
 *     reader refuses any other;
 *   - it expires `REFERENCE_IMAGE_TTL_MS` after it was staged — refused by the reader,
 *     collected (with its thumbnail and name record) by every sweep of those dirs;
 *   - the uploading user's expired pictures are swept when the quota refuses an upload,
 *     and the quota is judged again before the refusal stands.
 *
 * Legs: (1) the sweep collects an expired reference picture + thumbnail + name record,
 * keeps a fresh one, and never touches a completed file of an ordinary key_dir;
 * (2) THE QUOTA: the staging filled to the quota by an expired reference picture — the
 * next real upload is ADMITTED (and the picture is gone); control: filled by a FRESH one,
 * the same upload is refused (the fill is real); (2c) the parts of ONE upload arriving together are all admitted (RDA-1619);
 * (3) the install-wide walk collects it;
 * (4) the reader: an expired file and a file outside the reserved dirs are refused.
 *
 * Mutants proven red (2026-12-13): see the commit message.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { STAGED_THUMB_DIR } from '../../src/core/media/ingest/staged_files.ts';
import { readStagedImage } from '../../src/core/media/ingest/staged_image.ts';
import { STAGED_NAME_DIR } from '../../src/core/media/ingest/staged_name_record.ts';
import {
	maybeSweepAllStaging,
	REFERENCE_IMAGE_KEY_DIRS,
	REFERENCE_IMAGE_TTL_MS,
	__test as stagingGcTest,
	stampReferenceImage,
	sweepReferenceImagesAsync,
} from '../../src/core/media/ingest/staging_gc.ts';
import { stagedBytesOfUser, stagingQuotaBytes } from '../../src/core/media/ingest/staging_quota.ts';
import { type ParsedUpload, receiveUpload } from '../../src/core/media/ingest/upload.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('staging_reference_images');
beforeAll(() => resetMediaRoot(ROOT));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A real 1x1 PNG. */
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64',
);
const EXPIRED = REFERENCE_IMAGE_TTL_MS + 60_000;

function single(keyDir: string, fileName: string, blob: Uint8Array): ParsedUpload {
	return {
		keyDir,
		fileName,
		chunked: false,
		chunkIndex: 0,
		totalChunks: 1,
		blob,
		uploadId: null,
		csrfToken: null,
	};
}

/** Stage `blob` through the real receiver; its staged name. */
async function stage(
	userId: number,
	keyDir: string,
	fileName: string,
	blob: Uint8Array,
	root?: string,
): Promise<string> {
	const received = await receiveUpload(single(keyDir, fileName, blob), userId, root);
	expect(received.complete).toBe(true);
	return received.tmpName as string;
}

/** Backdate a staged file (its staging time is its mtime). */
function age(path: string, ms: number): void {
	const at = new Date(Date.now() - ms);
	utimesSync(path, at, at);
}

/** A sparse file of `bytes` apparent size (counted by the quota, costs no disk). */
function holdSparse(userId: number, keyDir: string, name: string, bytes: number): string {
	const dir = stagingDir(userId, keyDir, ROOT);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	const fd = openSync(path, 'w');
	ftruncateSync(fd, bytes);
	closeSync(fd);
	return path;
}

describe('by-reference images: a bounded lifetime', () => {
	test('the reserved dirs are the two image doors’ own', () => {
		expect([...REFERENCE_IMAGE_KEY_DIRS].sort()).toEqual(['assistant', 'identify']);
	});

	test('1. the sweep collects an expired picture with its thumbnail and name record; keeps the rest', async () => {
		const user = 51;
		const dir = stagingDir(user, 'assistant', ROOT);
		// an ordinary key_dir: a completed file, however old, waits for its import (staged
		// FIRST: every upload sweeps the uploader's expired pictures before its quota check)
		const media = await stage(user, 'kd_media', 'batch.png', PNG, ROOT);
		const mediaPath = join(stagingDir(user, 'kd_media', ROOT), media);
		age(mediaPath, 30 * 24 * 60 * 60 * 1000);
		const old = await stage(user, 'assistant', 'old.png', PNG, ROOT);
		const fresh = await stage(user, 'assistant', 'fresh.png', PNG, ROOT);
		mkdirSync(join(dir, STAGED_THUMB_DIR), { recursive: true });
		writeFileSync(join(dir, STAGED_THUMB_DIR, `${old}.jpg`), 'thumb');
		const nameRecord = join(dir, STAGED_NAME_DIR, old);
		expect(existsSync(nameRecord), 'the receiver records the display name').toBe(true);
		age(join(dir, old), EXPIRED);

		expect(await stagingGcTest.sweepStagedOrphans(user, 'assistant', ROOT)).toBeGreaterThanOrEqual(
			1,
		);
		expect(existsSync(join(dir, old))).toBe(false);
		expect(existsSync(join(dir, STAGED_THUMB_DIR, `${old}.jpg`))).toBe(false);
		expect(existsSync(nameRecord)).toBe(false);
		expect(existsSync(join(dir, fresh)), 'a picture inside its lifetime is kept').toBe(true);
		await stagingGcTest.sweepStagedOrphans(user, 'kd_media', ROOT);
		expect(existsSync(mediaPath), 'a completed media upload is never collected').toBe(true);
	});

	test('2. THE QUOTA: staging filled by an EXPIRED reference picture admits the next real upload', async () => {
		const quota = stagingQuotaBytes();
		expect(quota, 'the staging quota is switched on by default').not.toBeNull();
		const user = 52;
		const filler = holdSparse(user, 'identify', 'filler.png', quota as number);
		age(filler, EXPIRED);
		expect(await stagedBytesOfUser(user, ROOT)).toBeGreaterThanOrEqual(quota as number);
		// a real media upload, into another key_dir
		await stage(user, 'kd_media', 'record.png', PNG, ROOT);
		expect(existsSync(filler), 'the expired picture was swept before the quota check').toBe(false);
	});

	test('2b. control: filled by a FRESH reference picture, the same upload is refused (the fill is real)', async () => {
		const quota = stagingQuotaBytes() as number;
		const user = 53;
		const filler = holdSparse(user, 'identify', 'filler.png', quota);
		const refusal = await refusalOf(
			receiveUpload(single('kd_media', 'record.png', PNG), user, ROOT),
		);
		expect(refusal.code).toBe('media.upload_rejected');
		expect(existsSync(filler)).toBe(true);
	});

	test('2c. the parts of one upload arrive together: every one is admitted, not only the one that sweeps', async () => {
		const user = 56;
		const quota = stagingQuotaBytes() as number;
		const filler = holdSparse(user, 'identify', 'filler.png', quota);
		age(filler, EXPIRED);
		const PARTS = 12;
		const parts = Array.from({ length: PARTS }, (_, chunkIndex) =>
			receiveUpload(
				{
					...single('kd_media', 'record.png', PNG),
					chunked: true,
					chunkIndex,
					totalChunks: PARTS,
					uploadId: 'zz_together',
				},
				user,
				ROOT,
			).then(
				() => 'admitted',
				(error: Error) => error.message,
			),
		);
		expect(await Promise.all(parts)).toEqual(Array(PARTS).fill('admitted'));
		expect(existsSync(filler)).toBe(false);
	});

	test('2d. a second forced sweep answers only when the one running has freed its space', async () => {
		const user = 57;
		for (let n = 0; n < 200; n += 1) holdSparse(user, 'identify', `a_fresh_${n}.png`, 1);
		const filler = holdSparse(user, 'identify', 'z_filler.png', 1);
		age(filler, EXPIRED);
		const running = sweepReferenceImagesAsync(user, ROOT, Date.now(), true);
		await sweepReferenceImagesAsync(user, ROOT, Date.now(), true);
		expect(existsSync(filler)).toBe(false);
		expect(await running).toBe(1);
	});

	test('1b. the staging stamp is THIS server’s clock, and only in a reserved dir', async () => {
		// (a file server's own mtime, an hour behind, would expire a picture on arrival —
		// not reproducible on a local disk, so the stamp itself is driven)
		const user = 55;
		const kept = await stage(user, 'kd_media', 'keep.png', PNG, ROOT);
		const keptPath = join(stagingDir(user, 'kd_media', ROOT), kept);
		const picture = await stage(user, 'assistant', 'pic.png', PNG, ROOT);
		const picturePath = join(stagingDir(user, 'assistant', ROOT), picture);
		age(keptPath, EXPIRED);
		age(picturePath, EXPIRED);
		stampReferenceImage(stagingDir(user, 'assistant', ROOT), 'assistant', picture);
		stampReferenceImage(stagingDir(user, 'kd_media', ROOT), 'kd_media', kept);
		expect(Math.abs(Date.now() - statSync(picturePath).mtimeMs)).toBeLessThan(60_000);
		expect(Date.now() - statSync(keptPath).mtimeMs).toBeGreaterThan(REFERENCE_IMAGE_TTL_MS);
	});

	test('3. the install-wide walk collects an expired picture of a user who never uploads again', async () => {
		const user = 54;
		const dir = stagingDir(user, 'identify', ROOT);
		const old = await stage(user, 'identify', 'gone.png', PNG, ROOT);
		age(join(dir, old), EXPIRED);
		rmSync(join(dirname(dirname(dir)), '.last_sweep'), { force: true });
		expect(await maybeSweepAllStaging(ROOT)).toBeGreaterThanOrEqual(1);
		expect(existsSync(join(dir, old))).toBe(false);
	});
});

describe('the reader refuses what has no lifetime or outlived it', () => {
	// readStagedImage reads the CONFIGURED (suite) media root: its own user, swept after.
	const user = 7313;
	afterAll(() => {
		rmSync(dirname(stagingDir(user, 'assistant')), { recursive: true, force: true });
	});

	test('4. fresh in a reserved dir: read; expired: expired; another key_dir: malformed', async () => {
		const fresh = await stage(user, 'identify', 'fresh.png', PNG);
		const read = await readStagedImage(user, { key_dir: 'identify', tmp_name: fresh }, 1024);
		expect(read.ok).toBe(true);

		const old = await stage(user, 'assistant', 'old.png', PNG);
		age(join(stagingDir(user, 'assistant'), old), EXPIRED);
		expect(await readStagedImage(user, { key_dir: 'assistant', tmp_name: old }, 1024)).toEqual({
			ok: false,
			reason: 'expired',
		});

		const elsewhere = await stage(user, 'kd_other', 'x.png', PNG);
		expect(await readStagedImage(user, { key_dir: 'kd_other', tmp_name: elsewhere }, 1024)).toEqual(
			{
				ok: false,
				reason: 'malformed',
			},
		);
	});
});
