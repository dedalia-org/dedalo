/**
 * RCZ-031 — the upload staging ceilings are judged on a per-user LEDGER, not a walk.
 *
 * Before: every upload request walked the user's whole staging subtree
 * synchronously (bytes bounded, entries not), so 50 000 empty transfers made each
 * later request of that account stall the event loop — every user's with it — and
 * the hourly install-wide sweep ran inside whichever request triggered it.
 *
 * Legs, each an outcome:
 *  1. A receipt after the ledger is read touches NOTHING of the user's other staged
 *     entries (fs calls counted under a 3 000-entry key_dir: 0).
 *  2. The reconcile from disk YIELDS: queued callbacks run while it reads 3 000
 *     entries.
 *  3. IN-FLIGHT TRANSFERS ceiling (catalog default 64) at the door: the 65th new
 *     transfer is refused before a byte is written; a part of an open one is not.
 *  4. ENTRIES ceiling (catalog default 10 000) at the door.
 *  5. A zero-length chunk is refused, nothing written.
 *  6. Correct across a decrease nobody reported, a restart and a sweep: an
 *     over-count never refuses (the door re-reads before any refusal); a process
 *     that never saw the user judges from disk; a sweep's removal frees the user at
 *     once.
 *  7. No synchronous read is left: a ledger never read refuses loudly instead of
 *     judging on zeros.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import {
	maybeSweepAllStaging,
	STAGING_ORPHAN_TTL_MS,
	STAGING_SWEEP_STAMP,
	stagingBase,
} from '../../src/core/media/ingest/staging_gc.ts';
import {
	admitStagingIntake,
	stagingQuotaBytes,
} from '../../src/core/media/ingest/staging_quota.ts';
import { type ParsedUpload, receiveUpload } from '../../src/core/media/ingest/upload.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_staging_ledger');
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

/** THE door every caller takes: the awaited reconcile, then the synchronous receipt. */
function door(parsed: ParsedUpload, userId: number) {
	return receiveUpload(parsed, userId, ROOT);
}

/** `count` completed staged files (empty) in one key_dir of the user. */
function plantEntries(userId: number, keyDir: string, count: number): string {
	const dir = stagingDir(userId, keyDir, ROOT);
	mkdirSync(dir, { recursive: true });
	for (let i = 0; i < count; i++) writeFileSync(join(dir, `f${String(i)}.jpg`), '');
	return dir;
}

/** A sparse file of `bytes` apparent size: what the quota counts, no disk. */
function holdSparse(path: string, bytes: number): string {
	mkdirSync(resolve(path, '..'), { recursive: true });
	const fd = openSync(path, 'w');
	ftruncateSync(fd, bytes);
	closeSync(fd);
	return path;
}

const hexId = (i: number): string => i.toString(16).padStart(16, '0');

describe('RCZ-031 the ledger: O(1) receipts, a yielding reconcile', () => {
	test('1. a receipt on a read ledger touches none of the user’s other staged entries', async () => {
		const user = 71;
		const many = plantEntries(user, 'many', 3000);
		await door(chunk({ chunkIndex: 0 }), user); // the first request reads the disk
		const spies = [
			spyOn(fs, 'readdirSync'),
			spyOn(fs, 'statSync'),
			spyOn(fsp, 'readdir'),
			spyOn(fsp, 'stat'),
		];
		try {
			await door(chunk({ chunkIndex: 1 }), user);
			const touched = spies
				.flatMap((spy) => spy.mock.calls as unknown[][])
				.filter((call) => String(call[0]).startsWith(many));
			expect(touched.length, 'the judgement read the ledger, not the disk').toBe(0);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	test('2. the reconcile from disk yields the event loop while it reads', async () => {
		const user = 72;
		plantEntries(user, 'many', 3000);
		let ticks = 0;
		let spinning = true;
		const spin = (): void => {
			ticks++;
			if (spinning) setImmediate(spin);
		};
		setImmediate(spin);
		await door(chunk({}), user); // never seen: the door reads 3 000 entries first
		spinning = false;
		expect(ticks, 'other callbacks ran during the read').toBeGreaterThanOrEqual(10);
	});
});

describe('RCZ-031 the per-user ceilings (catalog keys)', () => {
	test('catalog defaults: 64 in-flight transfers, 10 000 entries', () => {
		expect(config.media.upload.stagingMaxTransfers).toBe(64);
		expect(config.media.upload.stagingMaxEntries).toBe(10_000);
	});

	test('3. the 65th open transfer is refused before a byte is written; a part of an open one is not', async () => {
		const user = 73;
		for (let i = 0; i < 64; i++) {
			await door(chunk({ uploadId: hexId(i), blob: new Uint8Array(8) }), user);
		}
		const refusal = await refusalOf(
			door(chunk({ uploadId: hexId(64), blob: new Uint8Array(8) }), user),
		);
		expect(refusal.code).toBe('media.upload_rejected');
		expect(refusal.publicMessage).toContain('unfinished uploads');
		expect(existsSync(join(stagingDir(user, 'kd', ROOT), `.up_${hexId(64)}`))).toBe(false);
		const more = await door(
			chunk({ uploadId: hexId(3), chunkIndex: 1, blob: new Uint8Array(8) }),
			user,
		);
		expect(more.complete).toBe(false);
	});

	test('4. a receipt past 10 000 entries is refused', async () => {
		const user = 74;
		plantEntries(user, 'batch', 9_999);
		await door(chunk({ blob: new Uint8Array(8) }), user); // entry 10 000
		const refusal = await refusalOf(door(chunk({ chunkIndex: 1, blob: new Uint8Array(8) }), user));
		expect(refusal.code).toBe('media.upload_rejected');
		expect(refusal.publicMessage).toContain('too many files');
		expect(existsSync(join(stagingDir(user, 'kd', ROOT), '.up_abcdef0123456789', '1.part'))).toBe(
			false,
		);
		// a resend of a part already on disk adds no entry
		expect((await door(chunk({ blob: new Uint8Array(4) }), user)).complete).toBe(false);
	});

	test('5. a zero-length chunk is refused and writes nothing', async () => {
		const user = 75;
		const refusal = await refusalOf(door(chunk({ blob: new Uint8Array(0) }), user));
		expect(refusal.code).toBe('media.upload_rejected');
		expect(existsSync(stagingDir(user, 'kd', ROOT))).toBe(false);
	});
});

describe('RCZ-031 the ledger stays correct', () => {
	test('6a. a decrease nobody reported never refuses (the door re-reads before refusing)', async () => {
		const user = 76;
		const limit = stagingQuotaBytes() as number;
		const held = holdSparse(join(stagingDir(user, 'waiting', ROOT), 'big.mp4'), limit - 512);
		expect((await refusalOf(door(chunk({}), user))).code).toBe('media.upload_rejected');
		rmSync(held); // removed behind the ledger's back (no invalidation)
		expect((await door(chunk({}), user)).complete).toBe(false);
	});

	test('6b. a process that never saw the user (a restart) judges from disk', async () => {
		const user = 77;
		const limit = stagingQuotaBytes() as number;
		holdSparse(join(stagingDir(user, 'waiting', ROOT), 'big.mp4'), limit - 512);
		const refusal = await refusalOf(receiveUpload(chunk({}), user, ROOT));
		expect(refusal.code).toBe('media.upload_rejected');
	});

	test('6c. a sweep’s removal frees the user at once', async () => {
		const user = 78;
		const limit = stagingQuotaBytes() as number;
		const upDir = join(stagingDir(user, 'old', ROOT), '.up_ffffffffffffffff');
		holdSparse(join(upDir, '0.part'), limit - 512);
		const old = new Date(Date.now() - STAGING_ORPHAN_TTL_MS - 60_000);
		utimesSync(join(upDir, '0.part'), old, old);
		utimesSync(upDir, old, old);
		expect((await refusalOf(door(chunk({}), user))).code).toBe('media.upload_rejected');
		rmSync(resolve(stagingBase(ROOT), STAGING_SWEEP_STAMP), { force: true });
		expect(await maybeSweepAllStaging(ROOT)).toBeGreaterThanOrEqual(1);
		expect((await receiveUpload(chunk({}), user, ROOT)).complete).toBe(false);
	});
});

describe('RCZ-031 no synchronous fallback', () => {
	test('7. the synchronous half refuses loudly on a ledger nobody read', () => {
		expect(() => admitStagingIntake(79, { bytes: 1, entries: 1, transfers: 1 }, ROOT)).toThrow(
			/never read from disk/,
		);
	});
});
