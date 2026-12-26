/**
 * THE RUN'S OWN TEMP DIRECTORY — every folder a test makes goes with the run that made it.
 *
 * WHY. 449 test files make folders under the OS temp dir and each one's own cleanup is a
 * promise nobody measures: an `afterAll` that a failure skips, a `beforeAll` that dies, a
 * child process that leaves its own. One desk held 1 500 of them on 2026-12-24
 * (`dedalo_test_magick_spill_*`, `dedalo_upload_ep_*`, `dedalo_onto_src_*`, …), and any gate
 * written tomorrow could add its own. So the run gets ONE directory, TMPDIR names it, and it
 * is removed at the run's end whatever is still inside. A child process that is given this
 * process's environment inherits it; a KILLED run's directory carries its owner's pid and
 * the next run removes it (scratch_dir.ts).
 *
 * A gate still removes what it makes: this is what holds when it does not.
 *
 * WHERE. Under the temp dir the run was started with, or `/tmp` when that one is long: gates
 * bind unix sockets below theirs, macOS caps a socket path at 104 bytes, and its per-user
 * temp dir alone takes 49. The REAL path: on macOS tesseract's image library moves every name
 * that begins `/tmp/` to TMPDIR, so an OCR handed one finds no image. What one run shares with
 * another (the suite run lock, the sweeps) asks for `osTmpDir()`, the directory the run was
 * started with.
 *
 * ORDER (bunfig.toml). Before every preload that makes a folder; after daemon_run_roots,
 * whose roots hold the daemons' sockets and must stay one level below `/tmp`. Imports
 * nothing from src/. The two daemon packages load it too, after their own preload
 * (publication/host_agent, publication/site_builder).
 *
 * Gate: test/unit/test_tooling_socket_native.test.ts §F.
 */

import { afterAll } from 'bun:test';
import { chownSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { atRunEnd, drainRunEnd } from '../helpers/run_end.ts';
import {
	insideRunTmp,
	RUN_TMP_OS_VAR,
	RUN_TMP_VAR,
	removeRunTmp,
	runScratchDir,
	shortTmpParent,
	sweepDeadRunScratch,
} from '../helpers/scratch_dir.ts';

const RUN_TMP_PREFIX = 'ddt_';
/**
 * A child that outlives its run (a server that opens its session store late) makes the
 * directory again by path, without the owner's marker: after an hour it is nobody's.
 */
const UNOWNED_MS = 3_600_000;

// a `bun test` a gate spawned lives in the directory of the run that spawned it
if (!insideRunTmp()) {
	const parent = shortTmpParent();
	// as a process outside any run reads it (TMPDIR, TMP or TEMP): both must find one lock
	const started = tmpdir();
	sweepDeadRunScratch(RUN_TMP_PREFIX, parent, undefined, UNOWNED_MS);
	const dir = realpathSync(runScratchDir(RUN_TMP_PREFIX, parent));
	// BSD gives a new directory its parent's group (/tmp: wheel): see suite_run_root.ts
	if (process.getuid !== undefined && process.getgid !== undefined) {
		chownSync(dir, process.getuid(), process.getgid());
	}
	process.env[RUN_TMP_OS_VAR] = started;
	process.env[RUN_TMP_VAR] = dir;
	process.env.TMPDIR = dir;
	atRunEnd('the run’s temp directory', () => removeRunTmp(dir), 'last');
	// a preload's afterAll fires once, after the last file
	afterAll(drainRunEnd);
}
