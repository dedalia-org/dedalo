/**
 * THE TIER JUDGES READ THE RUNNER, NOT ONLY ITS JUNIT REPORT (RCZ-257).
 *
 * WHAT IT GUARDS. The unit, parity and MariaDB ratchets compared JUnit cases with a
 * baseline. Bun's JUnit has no record for an error outside a named test: a promise that
 * rejects after its test finished prints `# Unhandled error between tests`, exits 1, and
 * leaves every testcase green — the blocking db tier said "no drift". Now every door that
 * runs a tier carries the runner's faults (scripts/lib/bun_test_verdict.ts
 * `bunRunnerFaults`) into `ParityRun.runnerFaults`, and every verdict over a run reads them.
 *
 * THE MEASURE IS AN OUTCOME: REAL runs of the three doors (`runTier`, the sharded
 * collection over a real bin's files, `mirrorIsolatedGate` in a gate of its own) over a
 * planted file with one green case and one late throw; then the CLI over that measurement.
 * The MariaDB stage's own verdict is held by suite_mariadb_target_native (its `stage`
 * plants). A door that forgets to ask the runner does not compile: `runnerFaults` is
 * required on `ParityRun`, and a parsed JUnit report alone is not one.
 * ANTI-VACUITY: the planted run is first proved to be the shape in question — its JUnit
 * holds only green cases — and a control file without the throw yields no fault.
 *
 * `runTier` refuses to run inside a tier census, so it is driven in a child process with
 * that marker removed: the planted file is outside the tree, so nothing can recurse.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	bunRunnerFaults,
	bunRunnerOutcome,
	shardOutcomeFile,
} from '../../scripts/lib/bun_test_verdict.ts';
import { type ParityRun, parseJunit } from '../../scripts/lib/parity_census.ts';
import {
	type BaselineCliIo,
	buildBaseline,
	recordNewDecision,
	runBaselineCli,
	type TierSpec,
} from '../../scripts/lib/red_baseline.ts';
import { TEST_TIMEOUT_FLAG } from '../../scripts/lib/test_flags.ts';
import { collectShardedRun } from '../../scripts/lib/tier_run.ts';
import { SHARD_PLAN_FILE, writeShardVerdict } from '../../scripts/test_shard.ts';
import { withoutAgentEnv } from '../helpers/bun_agent_env.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = join(import.meta.dir, '..', '..');
const dir = scratchDir('tier_runner_outcome', { realpath: true });
afterAll(() => removeScratchDir(dir));

/** One green case; the throw lands while the file's own afterAll is still waiting, inside no test. */
const LATE_THROW = `
import { afterAll, expect, test } from 'bun:test';
test('passes', () => { setTimeout(() => { throw new Error('zz late background failure'); }, 5); expect(1).toBe(1); });
afterAll(async () => { await Bun.sleep(100); });
`;
const CLEAN = `
import { expect, test } from 'bun:test';
test('passes', () => { expect(1).toBe(1); });
`;

interface RealRun {
	xml: string;
	exitCode: number;
	output: string;
}

/** A real `bun test` over one planted file, in a package of its own (no suite preload). */
function realRun(name: string, body: string): RealRun {
	const home = scratchDir(`tier_runner_${name}`, { realpath: true });
	try {
		writeFileSync(join(home, 'planted.test.ts'), body);
		const proc = Bun.spawnSync(
			[
				'bun',
				'test',
				TEST_TIMEOUT_FLAG,
				'--reporter=junit',
				'--reporter-outfile=out.xml',
				'./planted.test.ts',
			],
			{ cwd: home, stdout: 'pipe', stderr: 'pipe', env: withoutAgentEnv() },
		);
		return {
			xml: readFileSync(join(home, 'out.xml'), 'utf8'),
			exitCode: proc.exitCode,
			output: `${proc.stdout.toString()}\n${proc.stderr.toString()}`,
		};
	} finally {
		removeScratchDir(home);
	}
}

const late = realRun('late', LATE_THROW);
const clean = realRun('clean', CLEAN);

describe('an error outside a test is invisible to JUnit and named by the runner', () => {
	test('the planted run IS the shape: exit 1, every JUnit case green', () => {
		expect(late.exitCode).toBe(1);
		const run = parseJunit(late.xml);
		expect(run.totals).toEqual({ tests: 1, pass: 1, fail: 0, skip: 0 });
		expect(late.xml).not.toContain('zz late background failure');
	});

	test('bunRunnerFaults names it, quoting the error; the control has none', () => {
		const faults = bunRunnerFaults(bunRunnerOutcome(late.exitCode, late.output), 0);
		expect(faults.join('\n')).toContain('1 error(s) OUTSIDE a named test (exit 1)');
		expect(faults.join('\n')).toContain('zz late background failure');
		expect(clean.exitCode).toBe(0);
		expect(bunRunnerFaults(bunRunnerOutcome(clean.exitCode, clean.output), 0)).toEqual([]);
	});

	test('each other way a run can be unaccounted for is a fault of its own', () => {
		const outcome = (exitCode: number | null, fail: number, errors = 0) => ({
			exitCode,
			summary: { pass: 3, fail, errors, skip: 0 },
			unhandled: [],
		});
		expect(bunRunnerFaults(outcome(1, 2), 2)).toEqual([]); // named failures are the caller's
		expect(bunRunnerFaults(outcome(1, 2), 1).join()).toContain('1 failure(s) no test case');
		expect(bunRunnerFaults(outcome(1, 0), 0).join()).toContain('contradicts its own tally');
		expect(bunRunnerFaults(outcome(0, 2), 2).join()).toContain('contradicts its own tally');
		expect(bunRunnerFaults(outcome(null, 0), 0).join()).toContain('exit by signal');
		expect(bunRunnerFaults({ exitCode: 1, summary: null, unhandled: [] }, 0).join()).toContain(
			'no summary block',
		);
	});
});

describe('every door that runs a tier carries the faults', () => {
	test('runTier, for real: the late throw is a fault, the control has an empty list', () => {
		const planted = join(dir, 'late.test.ts');
		const control = join(dir, 'clean.test.ts');
		writeFileSync(planted, LATE_THROW);
		writeFileSync(control, CLEAN);
		const probe = join(dir, 'probe.ts');
		writeFileSync(
			probe,
			`import { runTier } from ${JSON.stringify(join(ROOT, 'scripts/lib/tier_run.ts'))};
const out = ${JSON.stringify([planted, control])}.map((file) => {
	const run = runTier([file]);
	return { totals: run.totals, faults: run.runnerFaults };
});
console.log('ZZ_PROBE ' + JSON.stringify(out));
`,
		);
		const { DEDALO_TIER_CENSUS_RUNNING: _censusMark, ...env } = withoutAgentEnv();
		const proc = Bun.spawnSync(['bun', probe], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe', env });
		const said = proc.stdout.toString();
		const line = said.split('\n').find((l) => l.startsWith('ZZ_PROBE '));
		expect(line, proc.stderr.toString().slice(-2000)).toBeDefined();
		const [lateRun, cleanRun] = JSON.parse((line ?? '').slice('ZZ_PROBE '.length)) as {
			totals: ParityRun['totals'];
			faults: string[] | null;
		}[];
		expect(lateRun?.totals.fail).toBe(0);
		expect(lateRun?.faults?.join('\n')).toContain('zz late background failure');
		expect(cleanRun).toEqual({ totals: { tests: 1, pass: 1, fail: 0, skip: 0 }, faults: [] });
	}, 120_000);

	test('a sharded run: the faulty bin is named; a bin with no outcome file is refused', () => {
		const junitDir = scratchDir('tier_runner_shard', { realpath: true });
		try {
			writeFileSync(
				join(junitDir, SHARD_PLAN_FILE),
				JSON.stringify({ bins: [1, 2].map((index) => ({ index, files: 1 })) }),
			);
			// Two bins may not report one file: the second carries another name.
			writeFileSync(join(junitDir, 'bin1.xml'), clean.xml);
			writeFileSync(
				join(junitDir, 'bin2.xml'),
				late.xml.replaceAll('planted.test.ts', 'other.test.ts'),
			);
			writeShardVerdict(junitDir, 1, false);
			const outcome = (bin: number, run: RealRun) =>
				writeFileSync(
					join(junitDir, shardOutcomeFile(bin)),
					JSON.stringify(bunRunnerOutcome(run.exitCode, run.output)),
				);
			outcome(1, clean);
			expect(() => collectShardedRun(junitDir, 1, 2)).toThrow(/bin 2 left no bin2\.runner\.json/);
			outcome(2, late);
			const run = collectShardedRun(junitDir, 1, 2);
			expect(run.totals).toEqual({ tests: 2, pass: 2, fail: 0, skip: 0 });
			expect(run.runnerFaults.length).toBeGreaterThan(0);
			for (const fault of run.runnerFaults) expect(fault).toStartWith('bin 2: ');
		} finally {
			removeScratchDir(junitDir);
		}
	});
});

describe('an isolated gate mirrors the fault beside its cases', () => {
	/** A gate that runs alone: `body` in the child, its mirror in this run. */
	const mirrored = (name: string, body: string): { exitCode: number; said: string } => {
		const gate = join(dir, `${name}.test.ts`);
		writeFileSync(
			gate,
			`import { afterAll, expect, test } from 'bun:test';
import { isIsolatedGateChild, mirrorIsolatedGate } from ${JSON.stringify(join(ROOT, 'test/helpers/isolated_gate.ts'))};
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
${body.replace(/^import .*$/m, '')}
	afterAll(() => {});
}
`,
		);
		const proc = Bun.spawnSync(['bun', 'test', TEST_TIMEOUT_FLAG, gate], {
			cwd: dir,
			stdout: 'pipe',
			stderr: 'pipe',
			env: withoutAgentEnv(),
		});
		return { exitCode: proc.exitCode, said: `${proc.stdout}\n${proc.stderr}` };
	};
	const FAULT_CASE = 'left no runner fault';

	test('a green child with a late throw is red here, quoting it; a clean child is not', () => {
		const clean = mirrored('iso_clean', CLEAN);
		expect(clean.said).toContain('1 pass');
		expect({ exit: clean.exitCode, named: clean.said.includes(FAULT_CASE) }).toEqual({
			exit: 0,
			named: false,
		});
		const late = mirrored('iso_late', LATE_THROW);
		expect(late.exitCode).not.toBe(0);
		expect(late.said).toMatch(/\(fail\) isolated gate .*iso_late\.test\.ts left no runner fault/);
		expect(late.said).toContain('zz late background failure');
	}, 120_000);

	test('beside a FAILING case the fault still has a case of its own', () => {
		const both = mirrored(
			'iso_both',
			`${LATE_THROW}\ntest('zz known red', () => { expect(1).toBe(2); });`,
		);
		expect(both.said).toContain('(fail) zz known red');
		expect(both.said).toMatch(/\(fail\) isolated gate .*iso_both\.test\.ts left no runner fault/);
	}, 120_000);
});

describe('every verdict over a run reads the faults', () => {
	const FILE = 'test/zz_runner_tier/planted.test.ts';
	const spec: TierSpec = {
		id: 'planted',
		paths: ['test/zz_runner_tier'],
		baselinePath: join(dir, 'planted.json'),
		fixCommand: 'bun run planted',
		fileFloor: 1,
		testFloor: 1,
		whyRed: 'planted',
		exactCounts: false,
	};
	const measured = (source: RealRun): ParityRun => {
		const report = parseJunit(source.xml.replaceAll('planted.test.ts', FILE));
		return {
			...report,
			runnerFaults: bunRunnerFaults(
				bunRunnerOutcome(source.exitCode, source.output),
				report.totals.fail,
			),
		};
	};
	class Exit extends Error {
		constructor(readonly code: number) {
			super(`exit ${code}`);
		}
	}
	const drive = (argv: string[], run: ParityRun) => {
		writeFileSync(spec.baselinePath, JSON.stringify(buildBaseline(spec, measured(clean))));
		const written: string[] = [];
		const said: string[] = [];
		const io: BaselineCliIo = {
			argv,
			measure: () => run,
			writeFile: (path) => void written.push(path),
			format: () => {},
			exit: (code) => {
				throw new Exit(code);
			},
			log: (line) => void said.push(line),
			error: (line) => void said.push(line),
		};
		try {
			runBaselineCli(spec, io);
		} catch (error) {
			if (error instanceof Exit) return { exit: error.code, written, said: said.join('\n') };
			throw error;
		}
		return { exit: null, written, said: said.join('\n') };
	};

	test('control: the clean run has no drift', () => {
		expect(drive(['--check'], measured(clean))).toEqual({
			exit: 0,
			written: [],
			said: 'planted_baseline: no drift',
		});
	});

	test('--check and --check --json exit 1 on the late throw, and quote it', () => {
		for (const argv of [['--check'], ['--check', '--json']]) {
			const verdict = drive(argv, measured(late));
			expect(verdict.exit, argv.join(' ')).toBe(1);
			expect(verdict.said, argv.join(' ')).toContain('zz late background failure');
		}
	});

	test('no writer freezes it: refused with and without --allow-regression, and by --record-new', () => {
		for (const argv of [[], ['--allow-regression']]) {
			const verdict = drive(argv, measured(late));
			expect(verdict.exit, argv.join(' ')).toBe(1);
			expect(verdict.written, argv.join(' ')).toEqual([]);
			expect(verdict.said).toContain('cannot be frozen');
		}
		const empty = { ...buildBaseline(spec, measured(clean)), per_file: {} };
		expect(recordNewDecision(spec, empty, [FILE], measured(clean)).kind).toBe('write');
		const refused = recordNewDecision(spec, empty, [FILE], measured(late));
		expect(refused.kind).toBe('refuse');
		if (refused.kind === 'refuse') expect(refused.message).toContain('OUTSIDE a named test');
	});
});
