/**
 * scripts/verify.ts's DAEMON STAGE — one isolated package's `tsc + bun test`, run with the
 * verify run's scratch root in its environment.
 *
 * WHY A LIB. verify.ts runs on import, so a gate cannot call its stages; the spawn lives here
 * and verify.ts calls it for each daemon package the change touches ({@link daemonPackages},
 * DERIVED: a hand list of two left publication/server_api/v2 without a stage, RDA-1116). The gate (test/unit/verify_bun_test_verdict.test.ts) runs THIS
 * function against a scratch package whose suite prints the variable it received — the
 * spawned environment is measured, not the spelling — and a source leg holds verify.ts to
 * calling it for the derived set with daemonStageEnv.
 *
 * The root itself is test/helpers/suite_run_root.ts's: each package's test preload reads
 * SUITE_RUN_ROOT_VAR and takes `<root>/<package>` as its own, so two verify runs in one tree
 * never share a scratch tree.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { SUITE_RUN_ROOT_VAR } from '../../test/helpers/suite_run_root.ts';
import { packageRoots } from './production_corpus.ts';
import { TEST_TIMEOUT_FLAG } from './test_flags.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/**
 * The isolated daemon packages: every locked package other than the root that carries its OWN
 * bunfig.toml — a Bun program with its own test configuration, gated by its own install + tsc +
 * suite. The site template (publication/site_builder/templates/basic) locks but has no bunfig:
 * a vite toolchain copied into generated sites, not a daemon. THE one derivation: verify.ts's
 * stages and ci_workflow_tripwire (rules 11, 11b, 15: hermetic.sh, Dependabot) read it.
 */
export function daemonPackages(): string[] {
	return packageRoots().filter(
		(root) => root !== '.' && existsSync(join(REPO_ROOT, root, 'bunfig.toml')),
	);
}

export interface DaemonStageRun {
	readonly exitCode: number;
	/** stdout + stderr, for the judge (scripts/lib/bun_test_verdict.ts). */
	readonly text: string;
}

/** The stage's environment: the caller's, with this verify run's scratch root named. */
export function daemonStageEnv(
	runRoot: string,
	base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	return { ...base, [SUITE_RUN_ROOT_VAR]: runRoot };
}

/**
 * `cd <packageDir> && bunx tsc --noEmit && bun test --timeout=…`, stderr folded in, under `env`. The
 * directory rides as a positional argument (`$1`), never spliced into the script text.
 */
export async function runDaemonStage(
	packageDir: string,
	env: Record<string, string | undefined>,
): Promise<DaemonStageRun> {
	const r =
		await $`bash -c ${'cd "$1" && bunx tsc --noEmit && bun test "$2" 2>&1'} daemon_stage ${packageDir} ${TEST_TIMEOUT_FLAG}`
			.env(env)
			.quiet()
			.nothrow();
	return { exitCode: r.exitCode, text: r.stdout.toString() + r.stderr.toString() };
}
