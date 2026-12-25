/**
 * ONE SCRATCH ROOT PER SUITE RUN — for the isolated daemon packages
 * (publication/site_builder, publication/host_agent).
 *
 * WHY THIS EXISTS. Each package's suite took its roots from the committed
 * `.env.test`, whose relative paths resolve beside that file: every `bun test`
 * in a checkout worked in the SAME `<package>/.test-tmp/`. Two runs at once — two
 * lanes' `scripts/verify.ts` in one shared tree, a developer's run beside CI's —
 * wiped each other's roots mid-test: 40-odd unrelated failures ("unable to get
 * current working directory", "refuses to wipe … does not declare itself"), on
 * a tree where a lone run is green.
 *
 * THE SEAM IS THE ONE THE DAEMONS ALREADY HAVE: each reads a NAMED env file
 * (`DEDALO_SITE_ENV_FILE`, `DEDALO_HOST_AGENT_ENV_FILE`) and resolves relative
 * roots beside it. So a run gets a fresh directory, a verbatim copy of the
 * package's `.env.test` inside it, and that variable pointed at the copy —
 * the daemon parses the same bytes, and `./.test-tmp/…` now means a tree only
 * this run has. Nothing in either package's src/ knows.
 *
 * WHO MAKES THE DIRECTORY.
 *   - `scripts/verify.ts` makes ONE per verify run and hands each stage its own
 *     subdirectory through SUITE_RUN_ROOT_VAR; verify removes it.
 *   - A bare `bun test` (variable unset) makes its own — mkdtemp, mode 0700 —
 *     and the package preload removes it in a run-wide `afterAll`
 *     (removeSuiteRunRoot). Not `process.on('exit')`: `bun test` never emits it
 *     (measured, Bun 1.4.5). A run that is killed leaves its directory, marked with its
 *     pid (scratch_dir.ts), to the next run, which removes it.
 * An env-file variable the caller already set is left alone: that caller chose.
 *
 * `/tmp` WHEN THE OS TEMP DIR IS LONG (macOS's `/var/folders/…/T`): both suites
 * bind unix sockets below their roots and macOS caps a socket path at 104 bytes.
 *
 * Gate: test/unit/suite_run_root_native.test.ts.
 */

import { chownSync, copyFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
	markRunScratch,
	removeScratchDir,
	SCRATCH_PREFIX,
	scratchDir,
	shortTmpParent,
	sweepDeadRunScratch,
} from './scratch_dir';

/** Set by a caller that owns the run's directory (scripts/verify.ts): an absolute path. */
export const SUITE_RUN_ROOT_VAR = 'DEDALO_SUITE_RUN_ROOT';

export interface SuiteRunRoot {
	/** The directory this run's roots live in (real path). */
	readonly root: string;
	/** The env file the daemon config is pointed at, or null when the caller had already named one. */
	readonly envFile: string | null;
	/** Did this process make `root` (and so removes it at exit)? */
	readonly owned: boolean;
}

export interface SuiteRunRootOptions {
	/** The package directory holding the committed `.env.test`. */
	readonly packageDir: string;
	/** The daemon's env-file variable (its `ENV_FILE_VAR`). */
	readonly envFileVar: string;
	/** A short label: the directory name under a caller's run root, the mkdtemp label otherwise. */
	readonly label: string;
	/** The environment to read and write (default `process.env`); a gate passes its own. */
	readonly env?: Record<string, string | undefined>;
}

/**
 * A fresh private directory fit to hold a suite's roots (mkdtemp, 0700, real path) — what a bare
 * run makes for itself and what scripts/verify.ts makes once per verify run. Remove it with
 * `removeScratchDir`.
 */
export function makeRunRoot(label: string): string {
	const parent = shortTmpParent();
	sweepDeadRunScratch(`${SCRATCH_PREFIX}${label}_`, parent);
	const root = scratchDir(label, { realpath: true, parent });
	markRunScratch(root);
	// BSD gives a new directory its PARENT's group, and /tmp is root's group (wheel): a tree
	// made there is in a group this user is not a member of, where chmod silently drops the
	// setgid bit the daemons' modes carry (2750). The run's root takes this process's own
	// group, and everything made below inherits it.
	if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
		chownSync(root, process.getuid(), process.getgid());
	}
	return root;
}

/**
 * Give this suite run its own root and point the daemon's env-file variable at a
 * copy of the package's `.env.test` inside it. Call it from the package's test
 * PRELOAD — before anything imports the daemon config, which resolves at import.
 */
export function declareSuiteRunRoot(options: SuiteRunRootOptions): SuiteRunRoot {
	const env = options.env ?? process.env;
	const named = env[options.envFileVar]?.trim();
	if (named) return { root: join(named, '..'), envFile: null, owned: false };

	const given = env[SUITE_RUN_ROOT_VAR]?.trim();
	let root: string;
	let owned: boolean;
	if (given) {
		if (!given.startsWith('/'))
			throw new Error(`${SUITE_RUN_ROOT_VAR}='${given}' must be an absolute path.`);
		root = join(given, options.label);
		mkdirSync(root, { recursive: true, mode: 0o700 });
		root = realpathSync(root);
		owned = false;
	} else {
		root = makeRunRoot(`suite_${options.label}`);
		owned = true;
	}
	const envFile = join(root, '.env.test');
	copyFileSync(join(options.packageDir, '.env.test'), envFile);
	env[options.envFileVar] = envFile;
	return { root, envFile, owned };
}

/** Remove a root this process made (a caller's root is the caller's to remove). Idempotent. */
export function removeSuiteRunRoot(run: SuiteRunRoot): void {
	if (run.owned) removeScratchDir(run.root);
}
