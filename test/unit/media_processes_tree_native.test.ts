/**
 * The media processes tree shared by several instances (PRODUCTION §8.1).
 *
 * RCY-352 / RCX-250 — the processes dir and the component-lock dirs were created
 * 0o750 (and the umask made any wider request narrower), so a second instance under
 * another user of the shared group could take no av lock and write no pfile. The
 * tree's dirs are now group-writable and setgid (component_lock.PROCESSES_DIR_MODE),
 * applied after the mkdir so the umask cannot narrow them; an ancestor that already
 * existed keeps its operator's mode.
 *
 * RCY-120 / RCX-093 — job ids and pfiles were keyed by the bare pid: containers
 * sharing the processes dir are all PID 1, so they overwrote each other's jobs, and
 * each boot judged the other's RUNNING jobs dead by "its" pid. Ids now carry the
 * manager instance; records carry the machine identity (HOST_ID) and a foreign live
 * pfile is judged by its owner's beat (mtime), never by a pid.
 *
 * RCY-294 / RCX-253 — every activity read parsed every pfile, and terminal pfiles
 * were pruned only at boot. The id carries its owner, so a user's read never opens
 * another owner's pfile, nor (with `since`) one untouched since then; terminal
 * pfiles past retention are pruned while the server runs.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsAsync from 'node:fs/promises';
import { join } from 'node:path';
import {
	HOST_ID,
	makeProcessesTreeDir,
	PROCESSES_DIR_MODE,
} from '../../src/core/media/component_lock.ts';
import {
	FOREIGN_JOB_STALE_AFTER_MS,
	type JobRecord,
	type JobTarget,
	jobIdOwner,
	MediaJobManager,
	pruneExpiredTerminalPfiles,
	reconcileProcessFiles,
} from '../../src/core/media/jobs.ts';
import { markProcessesDir } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_processes_tree');
const PROCESSES = join(ROOT, 'processes');
const previousProcessesDir = process.env.DEDALO_MEDIA_PROCESSES_DIR;
const previousUmask = process.umask(0o022); // the common default — the one that narrowed 0o2770

beforeAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
	process.env.DEDALO_MEDIA_PROCESSES_DIR = markProcessesDir(PROCESSES);
});
afterAll(() => {
	process.umask(previousUmask);
	if (previousProcessesDir === undefined)
		Reflect.deleteProperty(process.env, 'DEDALO_MEDIA_PROCESSES_DIR');
	else process.env.DEDALO_MEDIA_PROCESSES_DIR = previousProcessesDir;
	rmSync(ROOT, { recursive: true, force: true });
});

/** Group read+write+search, and (Linux, where setgid dirs mean it) setgid. */
function expectSharedGroupDir(path: string): void {
	const mode = statSync(path).mode;
	expect(mode & 0o777).toBe(0o770);
	if (process.platform === 'linux') expect(mode & 0o2000).toBe(0o2000);
}

describe('the processes tree is group-writable (RCY-352)', () => {
	test('makeProcessesTreeDir: every dir it created, under a 022 umask; an existing ancestor untouched', () => {
		const existing = join(ROOT, 'operator_owned');
		mkdirSync(existing, { mode: 0o755 });
		const deep = join(existing, 'a', 'b');
		makeProcessesTreeDir(deep, true);
		expectSharedGroupDir(join(existing, 'a'));
		expectSharedGroupDir(deep);
		expect(statSync(existing).mode & 0o777).toBe(0o755);
		// an existing dir is left as it is (no EEXIST, no chmod)
		makeProcessesTreeDir(deep, true);
		makeProcessesTreeDir(deep, false);
		expect(PROCESSES_DIR_MODE & 0o2070).toBe(0o2070);
	});

	/** The kernel's answer under a unit's RestrictSUIDSGID=yes: EPERM to a mode that names the bit. */
	function underTheUnitFilter<T>(body: () => T): T {
		const realMkdir = fs.mkdirSync;
		const realChmod = fs.chmodSync;
		const refuse = (mode: unknown): void => {
			if ((Number(mode ?? 0) & 0o6000) !== 0)
				throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
		};
		const mkdir = spyOn(fs, 'mkdirSync').mockImplementation(((
			path: string,
			options?: { mode?: number },
		) => {
			refuse(options?.mode);
			return realMkdir(path, options);
		}) as never);
		const chmod = spyOn(fs, 'chmodSync').mockImplementation(((path: string, mode: number) => {
			refuse(mode);
			realChmod(path, mode);
		}) as never);
		try {
			return body();
		} finally {
			mkdir.mockRestore();
			chmod.mockRestore();
		}
	}

	test('under a systemd unit that refuses setgid the tree is still made, open to the group', () => {
		const top = join(ROOT, 'under_unit');
		underTheUnitFilter(() => {
			// the filter really is in the way: naming the bit is refused
			expect(() => fs.mkdirSync(join(ROOT, 'named'), { mode: PROCESSES_DIR_MODE })).toThrow(
				'EPERM',
			);
			makeProcessesTreeDir(join(top, 'component_locks'), true);
			makeProcessesTreeDir(join(top, 'component_locks', 'share'), false);
		});
		for (const dir of [top, join(top, 'component_locks'), join(top, 'component_locks', 'share')])
			expect(statSync(dir).mode & 0o777, dir).toBe(0o770);
	});

	test('a folder that took the setgid bit from its parent keeps it when the filter refuses the chmod', () => {
		const shared = join(ROOT, 'operator_shared');
		mkdirSync(shared);
		fs.chmodSync(shared, 0o2770);
		underTheUnitFilter(() => makeProcessesTreeDir(join(shared, 'locks'), true));
		if (process.platform === 'linux')
			expect(statSync(join(shared, 'locks')).mode & 0o2000).toBe(0o2000);
		expect(statSync(shared).mode & 0o777).toBe(0o770);
	});

	test('no other engine file names a setuid or setgid mode: the units refuse every such mkdir and chmod', () => {
		const root = join(import.meta.dir, '../..');
		const naming = (text: string): boolean => /\b0o[2-7][0-7]{3}\b/.test(text);
		expect([naming('0o2770'), naming('0o4755'), naming('0o770'), naming('0o7777')]).toEqual([
			true,
			true,
			false,
			true,
		]);
		// `& 0o7777` READS a mode, setgid included: allowed in the files that only compare it
		const readers = ['src/core/install/host/fs.ts', 'src/core/publication_host/engine_group.ts'];
		const unmask = (file: string, line: string): string =>
			readers.includes(file) ? line.replace(/& 0o7777\b/g, '') : line;
		const files = ['src/**/*.ts', 'tools/*/server/**/*.ts'].flatMap((glob) => [
			...new Bun.Glob(glob).scanSync({ cwd: root }),
		]);
		expect(files.length).toBeGreaterThan(1500);
		const named = files.filter((file) =>
			fs
				.readFileSync(join(root, file), 'utf8')
				.split('\n')
				.some((line) => naming(unmask(file, line.replace(/^\s*(\*|\/\/).*/, '')))),
		);
		expect(named).toEqual(['src/core/media/component_lock.ts']);
	});

	test('the lock door creates component_locks group-writable', () => {
		const manager = new MediaJobManager({ instanceId: 'tree-a', lockHeartbeatMs: 0 });
		const target: JobTarget = {
			section_tipo: 'test3',
			section_id: 1,
			component_tipo: 'test94',
			lang: null,
			quality: '404',
			scope: 'component',
		};
		const claim = manager.claimTarget(target);
		expect(claim).not.toBeNull();
		expectSharedGroupDir(join(PROCESSES, 'component_locks'));
		claim?.release();
	});

	test("a lock's files are group-writable too: another user of the group may take a dead one over (RDA-394)", () => {
		const manager = new MediaJobManager({ instanceId: 'tree-b', lockHeartbeatMs: 0 });
		const target: JobTarget = {
			section_tipo: 'test3',
			section_id: 2,
			component_tipo: 'test94',
			lang: 'lg-spa',
			quality: '404',
			scope: 'component',
		};
		const claim = manager.claimTarget(target);
		expect(claim).not.toBeNull();
		const locks = join(PROCESSES, 'component_locks');
		const files = readdirSync(locks, { recursive: true, withFileTypes: true }).filter((entry) =>
			entry.isFile(),
		);
		// the lock and its heartbeat at least
		expect(files.length).toBeGreaterThanOrEqual(2);
		for (const file of files)
			expect(statSync(join(file.parentPath, file.name)).mode & 0o777, file.name).toBe(0o660);
		claim?.release();
	});
});

/** A pfile written as another process (another machine, or a previous life) would. */
function plantPfile(id: string, fields: Partial<JobRecord>, ageMs: number): string {
	const path = join(PROCESSES, `${id}.json`);
	const record = {
		id,
		kind: 'test_kind',
		lane: 'media',
		deadline_ms: 0,
		pid: null,
		user_id: 7,
		status: 'done',
		progress: null,
		data: null,
		errors: [],
		startedAt: 0,
		updatedAt: 0,
		...fields,
	};
	writeFileSync(path, JSON.stringify(record));
	const at = new Date(Date.now() - ageMs);
	utimesSync(path, at, at);
	return path;
}

const readStatus = (path: string): string =>
	(JSON.parse(fs.readFileSync(path, 'utf8')) as { status: string }).status;

/** A job that stays live until `finish()` is called. */
function gatedJob(manager: MediaJobManager, userId: number) {
	let finish = (): void => {};
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const record = manager.submit('test_tree_job', async () => await gate, {
		lane: 'media',
		userId,
	});
	return { record, finish };
}

describe('job identity is the instance and the machine, never the bare pid (RCY-120)', () => {
	test('two managers in one process (two containers, both PID 1) mint distinct ids; the record carries HOST_ID + instance', async () => {
		const a = new MediaJobManager({
			instanceId: 'container-a',
			lockHeartbeatMs: 0,
			pfileBeatMs: 0,
		});
		const b = new MediaJobManager({
			instanceId: 'container-b',
			lockHeartbeatMs: 0,
			pfileBeatMs: 0,
		});
		const ja = gatedJob(a, 7);
		const jb = gatedJob(b, 7);
		expect(ja.record.id).not.toBe(jb.record.id);
		expect(ja.record.id).not.toContain(`_${process.pid}_`);
		expect(jobIdOwner(ja.record.id)).toBe(7);
		expect(ja.record.owner_host).toBe(HOST_ID);
		expect(ja.record.owner_instance).toBe('container-a');
		ja.finish();
		jb.finish();
		await new Promise((resolve) => setTimeout(resolve, 20));
	});

	test('a FOREIGN live pfile is judged by its beat: fresh → left running; silent past the bound → interrupted', () => {
		// its pid is OUR pid — on its machine it means a live process; here, nothing
		const fresh = plantPfile(
			'test_kind_u7_foreignfresh_1',
			{ status: 'running', owner_pid: process.pid, owner_host: 'other-host#boot#ns' },
			30_000,
		);
		const silent = plantPfile(
			'test_kind_u7_foreignsilent_1',
			{ status: 'running', owner_pid: process.pid, owner_host: 'other-host#boot#ns' },
			FOREIGN_JOB_STALE_AFTER_MS + 60_000,
		);
		reconcileProcessFiles();
		expect(readStatus(fresh)).toBe('running');
		expect(readStatus(silent)).toBe('interrupted');
		rmSync(fresh);
		rmSync(silent);
	});

	test('the owner beats its live pfiles; the beat disarms when nothing is live', async () => {
		const m = new MediaJobManager({ instanceId: 'beater', lockHeartbeatMs: 0, pfileBeatMs: 0 });
		const job = gatedJob(m, 7);
		const path = join(PROCESSES, `${job.record.id}.json`);
		const old = new Date(Date.now() - FOREIGN_JOB_STALE_AFTER_MS * 2);
		utimesSync(path, old, old);
		m.beatPfilesNow();
		expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(FOREIGN_JOB_STALE_AFTER_MS);
		job.finish();
		await new Promise((resolve) => setTimeout(resolve, 20));
		rmSync(path, { force: true });
	});
});

test('a submit ARMS the beat: a live pfile is refreshed with no hand tick', async () => {
	const m = new MediaJobManager({ instanceId: 'armed', lockHeartbeatMs: 0, pfileBeatMs: 20 });
	const job = gatedJob(m, 7);
	const path = join(PROCESSES, `${job.record.id}.json`);
	// once RUNNING (its last commit until the gate opens), age the pfile
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(m.status(job.record.id)?.status).toBe('running');
	const old = new Date(Date.now() - FOREIGN_JOB_STALE_AFTER_MS * 2);
	utimesSync(path, old, old);
	await new Promise((resolve) => setTimeout(resolve, 120));
	expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(FOREIGN_JOB_STALE_AFTER_MS);
	job.finish();
	await new Promise((resolve) => setTimeout(resolve, 20));
	rmSync(path, { force: true });
});

describe('activity reads are bounded by owner and recency; terminal pfiles pruned at runtime (RCY-294)', () => {
	test('N foreign-owner and stale legacy pfiles cost ZERO parses for a user read', async () => {
		const planted: string[] = [];
		for (let n = 0; n < 40; n += 1) {
			planted.push(plantPfile(`test_kind_u999_other_${n + 1}`, { user_id: 999 }, 1000));
			planted.push(plantPfile(`legacy_kind_${4000 + n}_${n + 1}`, { user_id: 999 }, 3_600_000));
		}
		const mine = plantPfile('test_kind_u7_mine_1', { user_id: 7 }, 1000);
		const m = new MediaJobManager({ instanceId: 'reader', lockHeartbeatMs: 0, pfileBeatMs: 0 });
		const reads = spyOn(fsAsync, 'readFile');
		try {
			const jobs = await m.jobsForUserAsync(7, Date.now() - 5 * 60_000);
			const pfileReads = reads.mock.calls.filter(([path]) => String(path).startsWith(PROCESSES));
			const readPaths = pfileReads.map(([path]) => String(path));
			// none of the 80 other-owner / stale legacy pfiles was opened; the user's was
			expect(readPaths.filter((path) => planted.includes(path))).toEqual([]);
			expect(readPaths).toContain(mine);
			expect(jobs.map((job) => job.id)).toContain('test_kind_u7_mine_1');
		} finally {
			reads.mockRestore();
		}
		for (const path of [...planted, mine]) rmSync(path, { force: true });
	});

	test("RCZ-136: after one learning pass, jobsForRecord opens only the asked record's pfiles", async () => {
		const target = (sectionId: number) => ({
			section_tipo: 'test3',
			section_id: sectionId,
			component_tipo: 'test94',
			lang: null,
			quality: '404',
		});
		const planted: string[] = [];
		for (let n = 0; n < 40; n += 1) {
			planted.push(
				plantPfile(`test_kind_u999_other_${n + 1}`, { target: target(1000 + n) } as never, 1000),
			);
			planted.push(plantPfile(`test_kind_u999_none_${n + 1}`, {}, 1000));
		}
		const mine = plantPfile('test_kind_u999_mine_1', { target: target(1) } as never, 1000);
		// past the 1 s directory-listing memo, so the planted pfiles are listed
		await new Promise((resolve) => setTimeout(resolve, 1100));
		const m = new MediaJobManager({ instanceId: 'rec', lockHeartbeatMs: 0, pfileBeatMs: 0 });
		expect((await m.jobsForRecordAsync('test3', 1)).map((job) => job.id)).toEqual([
			'test_kind_u999_mine_1',
		]);
		const reads = spyOn(fsAsync, 'readFile');
		try {
			// a component_av edit render's recheck, and another record's
			const again = await m.jobsForRecordAsync('test3', 1);
			const other = await m.jobsForRecordAsync('test3', 1005);
			const readPaths = reads.mock.calls
				.map(([path]) => String(path))
				.filter((path) => path.startsWith(PROCESSES));
			expect(
				readPaths.filter((path) => planted.includes(path) && !path.endsWith('_other_6.json')),
			).toEqual([]);
			expect(readPaths).toContain(mine); // anti-vacuity: the matching pfile IS re-read (its status may change)
			expect(again.map((job) => job.id)).toEqual(['test_kind_u999_mine_1']);
			expect(other.map((job) => job.id)).toEqual(['test_kind_u999_other_6']);
		} finally {
			reads.mockRestore();
		}
		for (const path of [...planted, mine]) rmSync(path, { force: true });
	});

	test('pruneExpiredTerminalPfiles drops terminal pfiles past retention, keeps live and recent ones', async () => {
		const month = 31 * 24 * 60 * 60 * 1000;
		const expired = plantPfile('test_kind_u7_expired_1', { status: 'done' }, month);
		const oldLive = plantPfile(
			'test_kind_u7_oldlive_1',
			{ status: 'running', owner_host: 'other-host#boot#ns' },
			month,
		);
		const recent = plantPfile('test_kind_u7_recent_1', { status: 'error' }, 60_000);
		expect(await pruneExpiredTerminalPfiles()).toBeGreaterThanOrEqual(1);
		expect(fs.existsSync(expired)).toBe(false);
		expect(fs.existsSync(oldLive)).toBe(true);
		expect(fs.existsSync(recent)).toBe(true);
		rmSync(oldLive);
		rmSync(recent);
	});
});
