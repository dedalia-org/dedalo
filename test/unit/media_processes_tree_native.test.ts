/**
 * The media processes tree shared by several instances (PRODUCTION §8.1).
 *
 * RCY-352 / RCX-250 — the processes dir and the component-lock dirs were created
 * 0o750 (and the umask made any wider request narrower), so a second instance under
 * another user of the shared group could take no av lock and write no pfile. The
 * tree's dirs are now group-writable and setgid (component_lock.PROCESSES_DIR_MODE),
 * applied after the mkdir so the umask cannot narrow them; an ancestor that already
 * existed keeps its operator's mode.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { makeProcessesTreeDir, PROCESSES_DIR_MODE } from '../../src/core/media/component_lock.ts';
import { type JobTarget, MediaJobManager } from '../../src/core/media/jobs.ts';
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
});
