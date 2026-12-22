/**
 * RCY-115 / RCX-091 — what one session holder may stage, and who collects the rest.
 *
 * Before: the upload door bounded ONE transfer (MEDIA-03) and nothing else — no
 * per-user total — and abandoned transfers were collected only when the SAME user
 * re-listed the SAME key_dir, though every refusal promised "the 24 h sweep".
 *
 * Legs: (1) the quota's arithmetic; (2) THE DOOR — receiveUpload refuses a part that
 * would take the user past the configured quota, before writing a byte, and another
 * user is unaffected (a sparse file stands for the user's held bytes: its apparent
 * size is what the quota counts, it costs no disk); (3) the install-wide sweep —
 * collects every user's every key_dir's abandoned artifacts, keeps completed files
 * and young transfers, and is throttled by the stamp FILE; (4) a listing by one user
 * collects another user's abandoned transfer (the RCX-091 case).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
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
import { join, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { __test as stagedFilesTest } from '../../src/core/media/ingest/staged_files.ts';
import * as stagingGc from '../../src/core/media/ingest/staging_gc.ts';
import {
	maybeSweepAllStaging,
	STAGING_ORPHAN_TTL_MS,
	STAGING_SWEEP_INTERVAL_MS,
	STAGING_SWEEP_STAMP,
	stagingBase,
} from '../../src/core/media/ingest/staging_gc.ts';
import { stagedBytesOfUser, stagingQuotaBytes } from '../../src/core/media/ingest/staging_quota.ts';
import { type ParsedUpload, receiveUpload } from '../../src/core/media/ingest/upload.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_staging_quota');
beforeAll(() => resetMediaRoot(ROOT));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function chunk(fields: Partial<ParsedUpload>): ParsedUpload {
	return {
		keyDir: 'kd',
		fileName: 'video.mp4',
		chunked: true,
		chunkIndex: 0,
		totalChunks: 4,
		blob: new Uint8Array(1024),
		uploadId: 'abcdef0123456789',
		csrfToken: null,
		...fields,
	};
}

/** A sparse file of `bytes` apparent size in the user's staging dir. */
function holdSparse(userId: number, keyDir: string, name: string, bytes: number): string {
	const dir = stagingDir(userId, keyDir, ROOT);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	const fd = openSync(path, 'w');
	ftruncateSync(fd, bytes);
	closeSync(fd);
	return path;
}

/** An abandoned in-flight transfer: `.up_<id>/0.part`, last touched `ageMs` ago. */
function plantArtifact(userId: number, keyDir: string, id: string, ageMs: number): string {
	const dir = join(stagingDir(userId, keyDir, ROOT), `.up_${id}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, '0.part'), 'x');
	const at = new Date(Date.now() - ageMs);
	utimesSync(join(dir, '0.part'), at, at);
	utimesSync(dir, at, at);
	return dir;
}

describe('the staging quota (pure)', () => {
	test('0 switches it off; never below one maximum-size file', () => {
		expect(stagingQuotaBytes(0, 10)).toBeNull();
		expect(stagingQuotaBytes(5, 10)).toBe(10);
		expect(stagingQuotaBytes(20, 10)).toBe(20);
		expect(config.media.upload.stagingQuotaBytes).toBeGreaterThan(0); // on by default
	});
});

describe('the upload door enforces the quota (RCY-115)', () => {
	test('a part past the user quota is refused before a byte is written; another user is unaffected', async () => {
		const limit = stagingQuotaBytes() as number;
		const held = holdSparse(41, 'other_key_dir', 'waiting.mp4', limit - 512);
		expect(await stagedBytesOfUser(41, ROOT)).toBe(limit - 512);
		const refusal = await refusalOf(receiveUpload(chunk({}), 41, ROOT));
		expect(refusal.code).toBe('media.upload_rejected');
		expect(refusal.publicMessage).toContain('upload area is full');
		// nothing of the refused part reached the disk (the user's subtree holds only `held`)
		expect(existsSync(join(stagingDir(41, 'kd', ROOT), '.up_abcdef0123456789'))).toBe(false);
		expect(await stagedBytesOfUser(41, ROOT)).toBe(limit - 512);
		// a part that still fits is received
		expect((await receiveUpload(chunk({ blob: new Uint8Array(256) }), 41, ROOT)).complete).toBe(
			false,
		);
		// a different user's quota is their own
		expect((await receiveUpload(chunk({}), 42, ROOT)).complete).toBe(false);
		rmSync(held);
	});
});

describe('the install-wide staging sweep (RCX-091)', () => {
	test('collects every user and key_dir; keeps completed and young; throttled by the stamp file', async () => {
		const stale = STAGING_ORPHAN_TTL_MS + 60_000;
		const a = plantArtifact(51, 'image', 'aaaaaaaaaaaaaaaa', stale);
		const b = plantArtifact(52, 'import_files', 'bbbbbbbbbbbbbbbb', stale);
		const young = plantArtifact(52, 'image', 'cccccccccccccccc', 60_000);
		const done = holdSparse(51, 'image', 'finished.jpg', 10);
		utimesSync(done, new Date(0), new Date(0)); // an OLD completed file is still kept
		const stamp = resolve(stagingBase(ROOT), STAGING_SWEEP_STAMP);
		rmSync(stamp, { force: true });

		expect(await maybeSweepAllStaging(ROOT)).toBeGreaterThanOrEqual(2);
		expect(existsSync(a)).toBe(false);
		expect(existsSync(b)).toBe(false);
		expect(existsSync(young)).toBe(true);
		expect(existsSync(done)).toBe(true);
		expect(existsSync(stamp)).toBe(true);

		// throttled: a second call inside the interval walks nothing…
		const again = plantArtifact(53, 'image', 'dddddddddddddddd', stale);
		expect(await maybeSweepAllStaging(ROOT)).toBe(0);
		expect(existsSync(again)).toBe(true);
		// …and once the interval has passed (the stamp's mtime IS the throttle) it does
		const past = new Date(Date.now() - STAGING_SWEEP_INTERVAL_MS - 1000);
		utimesSync(stamp, past, past);
		expect(await maybeSweepAllStaging(ROOT)).toBeGreaterThanOrEqual(1);
		expect(existsSync(again)).toBe(false);
		expect(statSync(stamp).mtimeMs).toBeGreaterThan(past.getTime());
	});

	test('RCZ-031: no request path walks the install — a listing leaves ANOTHER user’s transfer to the background sweep', () => {
		const orphan = plantArtifact(
			61,
			'never_listed_again',
			'eeeeeeeeeeeeeeee',
			STAGING_ORPHAN_TTL_MS + 60_000,
		);
		rmSync(resolve(stagingBase(ROOT), STAGING_SWEEP_STAMP), { force: true });
		mkdirSync(stagingDir(62, 'image', ROOT), { recursive: true });
		// The CALL is measured (the sweep is async: a leftover file proves nothing).
		const sweep = spyOn(stagingGc, 'maybeSweepAllStaging');
		let calls = -1;
		try {
			stagedFilesTest.listStagedFiles(62, 'image', ROOT);
			calls = sweep.mock.calls.length;
		} finally {
			sweep.mockRestore();
		}
		expect(calls, 'no install-wide sweep from a listing').toBe(0);
		expect(existsSync(orphan), 'the install-wide walk is the background sweeper’s').toBe(true);
		rmSync(orphan, { recursive: true, force: true });
	});
});
