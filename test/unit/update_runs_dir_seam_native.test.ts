/**
 * A SUITE GATE NEVER READS THE INSTALLATION'S UPDATE RUN JOURNALS (C8 review B-F2).
 *
 * The update door's run lock (door_class.ts holdUpdateRunLock), the status check,
 * the image-update request gate and the boot reconcile default to
 * `<private>/update/runs` (run/journal.ts updateRunsRoot). A gate taking that
 * default read the installation's journals: an open run there blocked the gate's
 * update, and the gate's own run was journalled beside the real ones. The test
 * preload (test/preload/session_db.ts) now points the default at the run's own
 * scratch dir through the test seam DEDALO_UPDATE_RUNS_DIR (process environment
 * only); every suite server owns its own (scripts/client_test_server.ts, asserted
 * per run by test_db_marker_tripwire rule 6b). Legs:
 *
 *  (a) in this run the default resolves to the preload's dir, outside the
 *      private directory;
 *  (b) OUTCOME, in a child with its own private dir holding a planted journal
 *      the door blocks on (an unreadable one — never taken as "no run"): the
 *      seam set → the default finds no blocking run; the control without the
 *      seam → the same default finds the planted one (the seam is what hides it).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { privateDir, processEnvValue } from '../../src/config/env.ts';
import { updateRunsRoot } from '../../src/core/update/run/journal.ts';

const SCRATCH = mkdtempSync(join(tmpdir(), 'dd_urd_'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const JOURNAL = join(import.meta.dir, '..', '..', 'src', 'core', 'update', 'run', 'journal.ts');

/** Is `path` inside `root` (or root itself)? */
function inside(path: string, root: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

describe('the update run-journal default is the suite run’s own dir', () => {
	test('(a) the preload armed the seam: the default is its dir, never under the private directory', () => {
		const armed = processEnvValue('DEDALO_UPDATE_RUNS_DIR');
		expect(armed, 'test/preload/session_db.ts must set DEDALO_UPDATE_RUNS_DIR').toBeDefined();
		expect(updateRunsRoot()).toBe(armed as string);
		expect(inside(updateRunsRoot(), privateDir)).toBe(false);
	});

	/** blockingRun(updateRunsRoot()) in a child whose private dir is `privateRoot`. */
	function childSeesRun(privateRoot: string, seamDir: string | undefined): boolean {
		// The seam key is left OUT (never `undefined`, which a spawn env may stringify).
		const { DEDALO_UPDATE_RUNS_DIR: _inherited, ...inherited } = process.env;
		const env: Record<string, string | undefined> = {
			...inherited,
			DEDALO_PRIVATE_DIR: privateRoot,
			...(seamDir === undefined ? {} : { DEDALO_UPDATE_RUNS_DIR: seamDir }),
		};
		const run = Bun.spawnSync(
			[
				process.execPath,
				'-e',
				`const { blockingRun, updateRunsRoot } = await import(${JSON.stringify(JOURNAL)}); console.log((await blockingRun(updateRunsRoot())) ? 'seen' : 'none');`,
			],
			{ env, stdout: 'pipe', stderr: 'pipe' },
		);
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		return run.stdout.toString().trim().split('\n').at(-1) === 'seen';
	}

	test('(b) a run planted in a private dir is invisible through the seam; the control reads it', () => {
		const privateRoot = join(SCRATCH, 'private');
		mkdirSync(join(privateRoot, 'update', 'runs'), { recursive: true });
		writeFileSync(join(privateRoot, 'update', 'runs', 'planted_run.json'), '{');
		const seamDir = join(SCRATCH, 'suite_update_runs');
		expect(childSeesRun(privateRoot, seamDir)).toBe(false);
		// control: without the seam the SAME production default blocks on the planted run
		expect(childSeesRun(privateRoot, undefined)).toBe(true);
		// an EMPTY seam is unset: the production default, never '' (readdir('') = "no run")
		expect(childSeesRun(privateRoot, '')).toBe(true);
	});
});
