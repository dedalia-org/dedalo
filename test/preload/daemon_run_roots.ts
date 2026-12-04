/**
 * THE DAEMON PACKAGES' TEST ENV, DECLARED FOR THE ROOT SUITE.
 *
 * publication/host_agent and publication/site_builder resolve their config AT
 * IMPORT, and under NODE_ENV=test without their named env file they
 * `process.exit(1)` unless the checkout carries the package's `.test-tmp`
 * scratch tree — which only the PACKAGE's own test preload plants. Root test
 * files import their src/ (53 at the time of writing): a root `bun test` lived
 * or died by whether another tier had planted that tree first. CI 2026-12-04:
 * the unit census and the MariaDB no-contact population died mid-suite, no
 * JUnit report, at `publication_host_widget_native` → media/probe.ts → config.
 *
 * So the root suite declares each package exactly as the package's own
 * preload does (test/helpers/suite_run_root.ts): its own run root holding a
 * verbatim copy of the package's `.env.test`, the env-file variable naming it.
 * Under scripts/verify.ts the root is a subdirectory of the verify run's
 * (SUITE_RUN_ROOT_VAR, labels distinct from the package stages'); a bare run
 * makes its own and removes it after the last file. Imports nothing from src/,
 * so its position in bunfig's preload list is free (first).
 *
 * Gate: test/unit/daemon_run_roots_native.test.ts (every daemon package a root
 * test imports is listed here; each resolves its env file with no .test-tmp).
 */

import { afterAll } from 'bun:test';
import { join } from 'node:path';
import { DAEMON_PACKAGES } from '../helpers/daemon_packages.ts';
import { declareSuiteRunRoot, removeSuiteRunRoot } from '../helpers/suite_run_root.ts';

const repoRoot = join(import.meta.dir, '..', '..');

const runs = DAEMON_PACKAGES.map((entry) =>
	declareSuiteRunRoot({
		packageDir: join(repoRoot, entry.packageDir),
		envFileVar: entry.envFileVar,
		label: entry.label,
	}),
);

// Run-wide (a preload's afterAll fires once, after the last file): the roots this run made go with it.
afterAll(() => {
	for (const run of runs) removeSuiteRunRoot(run);
});
