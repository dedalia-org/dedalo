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
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from '@babel/parser';
import { config } from '../../src/config/config.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import * as verifyContent from '../../src/core/media/engine/verify_content.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import * as stagingGc from '../../src/core/media/ingest/staging_gc.ts';
import {
	maybeSweepAllStaging,
	STAGING_ORPHAN_TTL_MS,
	STAGING_SWEEP_STAMP,
	stagingBase,
	startStagingSweeper,
	stopStagingSweeper,
} from '../../src/core/media/ingest/staging_gc.ts';
import * as stagingQuota from '../../src/core/media/ingest/staging_quota.ts';
import {
	admitStagingIntake,
	LEDGER_MAX_AGE_MS,
	prepareStagingLedger,
	stagingQuotaBytes,
} from '../../src/core/media/ingest/staging_quota.ts';
import {
	joinChunkedUpload,
	type ParsedUpload,
	receiveUpload,
} from '../../src/core/media/ingest/upload.ts';
import { handleMediaUpload } from '../../src/core/media/ingest/upload_endpoint.ts';
import type { Session } from '../../src/core/security/session_store.ts';
import { type AstNode, literalSpecifier, nameOf, walkAst } from '../helpers/ast_walk.ts';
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

/** A minimal JPEG of `size` bytes (start and end markers), which the join's verify accepts. */
function jpeg(size: number): Uint8Array {
	const bytes = new Uint8Array(size).fill(0x20);
	bytes.set([0xff, 0xd8, 0xff, 0xe0]);
	bytes.set([0xff, 0xd9], size - 2);
	return bytes;
}

/** Post one whole file as `parts` chunks. */
async function postParts(user: number, uploadId: string, body: Uint8Array, parts = 1) {
	const size = Math.ceil(body.length / parts);
	for (let i = 0; i < parts; i++) {
		const blob = body.slice(i * size, (i + 1) * size);
		const of = { fileName: `${uploadId}.jpg`, uploadId, totalChunks: parts };
		await door(chunk({ ...of, chunkIndex: i, blob }), user);
	}
}

function join1(user: number, uploadId: string, totalChunks = 1) {
	const tmpName = `${uploadId}.jpg`;
	return joinChunkedUpload({
		keyDir: 'kd',
		tmpName,
		totalChunks,
		userId: user,
		uploadId,
		mediaRoot: ROOT,
	});
}

/** The `.up_*` directories of the user's key_dir. */
const transferDirs = (user: number): string[] =>
	fs.readdirSync(stagingDir(user, 'kd', ROOT)).filter((name) => name.startsWith('.up_'));

describe('a FINISHED transfer is not an unfinished upload (G2-R1-media-ingest-1)', () => {
	test('14. a batch longer than the ceiling: every file uploads and joins; the 65th OPEN one is still refused', async () => {
		const user = 101;
		for (let i = 0; i < 70; i++) {
			await postParts(user, hexId(i), jpeg(64));
			expect((await join1(user, hexId(i))).complete, `file ${i}`).toBe(true);
		}
		// a resent join of the last one still replays its outcome
		expect((await join1(user, hexId(69))).complete).toBe(true);
		// 64 really open ones on top, then the 65th
		for (let i = 100; i < 164; i++) await postParts(user, hexId(i), jpeg(64));
		const refusal = await refusalOf(postParts(user, hexId(164), jpeg(64)));
		expect(refusal.code).toBe('media.upload_rejected');
		expect(refusal.publicMessage).toContain('64 unfinished uploads');
	});

	test('15. a part posted into a finished transfer opens one again: it cannot slip past the ceiling', async () => {
		const user = 102;
		await postParts(user, hexId(0), jpeg(64));
		await join1(user, hexId(0));
		for (let i = 1; i <= 64; i++) await postParts(user, hexId(i), jpeg(64));
		const refusal = await refusalOf(postParts(user, hexId(0), jpeg(64)));
		expect(refusal.publicMessage).toContain('unfinished uploads');
		expect(existsSync(join(stagingDir(user, 'kd', ROOT), `.up_${hexId(0)}`, '0.part'))).toBe(false);
	});

	test('16. finished records cannot pile up: past the ceiling a reconcile drops the oldest, never a fresh one or an open transfer', async () => {
		const user = 103;
		const dir = stagingDir(user, 'kd', ROOT);
		const plant = (i: number, ageMs: number, files: string[]): void => {
			const upDir = join(dir, `.up_${hexId(i)}`);
			mkdirSync(upDir, { recursive: true });
			for (const name of files) writeFileSync(join(upDir, name), '{}');
			const at = new Date(Date.now() - ageMs);
			utimesSync(upDir, at, at);
		};
		const HOUR = 60 * 60 * 1000;
		for (let i = 0; i < 100; i++) plant(i, HOUR + i * 1000, ['joined.json']); // 0 = newest
		plant(200, 5 * HOUR, ['joined.json', '0.part']); // re-opened: older than all, in flight
		await door(chunk({ uploadId: hexId(300), blob: new Uint8Array(8) }), user); // the first read
		const left = transferDirs(user);
		expect(left.filter((name) => name < `.up_${hexId(100)}`)).toHaveLength(64);
		expect(left).toContain(`.up_${hexId(0)}`);
		expect(left).not.toContain(`.up_${hexId(99)}`);
		expect(left).toContain(`.up_${hexId(200)}`);
		// young records stay whatever their number: a client may still resend the join
		const fresh = 104;
		for (let i = 0; i < 100; i++) {
			const upDir = join(stagingDir(fresh, 'kd', ROOT), `.up_${hexId(i)}`);
			mkdirSync(upDir, { recursive: true });
			writeFileSync(join(upDir, 'joined.json'), '{}');
		}
		await door(chunk({ uploadId: hexId(300), blob: new Uint8Array(8) }), fresh);
		expect(transferDirs(fresh)).toHaveLength(101);
	});
});

describe('a join is never refused for space (G2-R1-media-ingest-3, SEC7-137)', () => {
	const SIZE = 3 * 1024 * 1024; // three copy windows: the join yields while it runs

	/** Fill the user's quota so that the parts of `files` fit exactly and no copy of them does. */
	async function atTheQuota(user: number, files: string[]): Promise<void> {
		const held = (stagingQuotaBytes() as number) - files.length * SIZE;
		holdSparse(join(stagingDir(user, 'waiting', ROOT), 'big.mp4'), held);
		for (const id of files) await postParts(user, id, jpeg(SIZE), 3);
	}

	test('17. a file whose parts fill the quota is joined, byte-identical', async () => {
		const user = 105;
		await atTheQuota(user, [hexId(1)]);
		const joined = await join1(user, hexId(1), 3);
		expect(joined.complete).toBe(true);
		const staged = readFileSync(join(stagingDir(user, 'kd', ROOT), joined.tmpName as string));
		expect(staged.equals(Buffer.from(jpeg(SIZE)))).toBe(true);
		// and the ceiling itself stands: one more byte is refused
		expect((await refusalOf(postParts(user, hexId(2), jpeg(64)))).code).toBe(
			'media.upload_rejected',
		);
	});

	test('18. a resend of a running join near the ceiling reads "assembling", never a final refusal', async () => {
		const user = 106;
		await atTheQuota(user, [hexId(1)]);
		const first = join1(user, hexId(1), 3);
		const resend = await refusalOf(join1(user, hexId(1), 3));
		expect(resend.code).toBe('media.upload_assembling');
		expect((await first).complete).toBe(true);
	});

	test('19. past the quota ONE join runs, another waits (retryable) and succeeds after it', async () => {
		const user = 107;
		await atTheQuota(user, [hexId(1), hexId(2)]);
		// file 1's join, held mid-copy: admitted, its output half written
		const upDir = (id: string): string => join(stagingDir(user, 'kd', ROOT), `.up_${id}`);
		const running = join(upDir(hexId(1)), 'assembled');
		writeFileSync(running, new Uint8Array(1000));
		const admission = await stagingQuota.admitAssembly(user, running, SIZE, ROOT);
		if (!('release' in admission)) throw new Error('the only join running was made to wait');

		const waited = await refusalOf(join1(user, hexId(2), 3));
		expect(waited.code).toBe('media.upload_assembling');
		expect(waited.publicMessage).toContain('another of your uploads');
		// the client's progress signal: the running output's size
		expect(waited.details).toEqual({ assembled_bytes: 1000 });
		expect(fs.readdirSync(upDir(hexId(2)))).toContain('2.part'); // nothing of it was lost
		expect(existsSync(join(upDir(hexId(2)), 'assembled'))).toBe(false); // nor a second copy left

		admission.release();
		expect((await join1(user, hexId(2), 3)).complete).toBe(true);
	});

	test('20. a failed join gives its turn back', async () => {
		const user = 108;
		await atTheQuota(user, [hexId(1), hexId(2)]);
		const verify = spyOn(verifyContent, 'verifyFileContent').mockImplementationOnce(() => {
			throw Object.assign(new Error('forced EIO'), { code: 'EIO' });
		});
		try {
			await refusalOf(join1(user, hexId(1), 3));
		} finally {
			verify.mockRestore();
		}
		expect((await join1(user, hexId(2), 3)).complete).toBe(true);
	});
});

describe('RCZ-031 a walk that overlapped growth never refuses on its double count', () => {
	test('6d. growth admitted mid-walk AND seen by the walk is re-walked before a refusal', async () => {
		const user = 91;
		const ceilings = { maxEntries: 10 };
		const one = { bytes: 1, entries: 1, transfers: 0 };
		let walks = 0;
		const walk = spyOn(stagingQuota, 'walkStagingTotals').mockImplementation(async () => {
			walks += 1;
			// three more entries land while walk 2 runs — and the walk sees them too
			if (walks === 2) admitStagingIntake(user, { ...one, entries: 3 }, ROOT, ceilings);
			return { bytes: 0, entries: walks === 1 ? 1 : 4, transfers: 0 };
		});
		try {
			await prepareStagingLedger(user, one, ROOT, ceilings); // walk 1: 1 held
			admitStagingIntake(user, { ...one, entries: 4 }, ROOT, ceilings); // 5 (cancelled, unseen)
			const six = { ...one, entries: 6 };
			// 5 + 6 > 10 → re-read. Walk 2 overlaps the 3: 4 on disk + 3 grown = 7 (a double
			// count) → 13, refused; walk 3: 4 → 10, which fits
			await prepareStagingLedger(user, six, ROOT, ceilings);
			admitStagingIntake(user, six, ROOT, ceilings);
			expect(walks).toBe(3);
		} finally {
			walk.mockRestore();
		}
	});

	test('6d′. the same with a SHRINKING resend among the growth (signed sums must not hide the entries)', async () => {
		const user = 96;
		const ceilings = { maxEntries: 10 };
		const one = { bytes: 1, entries: 1, transfers: 0 };
		let walks = 0;
		const walk = spyOn(stagingQuota, 'walkStagingTotals').mockImplementation(async () => {
			walks += 1;
			// three more entries land while walk 2 runs — and the walk sees them too
			if (walks === 2) {
				admitStagingIntake(user, { bytes: -100, entries: 0, transfers: 0 }, ROOT, ceilings);
				admitStagingIntake(user, { ...one, entries: 3 }, ROOT, ceilings);
			}
			return { bytes: 0, entries: walks === 1 ? 1 : 4, transfers: 0 };
		});
		try {
			await prepareStagingLedger(user, one, ROOT, ceilings); // walk 1: 1 held
			admitStagingIntake(user, { ...one, entries: 4 }, ROOT, ceilings); // 5 (cancelled, unseen)
			const six = { ...one, entries: 6 };
			// 5 + 6 > 10 → re-read. Walk 2 overlaps the 3: 4 on disk + 3 grown = 7 (a double
			// count) → 13, refused; walk 3: 4 → 10, which fits
			await prepareStagingLedger(user, six, ROOT, ceilings);
			admitStagingIntake(user, six, ROOT, ceilings);
			expect(walks).toBe(3);
		} finally {
			walk.mockRestore();
		}
	});

	test('6d″. bytes only: a +N and a −N resend mid-walk sum to zero, the walk saw the +N — re-walked', async () => {
		const user = 97;
		const ceilings = { quota: 1 }; // floored to the max file size
		const limit = stagingQuotaBytes(1) as number;
		const bytes = (n: number) => ({ bytes: n, entries: 0, transfers: 0 });
		let walks = 0;
		const walk = spyOn(stagingQuota, 'walkStagingTotals').mockImplementation(async () => {
			walks += 1;
			if (walks === 2) {
				admitStagingIntake(user, bytes(1), ROOT, ceilings); // part A grows (seen)
				admitStagingIntake(user, bytes(-1), ROOT, ceilings); // part B shrinks (not yet)
			}
			return bytes(walks === 2 ? 2 : 1);
		});
		try {
			await prepareStagingLedger(user, bytes(1), ROOT, ceilings); // walk 1: 1 held
			admitStagingIntake(user, bytes(1), ROOT, ceilings); // 2 (cancelled, unseen)
			const big = bytes(limit - 1);
			// 2 + (limit−1) > limit → re-read. Walk 2: 2 seen + net 0 grown = 2 → still over
			// (the +1 counted twice); walk 3: 1 → exactly the limit, admitted
			await prepareStagingLedger(user, big, ROOT, ceilings);
			admitStagingIntake(user, big, ROOT, ceilings);
			expect(walks).toBe(3);
		} finally {
			walk.mockRestore();
		}
	});

	test('6d‴. the overlap flag is per WALK: a later refusal on a clean walk re-reads once, not twice', async () => {
		const user = 98;
		const ceilings = { maxEntries: 10 };
		const one = { bytes: 1, entries: 1, transfers: 0 };
		const ten = { ...one, entries: 10 };
		let walks = 0;
		const walk = spyOn(stagingQuota, 'walkStagingTotals').mockImplementation(async () => {
			walks += 1;
			if (walks === 2) admitStagingIntake(user, one, ROOT, ceilings); // walk 2 overlaps
			return { bytes: 0, entries: walks === 1 ? 1 : 2, transfers: 0 };
		});
		try {
			await prepareStagingLedger(user, one, ROOT, ceilings); // walk 1
			await prepareStagingLedger(user, ten, ROOT, ceilings); // walk 2 (overlap) + walk 3 (clean)
			expect(walks).toBe(3);
			await prepareStagingLedger(user, ten, ROOT, ceilings); // walk 4, clean: no retry
			expect(walks).toBe(4);
			expect(() => admitStagingIntake(user, ten, ROOT, ceilings)).toThrow();
		} finally {
			walk.mockRestore();
		}
	});
});

describe('RCZ-031 concurrency and another instance', () => {
	test('6e. two concurrent receipts never share headroom: exactly one of the pair is refused', async () => {
		const user = 94;
		const ceilings = { maxEntries: 3 };
		plantEntries(user, 'kd_conc', 2);
		const one = { bytes: 1, entries: 1, transfers: 0 };
		let written = 0;
		// as the door does: admit, then write in the same tick (no await between)
		const receipt = async (): Promise<string> => {
			await prepareStagingLedger(user, one, ROOT, ceilings);
			admitStagingIntake(user, one, ROOT, ceilings);
			writeFileSync(join(stagingDir(user, 'kd_conc', ROOT), `w${String(++written)}.jpg`), 'x');
			return 'admitted';
		};
		// the ledger is read first, so both halves pass without a walk: only the
		// in-tick RECORD of the first receipt can stop the second
		await prepareStagingLedger(user, one, ROOT, ceilings);
		const outcomes = await Promise.allSettled([receipt(), receipt()]);
		expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
		const refused = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
		expect((refused.reason as { code?: string }).code).toBe('media.upload_rejected');
	});

	test('6f. totals older than LEDGER_MAX_AGE_MS are refreshed from disk (another instance’s writes)', async () => {
		const user = 95;
		const one = { bytes: 1, entries: 1, transfers: 0 };
		await prepareStagingLedger(user, one, ROOT); // read: nothing held
		admitStagingIntake(user, one, ROOT);
		plantEntries(user, 'kd_other_instance', 5); // written behind this process's ledger
		const walk = spyOn(stagingQuota, 'walkStagingTotals');
		const later = Date.now() + LEDGER_MAX_AGE_MS + 1_000;
		const clock = spyOn(Date, 'now').mockImplementation(() => later);
		let walked = -1;
		try {
			await prepareStagingLedger(user, one, ROOT); // fits: refreshes in the background
			walked = walk.mock.calls.length;
			// wait for THAT walk, then one loop turn for the `.then` that stores its totals
			await walk.mock.results[0]?.value;
			await new Promise((done) => setImmediate(done));
		} finally {
			clock.mockRestore();
			walk.mockRestore();
		}
		expect(walked, 'a stale ledger starts a reconcile').toBe(1);
		// the refreshed totals hold the other instance's 5 entries
		expect(() => admitStagingIntake(user, one, ROOT, { maxEntries: 5 })).toThrow();
		admitStagingIntake(user, one, ROOT, { maxEntries: 7 });
	});
});

describe('RCZ-031 empty key_dirs cannot pile up', () => {
	test('12. a refused receipt into a fresh key_dir leaves no directory behind', async () => {
		const user = 92;
		const bad = chunk({ keyDir: 'kd_badidx', chunkIndex: 9, totalChunks: 4, uploadId: hexId(920) });
		expect((await refusalOf(door(bad, user))).code).toBe('media.upload_rejected');
		expect(existsSync(stagingDir(user, 'kd_badidx', ROOT))).toBe(false);
		const forged = chunk({
			keyDir: 'kd_sniff',
			chunked: false,
			fileName: 'photo.jpg',
			blob: new TextEncoder().encode('<?php not an image'),
		});
		await refusalOf(door(forged, user));
		expect(existsSync(stagingDir(user, 'kd_sniff', ROOT))).toBe(false);
		// the sniff passes (a real JPEG head) and the STRUCTURAL verify refuses it
		const head = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
		const verify = spyOn(verifyContent, 'verifyFileContent').mockImplementation(() => {
			throw new DedaloError('media.upload_rejected', { message: 'structural verify (test)' });
		});
		const verifyRefused = (keyDir: string) =>
			refusalOf(door(chunk({ keyDir, chunked: false, fileName: 'photo.jpg', blob: head }), user));
		// an EMPTY key_dir that existed before (another receipt's) is not this refusal's
		mkdirSync(stagingDir(user, 'kd_kept', ROOT), { recursive: true });
		let verified = 0;
		try {
			await verifyRefused('kd_verify');
			await verifyRefused('kd_kept');
			verified = verify.mock.calls.length;
		} finally {
			verify.mockRestore();
		}
		expect(verified, 'both receipts reached the structural verify').toBe(2);
		expect(existsSync(stagingDir(user, 'kd_verify', ROOT))).toBe(false);
		expect(existsSync(stagingDir(user, 'kd_kept', ROOT))).toBe(true);
	});

	test('13. the sweep removes a key_dir left empty past the TTL, keeps a fresh one', async () => {
		const user = 93;
		const stale = stagingDir(user, 'kd_stale', ROOT);
		const fresh = stagingDir(user, 'kd_fresh', ROOT);
		mkdirSync(stale, { recursive: true });
		mkdirSync(fresh, { recursive: true });
		const old = new Date(Date.now() - STAGING_ORPHAN_TTL_MS - 60_000);
		utimesSync(stale, old, old);
		rmSync(resolve(stagingBase(ROOT), STAGING_SWEEP_STAMP), { force: true });
		await maybeSweepAllStaging(ROOT);
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
	});
});

describe('RCZ-031 no synchronous fallback', () => {
	test('7. the synchronous half refuses loudly on a ledger nobody read', () => {
		expect(() => admitStagingIntake(79, { bytes: 1, entries: 1, transfers: 1 }, ROOT)).toThrow(
			/never read from disk/,
		);
	});
});

// THE BACKGROUND SWEEP (review of cb48ee3354): the install-wide collector left the
// request path, so its WIRING and its TICK are what keep abandoned transfers from
// counting against a user forever — each gated here.
describe('RCZ-031 the background staging sweeper', () => {
	/** `root` null = the configured (suite) media root — the one the route writes to. */
	const stale = (userId: number, id: string, root: string | null = ROOT): string => {
		const upDir = join(stagingDir(userId, 'never_listed', root ?? undefined), `.up_${id}`);
		mkdirSync(upDir, { recursive: true });
		writeFileSync(join(upDir, '0.part'), 'x');
		const old = new Date(Date.now() - STAGING_ORPHAN_TTL_MS - 60_000);
		utimesSync(join(upDir, '0.part'), old, old);
		utimesSync(upDir, old, old);
		return upDir;
	};

	test('8. a tick collects another user’s abandoned transfer', async () => {
		const orphan = stale(81, '8181818181818181');
		rmSync(resolve(stagingBase(ROOT), STAGING_SWEEP_STAMP), { force: true });
		startStagingSweeper({ firstDelayMs: 0, mediaRoot: ROOT });
		try {
			for (let wait = 0; wait < 200 && existsSync(orphan); wait++) await Bun.sleep(10);
		} finally {
			stopStagingSweeper();
		}
		expect(existsSync(orphan), 'the first tick swept it').toBe(false);
	});

	test('9. start is idempotent (one interval), stop clears both timers, start works again', () => {
		const intervals = spyOn(globalThis, 'setInterval');
		const timeouts = spyOn(globalThis, 'setTimeout');
		const clearedTimeouts = spyOn(globalThis, 'clearTimeout');
		const clearedIntervals = spyOn(globalThis, 'clearInterval');
		try {
			startStagingSweeper({ mediaRoot: ROOT });
			startStagingSweeper({ mediaRoot: ROOT });
			expect(intervals.mock.calls.length).toBe(1);
			expect(timeouts.mock.calls.length).toBe(1);
			const first = timeouts.mock.results[0]?.value;
			const every = intervals.mock.results[0]?.value;
			stopStagingSweeper();
			// THE handles of this sweeper, not just "some" clear call
			expect(clearedTimeouts.mock.calls.some(([handle]) => handle === first)).toBe(true);
			expect(clearedIntervals.mock.calls.some(([handle]) => handle === every)).toBe(true);
			startStagingSweeper({ mediaRoot: ROOT });
			expect(intervals.mock.calls.length).toBe(2);
		} finally {
			stopStagingSweeper();
			intervals.mockRestore();
			timeouts.mockRestore();
			clearedTimeouts.mockRestore();
			clearedIntervals.mockRestore();
		}
	});

	test('10. the serving process starts it, once, unconditionally inside the serving-boot guard', () => {
		// Judged on the AST (comments are not nodes): server.ts calls
		// startUploadStagingSweeper() once, unconditionally inside `if (!smokeBoot)`,
		// and that phase helper binds startStagingSweeper from staging_gc.ts and calls
		// it unconditionally.
		const source = readFileSync(join(import.meta.dir, '../../src/server.ts'), 'utf8');
		const program = parse(source, { sourceType: 'module', plugins: ['typescript'] })
			.program as unknown as AstNode;
		const found: (readonly AstNode[])[] = [];
		walkAst(program, [], (node, ancestors) => {
			const callee = node.callee as AstNode | undefined;
			if (
				node.type === 'CallExpression' &&
				callee?.type === 'Identifier' &&
				callee.name === 'startUploadStagingSweeper'
			) {
				found.push(ancestors);
			}
		});
		expect(found).toHaveLength(1);
		const ancestors = [...(found[0] ?? [])].reverse(); // nearest first
		const at = ancestors.findIndex((node) => node.type === 'IfStatement');
		const guard = ancestors[at] as AstNode & {
			test: { start: number; end: number };
			consequent: AstNode;
		};
		expect(at, 'an enclosing `if`').toBeGreaterThan(-1);
		// THEN branch, never `else` (which would run in a smoke boot only)
		expect(ancestors[at - 1], 'the call is in the guard’s consequent').toBe(guard.consequent);
		expect(
			source.slice(guard.test.start, guard.test.end),
			'the nearest `if` is the serving-boot guard',
		).toBe('!smokeBoot');
		const between = ancestors.slice(0, at).map((node) => node.type);
		expect(
			between.every(
				(type) =>
					type === 'AwaitExpression' || type === 'ExpressionStatement' || type === 'BlockStatement',
			),
			`only await/block statements between the call and the guard (got ${between.join(' < ')})`,
		).toBe(true);

		const phaseSource = readFileSync(
			join(import.meta.dir, '../../src/core/boot/phases/security_and_hooks.ts'),
			'utf8',
		);
		const phaseProgram = parse(phaseSource, { sourceType: 'module', plugins: ['typescript'] })
			.program as unknown as AstNode;
		const phaseCalls: (readonly AstNode[])[] = [];
		walkAst(phaseProgram, [], (node, nodeAncestors) => {
			const callee = node.callee as AstNode | undefined;
			if (
				node.type === 'CallExpression' &&
				callee?.type === 'Identifier' &&
				callee.name === 'startStagingSweeper'
			) {
				phaseCalls.push(nodeAncestors);
			}
		});
		expect(phaseCalls).toHaveLength(1);
		const phaseAncestors = [...(phaseCalls[0] ?? [])].reverse();
		expect(phaseAncestors[0]?.type, 'the call is a statement of its own').toBe(
			'ExpressionStatement',
		);
		expect(
			phaseAncestors.some((node) => node.type === 'IfStatement'),
			'no conditional inside startUploadStagingSweeper',
		).toBe(false);
		const block = phaseAncestors[1] as AstNode & { body: AstNode[] };
		const importsSweeper = block.body.some((statement) => {
			const declaration = (statement.declarations as AstNode[] | undefined)?.[0];
			const init = declaration?.init as AstNode | undefined;
			const call = (init?.type === 'AwaitExpression' ? init.argument : null) as AstNode | null;
			const specifier =
				call?.type === 'ImportExpression'
					? literalSpecifier(call.source)
					: call?.type === 'CallExpression' && (call.callee as AstNode).type === 'Import'
						? literalSpecifier((call.arguments as AstNode[])[0])
						: null;
			const id = declaration?.id as AstNode | undefined;
			const binds = ((id?.properties as AstNode[] | undefined) ?? []).some(
				(property) =>
					nameOf(property.key) === 'startStagingSweeper' &&
					nameOf(property.value) === 'startStagingSweeper',
			);
			return specifier === '../../media/ingest/staging_gc.ts' && binds;
		});
		expect(importsSweeper, 'startStagingSweeper bound from staging_gc.ts in its block').toBe(true);
	});

	test('11. the upload ROUTE never walks the install (the sweep it used to run is the sweeper’s)', async () => {
		const sweep = spyOn(stagingGc, 'maybeSweepAllStaging');
		const user = 84;
		const form = new FormData();
		form.set('file_to_upload', new Blob([new Uint8Array(1024)]), 'video.mp4');
		form.set('key_dir', 'kd_route');
		form.set('chunked', 'true');
		form.set('chunk_index', '0');
		form.set('total_chunks', '2');
		form.set('upload_id', '8484848484848484');
		form.set('csrf_token', 'csrf-z5');
		// OUTCOME: another user's abandoned transfer in the route's own media root, with
		// the sweep due (no stamp) — a sweep from the route, sync or async, collects it
		const elsewhere = stale(85, '8585858585858585', null);
		rmSync(resolve(stagingBase(), STAGING_SWEEP_STAMP), { force: true });
		let status = 0;
		let calls = -1;
		let survived = false;
		let control = 0;
		let foreign = -1;
		try {
			const session = { userId: user, csrfToken: 'csrf-z5' } as Session;
			const response = await handleMediaUpload(
				new Request('http://localhost/api/v1/upload', { method: 'POST', body: form }),
				session,
				null,
				() => session,
			);
			status = response.status;
			const answered = performance.now();
			calls = sweep.mock.calls.length;
			await Bun.sleep(50);
			survived = existsSync(elsewhere);
			// POSITIVE CONTROL: the spy does count a call made from inside the module
			// (the sweeper's tick), so zero above is a measurement, not a blind spot
			startStagingSweeper({ firstDelayMs: 0, mediaRoot: ROOT });
			for (let wait = 0; wait < 200 && sweep.mock.calls.length === calls; wait++)
				await Bun.sleep(10);
			control = sweep.mock.calls.length - calls;
			// The spy stays armed for a WINDOW after the answer (a route sweep deferred
			// by a timer is still the route's): 300 ms, far past any deferral a request
			// path would use, short enough for the suite.
			await Bun.sleep(Math.max(0, 300 - (performance.now() - answered)));
			survived &&= existsSync(elsewhere);
			// every call the spy saw is the control's own (the scratch ROOT): none from
			// the route, however deferred
			foreign = sweep.mock.calls.filter(([root]) => root !== ROOT).length;
		} finally {
			stopStagingSweeper();
			sweep.mockRestore();
			rmSync(resolve(stagingDir(user, 'kd_route'), '..'), { recursive: true, force: true });
			rmSync(resolve(stagingDir(85, 'never_listed'), '..'), { recursive: true, force: true });
		}
		expect(status, 'the route received the chunk').toBe(200);
		expect(calls, 'no install-wide sweep on the request path').toBe(0);
		expect(survived, 'another user’s abandoned transfer is untouched by the route').toBe(true);
		expect(control, 'positive control: the spy sees the tick’s call').toBeGreaterThan(0);
		expect(foreign, 'no sweep call outside the control').toBe(0);
	});
});
