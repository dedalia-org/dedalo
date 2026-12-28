/**
 * TWO RUNS OF A DAEMON SUITE NEVER SHARE A SCRATCH ROOT.
 *
 * WHAT IT GUARDS. publication/site_builder and publication/host_agent took their
 * roots from the committed `.env.test`, i.e. ONE `<package>/.test-tmp/` per
 * checkout. Two `bun test` at once in one tree — two lanes' scripts/verify.ts —
 * wiped each other's roots mid-test: ~40 unrelated failures on a tree where a
 * lone run is green (measured 2026-11-30, twice). Each run now gets its own
 * directory (test/helpers/suite_run_root.ts, set up by each package's
 * tests/preload.ts): verify hands one down, a bare `bun test` makes its own.
 *
 * THE MEASURE IS AN OUTCOME: a REAL concurrent pair of each package's suite
 * (the files that reset the instance, the ones that used to collide) is run
 * with no variable set; each process prints where its roots are; the two
 * directories must differ, sit outside the package, be gone afterwards, and
 * both runs must be green — judged on bun's summary block, since a partial
 * host_agent run exits 1 on its per-file coverage threshold by design.
 *
 * ANTI-VACUITY: each run must print exactly one root line and run a floor of
 * tests; a preload that stopped running prints nothing and is red here.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { bunTestSummary } from '../../scripts/lib/bun_test_verdict.ts';
import { TEST_TIMEOUT_FLAG } from '../../scripts/lib/test_flags.ts';
import {
	RUN_SCRATCH_MARKER,
	removeScratchDir,
	runScratchOwner,
	scratchDir,
} from '../helpers/scratch_dir.ts';
import {
	declareSuiteRunRoot,
	makeRunRoot,
	removeSuiteRunRoot,
	SUITE_RUN_ROOT_VAR,
} from '../helpers/suite_run_root.ts';

const REPO = resolve(import.meta.dir, '..', '..');

interface Package {
	readonly name: string;
	readonly envFileVar: string;
	/** Files that reset the instance (the ones two runs fought over), plus the one that prints the root. */
	readonly files: readonly string[];
	readonly floor: number;
}

const PACKAGES: readonly Package[] = [
	{
		name: 'site_builder',
		envFileVar: 'DEDALO_SITE_ENV_FILE',
		files: [
			'tests/suite_run_root.test.ts',
			'tests/fixture_guard.test.ts',
			'tests/sites.test.ts',
			'tests/webspace.test.ts',
			'tests/promote.test.ts',
			'tests/delete_site_reservation.test.ts',
		],
		floor: 20,
	},
	{
		name: 'host_agent',
		envFileVar: 'DEDALO_HOST_AGENT_ENV_FILE',
		files: [
			'tests/fixture_instance.test.ts',
			'tests/status.test.ts',
			'tests/audit.test.ts',
			'tests/release_install.test.ts',
			'tests/media_repair.test.ts',
			'tests/index_process.test.ts',
		],
		floor: 20,
	},
];

/** The environment of a bare run: nothing that names a root or an env file. */
function bareEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (key === SUITE_RUN_ROOT_VAR || PACKAGES.some((pkg) => pkg.envFileVar === key)) continue;
		env[key] = value;
	}
	return { ...env, ...extra };
}

interface Run {
	readonly roots: string[];
	readonly pass: number;
	readonly fail: number;
	readonly output: string;
}

async function runSuite(pkg: Package, env: Record<string, string>): Promise<Run> {
	const child = Bun.spawn([process.execPath, 'test', TEST_TIMEOUT_FLAG, ...pkg.files], {
		cwd: join(REPO, 'publication', pkg.name),
		env,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [out, err] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	await child.exited;
	const output = out + err;
	const summary = bunTestSummary(output);
	return {
		roots: [...output.matchAll(/^SUITE_RUN_ROOT=(.+)$/gm)].map((m) => m[1] as string),
		pass: summary?.pass ?? -1,
		fail: summary?.fail ?? -1,
		output,
	};
}

const tail = (run: Run): string => run.output.split('\n').slice(-25).join('\n');

describe('a daemon suite run has a scratch root of its own', () => {
	for (const pkg of PACKAGES) {
		test(`${pkg.name}: a real concurrent pair of bare runs works in two different roots, and both stay green`, async () => {
			const [a, b] = await Promise.all([runSuite(pkg, bareEnv()), runSuite(pkg, bareEnv())]);
			for (const run of [a, b]) {
				expect(run.roots.length, tail(run)).toBe(1);
				expect(run.fail, tail(run)).toBe(0);
				expect(run.pass, tail(run)).toBeGreaterThanOrEqual(pkg.floor);
			}
			const [rootA, rootB] = [a.roots[0] as string, b.roots[0] as string];
			expect(rootA).not.toBe(rootB);
			for (const root of [rootA, rootB]) {
				// Not the package's own tree (the root every run used to share), and removed with its run.
				expect(root.startsWith(`${join(REPO, 'publication', pkg.name)}/`), root).toBe(false);
				expect(existsSync(root), `${root} was left behind`).toBe(false);
			}
		}, 240_000);

		test(`${pkg.name}: a caller's run root (scripts/verify.ts) is used — its own subdirectory, left to the caller`, async () => {
			const given = makeRunRoot('suite_run_root_gate');
			try {
				const run = await runSuite(
					{ ...pkg, files: pkg.files.slice(0, 2) },
					bareEnv({ [SUITE_RUN_ROOT_VAR]: given }),
				);
				expect(run.fail, tail(run)).toBe(0);
				expect(run.roots).toEqual([join(given, pkg.name)]);
				// The caller's to remove: the suite's own cleanup leaves it.
				expect(existsSync(join(given, pkg.name, '.env.test'))).toBe(true);
			} finally {
				removeScratchDir(given);
			}
		}, 120_000);
	}
});

describe('declareSuiteRunRoot — the helper both preloads call', () => {
	function fakePackage(): string {
		const dir = scratchDir('suite_run_root_pkg', { realpath: true });
		writeFileSync(join(dir, '.env.test'), 'INSTANCE=test\nSTATE_ROOT=./.test-tmp/state\n');
		return dir;
	}

	test('two calls with nothing set: two private directories, each holding a verbatim copy, each env pointed at its own', () => {
		const packageDir = fakePackage();
		const runs = [0, 1].map(() => {
			const env: Record<string, string | undefined> = {};
			return {
				env,
				run: declareSuiteRunRoot({ packageDir, envFileVar: 'X_ENV_FILE', label: 'gate', env }),
			};
		});
		try {
			expect(runs[0]?.run.root).not.toBe(runs[1]?.run.root);
			for (const { env, run } of runs) {
				expect(run.owned).toBe(true);
				expect(statSync(run.root).mode & 0o777).toBe(0o700);
				// This process's own group: a tree in root's group silently loses setgid on chmod.
				expect(statSync(run.root).gid).toBe(process.getgid?.() as number);
				expect(run.envFile).toBe(join(run.root, '.env.test'));
				expect(env.X_ENV_FILE).toBe(run.envFile as string);
				expect(readFileSync(run.envFile as string, 'utf8')).toBe(
					readFileSync(join(packageDir, '.env.test'), 'utf8'),
				);
				expect(run.root.startsWith(`${packageDir}/`)).toBe(false);
			}
		} finally {
			for (const { run } of runs) removeSuiteRunRoot(run);
			removeScratchDir(packageDir);
		}
		for (const { run } of runs) expect(existsSync(run.root)).toBe(false);
	});

	test("a caller's root is used as given and never removed; an env file the caller named is left alone", () => {
		const packageDir = fakePackage();
		const given = scratchDir('suite_run_root_given', { realpath: true });
		try {
			const env: Record<string, string | undefined> = { [SUITE_RUN_ROOT_VAR]: given };
			const run = declareSuiteRunRoot({ packageDir, envFileVar: 'X_ENV_FILE', label: 'pkg', env });
			expect([run.root, run.owned, env.X_ENV_FILE]).toEqual([
				join(given, 'pkg'),
				false,
				join(given, 'pkg', '.env.test'),
			]);
			removeSuiteRunRoot(run);
			expect(existsSync(run.root)).toBe(true);

			const named: Record<string, string | undefined> = {
				X_ENV_FILE: '/etc/somewhere/agent.env',
				[SUITE_RUN_ROOT_VAR]: given,
			};
			const kept = declareSuiteRunRoot({
				packageDir,
				envFileVar: 'X_ENV_FILE',
				label: 'other',
				env: named,
			});
			expect([kept.envFile, kept.owned, kept.root, named.X_ENV_FILE]).toEqual([
				null,
				false,
				dirname('/etc/somewhere/agent.env'),
				'/etc/somewhere/agent.env',
			]);
			expect(existsSync(join(given, 'other'))).toBe(false);

			expect(() =>
				declareSuiteRunRoot({
					packageDir,
					envFileVar: 'X_ENV_FILE',
					label: 'x',
					env: { [SUITE_RUN_ROOT_VAR]: 'relative/root' },
				}),
			).toThrow(/absolute/);
		} finally {
			removeScratchDir(given);
			removeScratchDir(packageDir);
		}
	});
});

test('the directory of a KILLED run is removed by the next one of its kind; a live run keeps its own', () => {
	const gone = Bun.spawnSync(['true']).pid;
	const killed = makeRunRoot('suite_killed_gate');
	const live = makeRunRoot('suite_killed_gate');
	const other = makeRunRoot('suite_killed_other');
	try {
		expect(runScratchOwner(live)).toBe(process.pid);
		for (const root of [killed, other]) {
			writeFileSync(join(root, RUN_SCRATCH_MARKER), JSON.stringify({ pid: gone }));
		}
		removeScratchDir(makeRunRoot('suite_killed_gate'));
		expect([killed, live, other].map((root) => existsSync(root))).toEqual([false, true, true]);
	} finally {
		for (const root of [killed, live, other]) removeScratchDir(root);
	}
});
