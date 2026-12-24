/**
 * MEDIA JOB INDEX — the target index, the record/owner lookups, and the
 * duplicate-target guard (the media-job-visibility change, 2026-08-12).
 *
 * These are the behavioural twin of `media_job_target_tripwire`: that gate proves
 * a target is PASSED, this one proves the index built from it answers correctly —
 * including the two answers that are easy to get subtly wrong and impossible to
 * notice in the UI: a terminal job must LEAVE the live set (or the panel disables
 * a build button forever), and a job orphaned by a dead server process must be
 * reported `interrupted` rather than eternally `running`.
 *
 * Every test drives its own MediaJobManager against a SCRATCH processes dir
 * (DEDALO_MEDIA_PROCESSES_DIR — the documented test seam), never the live
 * ../private/processes tree.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
	closeSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isTempSibling } from '../../src/core/files/temp_path.ts';
import {
	type JobRecord,
	type JobTarget,
	jobTargetKey,
	MediaJobManager,
} from '../../src/core/media/jobs.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';

let scratchDir = '';
let previous: string | undefined;

beforeEach(() => {
	scratchDir = mkdtempSync(join(tmpdir(), 'dd-jobs-'));
	previous = process.env.DEDALO_MEDIA_PROCESSES_DIR;
	process.env.DEDALO_MEDIA_PROCESSES_DIR = markProcessesDir(scratchDir);
});

afterEach(() => {
	if (previous === undefined) delete process.env.DEDALO_MEDIA_PROCESSES_DIR;
	else process.env.DEDALO_MEDIA_PROCESSES_DIR = previous;
	rmSync(scratchDir, { recursive: true, force: true });
});

const target = (quality: string, sectionId = 7): JobTarget => ({
	section_tipo: 'test94',
	section_id: sectionId,
	component_tipo: 'test95',
	lang: null,
	quality,
});

/** A worker that blocks until the returned release() is called. */
function blockingWorker(): { worker: () => Promise<unknown>; release: () => void } {
	let release = (): void => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { worker: async () => await gate, release };
}

describe('job target key', () => {
	test('distinguishes tiers of the same component', () => {
		expect(jobTargetKey(target('404'))).not.toBe(jobTargetKey(target('720')));
	});

	test('distinguishes records of the same tier', () => {
		expect(jobTargetKey(target('404', 7))).not.toBe(jobTargetKey(target('404', 8)));
	});

	test('ignores the display label — it is not identity', () => {
		const a = { ...target('404'), label: 'Audiovisual 404' };
		const b = { ...target('404'), label: 'something else' };
		expect(jobTargetKey(a)).toBe(jobTargetKey(b));
	});
});

describe('live-by-target index', () => {
	test('a submitted job makes its target live', () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, { lane: 'media', target: target('404') });
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(true);
		// A DIFFERENT tier of the same record is NOT blocked — the guard is per
		// tier, or building 720 while 404 runs would be refused for no reason.
		expect(manager.hasLiveJobForTarget(target('720'))).toBe(false);
		release();
	});

	test('a finished job leaves the live set', async () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, { lane: 'media', target: target('404') });
		release();
		await Bun.sleep(20);
		// THE regression this exists for: a target left in the index after its job
		// ended disables the panel's build button forever, and the operator's only
		// remedy is a server restart.
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(false);
	});

	test('a FAILED job also leaves the live set', async () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		manager.submit(
			'av_transcode',
			async () => {
				throw new Error('encode blew up');
			},
			{ lane: 'media', target: target('404') },
		);
		await Bun.sleep(20);
		// A failure must not wedge the tier: retry is exactly what the operator
		// does next, and it would be refused.
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(false);
	});

	test('interruptLive clears targets so a restart does not wedge a tier', () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, { lane: 'media', target: target('404') });
		manager.interruptLive('server shutdown');
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(false);
		release();
	});

	test('a companion tier is blocked too (also_qualities)', () => {
		// MEASURED HOLE: the INGEST job builds the default quality AND the audio
		// tier in one job. Stamping only `quality` left audio wide open, so a click
		// on the audio gear mid-ingest started a second ffmpeg writing the file the
		// running job was about to produce — the very race the guard exists for,
		// surviving in the one path that motivated this whole change.
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, {
			lane: 'media',
			target: { ...target('404'), also_qualities: ['audio'] },
		});
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(true);
		expect(manager.hasLiveJobForTarget(target('audio'))).toBe(true);
		// A tier the job does NOT write stays buildable.
		expect(manager.hasLiveJobForTarget(target('720'))).toBe(false);
		release();
	});

	test('a companion tier is released when the job ends', async () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, {
			lane: 'media',
			target: { ...target('404'), also_qualities: ['audio'] },
		});
		release();
		await Bun.sleep(20);
		// Both keys must clear, or the audio tier is wedged until a restart.
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(false);
		expect(manager.hasLiveJobForTarget(target('audio'))).toBe(false);
	});

	test('an untargeted job never blocks anything', () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		manager.submit('backup', worker, { lane: 'maintenance', userId: -1 });
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(false);
		release();
	});
});

describe('jobsForRecord', () => {
	test('returns the record’s jobs and excludes other records', async () => {
		const manager = new MediaJobManager({ budgets: { media: 3, maintenance: 3 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, { lane: 'media', target: target('404', 7) });
		manager.submit('av_transcode', worker, { lane: 'media', target: target('720', 7) });
		manager.submit('av_transcode', worker, { lane: 'media', target: target('404', 99) });

		const found = await manager.jobsForRecordAsync('test94', 7);
		expect(found.map((job) => job.target?.quality).sort()).toEqual(['404', '720']);
		release();
	});

	test('keeps TERMINAL jobs visible — a failed tier must stay readable', async () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		manager.submit(
			'av_transcode',
			async () => {
				throw new Error('no profile for this source');
			},
			{ lane: 'media', target: target('404') },
		);
		await Bun.sleep(20);
		const found = await manager.jobsForRecordAsync('test94', 7);
		expect(found).toHaveLength(1);
		expect(found[0]?.status).toBe('error');
		// Reverting an errored tier to a blank cell is the "never built" lie this
		// whole change exists to remove.
		// (its line is the wire sentence, RCZ-272 — the raw text goes to the log only)
		expect(found[0]?.errors.length).toBeGreaterThan(0);
		expect(found[0]?.errors.join(' ')).not.toContain('no profile');
	});

	test('an untargeted job is not attributed to any record', async () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		manager.submit('backup', async () => 'done', { lane: 'maintenance', userId: -1 });
		await Bun.sleep(20);
		expect(await manager.jobsForRecordAsync('test94', 7)).toEqual([]);
	});
});

describe('jobsForUserAsync', () => {
	test('returns only the caller’s jobs', async () => {
		const manager = new MediaJobManager({ budgets: { media: 3, maintenance: 3 } });
		const { worker, release } = blockingWorker();
		manager.submit('av_transcode', worker, { lane: 'media', userId: 42, target: target('404') });
		manager.submit('av_transcode', worker, { lane: 'media', userId: 99, target: target('720') });

		expect((await manager.jobsForUserAsync(42)).map((job) => job.target?.quality)).toEqual(['404']);
		expect((await manager.jobsForUserAsync(99)).map((job) => job.target?.quality)).toEqual(['720']);
		release();
	});
});

describe('pfile discovery across a process life', () => {
	test('a running pfile from a DEAD process is discovered as interrupted', async () => {
		// A job the registry never owned: written by a server that has since died.
		// Its owner_pid cannot be alive, so reporting it 'running' would leave the
		// panel blinking Processing against work nobody is doing.
		const orphan: JobRecord = {
			id: 'av_transcode_999999_1',
			kind: 'av_transcode',
			lane: 'media',
			deadline_ms: 0,
			pid: null,
			owner_pid: 999999,
			user_id: 42,
			status: 'running',
			progress: 40,
			target: target('404'),
			data: null,
			errors: [],
			startedAt: 0,
			updatedAt: 0,
			startedAtWall: Date.now(),
		};
		writeFileSync(join(scratchDir, `${orphan.id}.json`), JSON.stringify(orphan));

		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const found = await manager.jobsForRecordAsync('test94', 7);
		expect(found).toHaveLength(1);
		expect(found[0]?.status).toBe('interrupted');

		// And it must NOT hold the tier hostage: the in-memory live index knows
		// nothing about it, so the operator can rebuild.
		expect(manager.hasLiveJobForTarget(target('404'))).toBe(false);
	});

	// RDA-343: the panel's read of a pfile between another instance's truncate and write
	// answered "no job", and that answer was kept until the server restarted.
	test('a pfile read half-written is read again once it changes; an unchanged corrupt one is not', async () => {
		const id = 'av_transcode_999999_9';
		const file = join(scratchDir, `${id}.json`);
		writeFileSync(file, '');
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const reads = spyOn(manager, 'statusAsync');
		expect(await manager.jobsForRecordAsync('test94', 7)).toEqual([]);
		expect(await manager.jobsForRecordAsync('test94', 7)).toEqual([]);
		expect(reads).toHaveBeenCalledTimes(1);
		const record: Partial<JobRecord> = {
			...{ id, kind: 'av_transcode', lane: 'media', deadline_ms: 0, pid: null },
			...{ user_id: 42, status: 'done', progress: 100, target: target('404'), data: null },
			...{ errors: [], startedAt: 0, updatedAt: 0, startedAtWall: Date.now() },
		};
		writeFileSync(file, JSON.stringify(record));
		expect((await manager.jobsForRecordAsync('test94', 7)).map((job) => job.id)).toEqual([id]);
	});

	test('a pfile is replaced whole: a reader that holds it open never sees it emptied', async () => {
		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const { worker, release } = blockingWorker();
		const job = manager.submit('av_transcode', worker, { lane: 'media', target: target('404') });
		const file = join(scratchDir, `${job.id}.json`);
		const held = openSync(file, 'r');
		try {
			const before = readFileSync(file, 'utf-8');
			release();
			await Bun.sleep(20);
			expect(readFileSync(held, 'utf-8')).toBe(before);
			expect(JSON.parse(readFileSync(file, 'utf-8')).status).toBe('done');
		} finally {
			closeSync(held);
		}
		const names = readdirSync(scratchDir);
		expect(names.length).toBeGreaterThan(0);
		expect(names.filter(isTempSibling)).toEqual([]);
	});

	test('stopLiveJobsForTarget stops that kind on that target only, and reads no job file (RDA-278)', () => {
		const manager = new MediaJobManager({ budgets: { media: 4, maintenance: 2 } });
		const submit = (kind: string, quality: string): string =>
			manager.submit(kind, blockingWorker().worker, { lane: 'media', target: target(quality) }).id;
		const mine = submit('pdf_ocr', 'web');
		const others = [submit('pdf_ocr', 'thumb'), submit('av_transcode', 'web')];
		const statuses = [spyOn(manager, 'status'), spyOn(manager, 'statusAsync')];
		const stopped = spyOn(manager, 'stop');
		manager.stopLiveJobsForTarget('pdf_ocr', target('web'));
		expect(stopped.mock.calls).toEqual([[mine]]);
		for (const read of statuses) expect(read).not.toHaveBeenCalled();
		for (const id of others) manager.stop(id);
	});

	test('the owner lookup also sees a previous life’s pfile', async () => {
		const orphan: JobRecord = {
			id: 'av_transcode_999999_2',
			kind: 'av_transcode',
			lane: 'media',
			deadline_ms: 0,
			pid: null,
			owner_pid: 999999,
			user_id: 7,
			status: 'running',
			progress: null,
			target: target('720'),
			data: null,
			errors: [],
			startedAt: 0,
			updatedAt: 0,
			startedAtWall: Date.now(),
		};
		writeFileSync(join(scratchDir, `${orphan.id}.json`), JSON.stringify(orphan));

		const manager = new MediaJobManager({ budgets: { media: 2, maintenance: 2 } });
		const found = await manager.jobsForUserAsync(7);
		expect(found).toHaveLength(1);
		expect(found[0]?.status).toBe('interrupted');
	});
});
