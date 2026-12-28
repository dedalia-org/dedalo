/**
 * scripts/verify.ts DAEMON STAGES — the verdict is the runner's, never the log's.
 *
 * WHAT IT GUARDS. The site_builder / host_agent stages judged a run with an
 * unanchored `/(\d+) fail/` over the whole output; host_agent's reload-refusal
 * cases print `reloading apache2 failed`, which that regex reads as "2 fail", so
 * a clean run reported VERIFY RED. The one judge is now
 * scripts/lib/bun_test_verdict.ts (exit code + bun's summary block).
 *
 * THE MEASURE IS AN OUTCOME: real `bun test` runs in a scratch package, their
 * real exit code and output handed to the judge —
 *   leg 1: every test passes and the log says `reloading apache2 failed` → GREEN;
 *   leg 2: one test really fails → RED, with the true tally;
 *   leg 3: the command dies before bun runs (what a tsc error is) → RED.
 * ANTI-VACUITY: leg 1 first proves the hostile line IS in the output and that
 * the retired regex DOES misread it — if bun stops echoing test stdout, or the
 * line stops being hostile, the leg is red rather than trivially green.
 *
 * WIRING (a source leg, and only that): verify.ts cannot be imported (it runs on
 * import), so its two stage sites are read — each must hand its run to the
 * judge, and no unanchored tally regex may remain in the file.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import {
	bunSkippedNames,
	bunTestFailedNames,
	bunTestFailures,
	bunTestSummary,
	FROZEN_BASELINES,
	frozenFailuresFrom,
	judgeBunTestRun,
	judgeBunTestRunWithFrozen,
} from '../../scripts/lib/bun_test_verdict.ts';
import { daemonPackages, daemonStageEnv, runDaemonStage } from '../../scripts/lib/daemon_stage.ts';
import { withoutAgentEnv } from '../helpers/bun_agent_env.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';
import { SUITE_RUN_ROOT_VAR } from '../helpers/suite_run_root.ts';

const HOSTILE_LINES = ['reloading apache2 failed', 'ffmpeg pass 1 failed', ' 7 fail', '3 fail'];

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) removeScratchDir(dir);
});

/** A scratch package holding one test file; returns the stage's (exitCode, text). */
async function runScratchSuite(
	label: string,
	body: string,
	prelude = 'true',
	extraFiles: Readonly<Record<string, string>> = {},
): Promise<{ exitCode: number; text: string }> {
	const dir = scratchDir(label, { realpath: true });
	scratch.push(dir);
	writeFileSync(join(dir, 'case.test.ts'), body);
	for (const [name, text] of Object.entries(extraFiles)) writeFileSync(join(dir, name), text);
	// The stage's own shape: one bash line, stderr folded in, `&&` before the suite.
	const r = await $`bash -c ${`cd ${dir} && ${prelude} && bun test 2>&1`}`
		.env(withoutAgentEnv())
		.quiet()
		.nothrow();
	return { exitCode: r.exitCode, text: r.stdout.toString() + r.stderr.toString() };
}

const PASSING_BUT_LOUD = `
import { expect, test } from 'bun:test';
test('reload refusal is reported', () => {
${HOSTILE_LINES.map((l) => `\tconsole.log(${JSON.stringify(l)});`).join('\n')}
	expect(1).toBe(1);
});
test('second', () => { expect(2).toBe(2); });
`;

const REALLY_FAILING = `
import { expect, test } from 'bun:test';
test('holds', () => { expect(1).toBe(1); });
test('breaks', () => { expect(1).toBe(2); });
`;

describe('verify.ts daemon stages — judged on the runner, not on a log line', () => {
	test('leg 1: a passing run that logs "reloading apache2 failed" stays green', async () => {
		const { exitCode, text } = await runScratchSuite('verdict_green', PASSING_BUT_LOUD);
		// Anti-vacuity: the hostile lines reached the output, and the retired
		// regex misreads them (it said "2 fail" for apache2).
		for (const line of HOSTILE_LINES) expect(text).toContain(line);
		expect(text.match(/(\d+) fail/)?.[1]).not.toBe('0');

		expect(exitCode).toBe(0);
		expect(bunTestSummary(text)).toEqual({ pass: 2, fail: 0, errors: 0, skip: 0 });
		expect(judgeBunTestRun(exitCode, text)).toEqual({
			ok: true,
			summary: { pass: 2, fail: 0, errors: 0, skip: 0 },
			detail: '2 pass / 0 fail',
		});
	}, 60_000);

	test('leg 2: a run with a real failing test goes red with the true tally', async () => {
		const { exitCode, text } = await runScratchSuite('verdict_red', REALLY_FAILING);
		expect(exitCode).not.toBe(0);
		const verdict = judgeBunTestRun(exitCode, text);
		expect(verdict.ok).toBe(false);
		expect(verdict.summary).toEqual({ pass: 1, fail: 1, errors: 0, skip: 0 });
		expect(verdict.detail).toBe('1 pass / 1 fail');
		// The summary is a witness of its own: a failing tally under a (forged) exit 0 is red.
		expect(judgeBunTestRun(0, text).ok).toBe(false);
	}, 60_000);

	test('leg 3: the command dying before the suite (a tsc error) is red — no summary, no amnesty', async () => {
		const { exitCode, text } = await runScratchSuite('verdict_dead', PASSING_BUT_LOUD, 'false');
		expect(exitCode).not.toBe(0);
		expect(judgeBunTestRun(exitCode, text).ok).toBe(false);
		// And each witness alone is not enough.
		const green = await runScratchSuite('verdict_green2', PASSING_BUT_LOUD);
		expect(judgeBunTestRun(1, green.text).ok).toBe(false); // green summary, red exit
		expect(judgeBunTestRun(0, 'reloading apache2 failed\n').ok).toBe(false); // exit 0, no summary
		expect(judgeBunTestRun(0, ' 5 pass\n 0 fail').ok).toBe(false);
		// The block is CONTIGUOUS with bun's closing line: tally-shaped log text above it is not read.
		expect(
			bunTestSummary(' 5 pass\n 0 fail\nsome log line\nRan 5 tests across 1 file. [1.00ms]\n'),
		).toBeNull();
	}, 60_000);

	test('leg 4: cases that did not run are counted and named, and a run of nothing but skips is red (RDA-1276)', async () => {
		const skips =
			"import { expect, test } from 'bun:test';\ntest.skip('needs docker', () => {});\n";
		const all = await runScratchSuite('verdict_all_skipped', skips);
		expect(all.exitCode).toBe(0);
		for (const judged of [
			judgeBunTestRun(all.exitCode, all.text),
			judgeBunTestRunWithFrozen(all.exitCode, all.text, undefined),
		]) {
			expect(judged.ok).toBe(false);
			expect(judged.detail).toBe('0 pass / 0 fail / 1 SKIPPED — no case ran');
		}
		const some = await runScratchSuite(
			'verdict_some_skipped',
			`${skips}test('runs', () => { expect(1).toBe(1); });\n`,
		);
		for (const judged of [
			judgeBunTestRun(some.exitCode, some.text),
			judgeBunTestRunWithFrozen(some.exitCode, some.text, undefined),
		]) {
			expect(judged.ok).toBe(true);
			expect(judged.detail).toBe('1 pass / 0 fail / 1 SKIPPED');
		}
		expect(bunSkippedNames(some.text)).toEqual(['needs docker']);
	}, 60_000);

	test('wiring: every daemon stage hands their run to the judge; no unanchored tally regex remains', () => {
		const src = readFileSync(join(import.meta.dir, '../../scripts/verify.ts'), 'utf8');
		// The stages are the DERIVED set, publication/server_api/v2 included (RDA-1116), each
		// spawned through the lib (measured below), WITH the run's scratch root.
		expect(daemonPackages()).toEqual([
			'publication/host_agent',
			'publication/server_api/v2',
			'publication/site_builder',
		]);
		const start = src.indexOf('for (const pkg of daemonPackages()');
		expect(start, 'the derived daemon stages are not in verify.ts').toBeGreaterThan(0);
		const body = src.slice(start, src.indexOf('\n	}\n', start));
		expect(body).toContain('runDaemonStage(pkg, daemonStageEnv(daemonRoot()))');
		expect(body).toContain('judgeBunTestRun(r.exitCode, r.text)');
		expect(body).toContain('ok: verdict.ok');
		// … and the neighbour stage is told of them, or it calls their files uncovered
		expect(src).toContain('neighbourTests(changed, daemonPackages())');
		// No daemon stage spawns on its own any more (one would carry no run root).
		expect(src).not.toMatch(/\$`bash -c "cd publication\//);
		// In CODE (comment lines dropped), a `(\d+) pass|fail` regex literal must be
		// line-anchored (`^…$`) — the summary shape, not a substring of the log.
		const code = src
			.split('\n')
			.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
			.join('\n');
		const tallies = [...code.matchAll(/\/([^/\n]*\(\\d\+\) (?:pass|fail)[^/\n]*)\/[a-z]*/g)].map(
			(m) => m[1] ?? '',
		);
		for (const t of tallies) expect(t.startsWith('^') && t.endsWith('$'), t).toBe(true);
		// Anti-vacuity: the scan itself sees a tally literal — an anchored and an unanchored
		// one planted in code text (verify.ts may legitimately hold none: runTestFiles hands
		// its run to the judge since RCY-366).
		const planted = 'const a = /^ (\\d+) pass$/;\nconst b = text.match(/(\\d+) fail/);';
		const seen = [...planted.matchAll(/\/([^/\n]*\(\\d\+\) (?:pass|fail)[^/\n]*)\/[a-z]*/g)].map(
			(m) => m[1] ?? '',
		);
		expect(seen).toEqual(['^ (\\d+) pass$', '(\\d+) fail']);
	});
	/**
	 * THE RUN ROOT REACHES THE SUITE (scripts/lib/daemon_stage.ts). The stage the verify run
	 * spawns is run here for real — `cd <pkg> && bunx tsc --noEmit && bun test` — against a
	 * scratch package (a local no-op `tsc`, so bunx needs no network) whose suite prints the
	 * variable it RECEIVED: the spawned environment is what is asserted. Control: the same
	 * stage without daemonStageEnv carries no root (an ambient one is stripped first).
	 */
	test('the daemon stage hands the suite this verify run’s root (DEDALO_SUITE_RUN_ROOT), measured in the spawned process', async () => {
		const pkg = scratchDir('verify_daemon_stage', { realpath: true });
		scratch.push(pkg);
		mkdirSync(join(pkg, 'node_modules', '.bin'), { recursive: true });
		writeFileSync(join(pkg, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n');
		chmodSync(join(pkg, 'node_modules', '.bin', 'tsc'), 0o755);
		writeFileSync(
			join(pkg, 'env.test.ts'),
			`import { expect, test } from 'bun:test';\ntest('env', () => { console.log('SEEN_ROOT=' + (process.env.${SUITE_RUN_ROOT_VAR} ?? '(unset)')); expect(1).toBe(1); });\n`,
		);
		const base = Object.fromEntries(
			Object.entries(process.env).filter(([key]) => key !== SUITE_RUN_ROOT_VAR),
		);
		const root = '/verify/run/root-under-test';
		const seen = (text: string) => [...text.matchAll(/^SEEN_ROOT=(.*)$/gm)].map((m) => m[1]);

		const run = await runDaemonStage(pkg, daemonStageEnv(root, base));
		expect(judgeBunTestRun(run.exitCode, run.text).ok, run.text).toBe(true);
		expect(seen(run.text)).toEqual([root]);

		const control = await runDaemonStage(pkg, base);
		expect(judgeBunTestRun(control.exitCode, control.text).ok, control.text).toBe(true);
		expect(seen(control.text)).toEqual(['(unset)']);
	}, 60_000);
});

/**
 * RCY-366 — the neighbour stage's FROZEN-baseline amnesty forgives named frozen failures
 * and nothing else. Real `bun test` runs: one frozen red beside (a) nothing, (b) a file that
 * crashes at load, (c) an unfrozen red.
 */
const ONE_FROZEN_RED = `
import { expect, test } from 'bun:test';
test('frozen parity red', () => { expect(1).toBe(2); });
test('holds', () => { expect(1).toBe(1); });
`;
const LOAD_CRASH = `
import { test } from 'bun:test';
throw new Error('load crash outside any test');
test('never registered', () => {});
`;
/** Keyed by FILE (P3-15): the scratch suite's own file, as bun's header names it. */
const FROZEN: ReadonlyMap<string, readonly string[]> = new Map([
	['case.test.ts', ['frozen parity red']],
]);

describe('verify.ts neighbour stage — a frozen red forgives only itself (RCY-366)', () => {
	test('control: a run whose ONLY failure is frozen stays green', async () => {
		const { exitCode, text } = await runScratchSuite('frozen_only', ONE_FROZEN_RED);
		expect(exitCode).not.toBe(0);
		const verdict = judgeBunTestRunWithFrozen(exitCode, text, FROZEN);
		expect(verdict.ok).toBe(true);
		expect(verdict.frozenSeen).toBe(1);
	}, 60_000);

	test('a load crash beside one frozen red is RED (bun: one (fail) line, 2 fail, 1 error)', async () => {
		const { exitCode, text } = await runScratchSuite('frozen_plus_crash', ONE_FROZEN_RED, 'true', {
			'crash.test.ts': LOAD_CRASH,
		});
		expect(exitCode).not.toBe(0);
		const verdict = judgeBunTestRunWithFrozen(exitCode, text, FROZEN);
		expect(verdict.ok).toBe(false);
		expect(verdict.summary?.errors ?? 0).toBeGreaterThan(0);
		// The pre-fix disjunction, kept here as the mutant the gate must out-vote:
		// `exit === 0 || (named fails > 0 && every named fail frozen)` called this green.
		const names = text.split('\n').filter((l) => l.startsWith('(fail)'));
		expect(names.length).toBeGreaterThan(0);
		expect(names.every((l) => l.includes('frozen parity red'))).toBe(true);
	}, 60_000);

	test('an unfrozen red beside a frozen one is RED; no baseline forgives nothing', async () => {
		const { exitCode, text } = await runScratchSuite(
			'frozen_plus_red',
			`${ONE_FROZEN_RED}\ntest('new red', () => { expect(3).toBe(4); });\n`,
		);
		expect(judgeBunTestRunWithFrozen(exitCode, text, FROZEN).ok).toBe(false);
		expect(judgeBunTestRunWithFrozen(exitCode, text, FROZEN).unfrozen).toEqual([
			'case.test.ts > new red',
		]);
		const solo = await runScratchSuite('frozen_no_baseline', ONE_FROZEN_RED);
		expect(judgeBunTestRunWithFrozen(solo.exitCode, solo.text, undefined).ok).toBe(false);
	}, 60_000);

	/**
	 * RCZ-224 — THE SHAPE VERIFY ACTUALLY RUNS. Past 20 cases bun repeats every failure under
	 * a `N tests failed:` recap. Counted, the repeats broke the fail-count equality and the
	 * amnesty was dead for every real neighbour list. The scratch runs above are too small to
	 * have a recap, so these legs first PROVE it is printed.
	 */
	const MANY_PASSING = `
import { expect, test } from 'bun:test';
for (let i = 0; i < 25; i++) test('passes ' + i, () => { expect(i).toBe(i); });
`;
	const failLines = (text: string) =>
		Bun.stripANSI(text)
			.split('\n')
			.filter((l) => l.startsWith('(fail)'));

	test('two files, one frozen red, a recap: GREEN; the recap lines are not failures', async () => {
		const { exitCode, text } = await runScratchSuite('frozen_recap', ONE_FROZEN_RED, 'true', {
			'many.test.ts': MANY_PASSING,
		});
		expect(exitCode).not.toBe(0);
		expect(text).toMatch(/^\s*1 tests? failed:/m);
		expect(failLines(text).length).toBe(2); // the failure and its repeat
		expect(bunTestFailedNames(text)).toEqual(['frozen parity red']);
		const verdict = judgeBunTestRunWithFrozen(exitCode, text, FROZEN);
		expect(verdict.ok, verdict.detail).toBe(true);
		expect(verdict.frozenSeen).toBe(1);
		// The same run with no baseline, and with the recap's count no longer matching, is red.
		expect(judgeBunTestRunWithFrozen(exitCode, text, undefined).ok).toBe(false);
	}, 60_000);

	test('the same failing name in two files is two failures, recap or not', async () => {
		const { exitCode, text } = await runScratchSuite('frozen_twins', ONE_FROZEN_RED, 'true', {
			'twin.test.ts': ONE_FROZEN_RED,
			'many.test.ts': MANY_PASSING,
		});
		expect(failLines(text).length).toBe(4);
		expect(bunTestFailedNames(text)).toEqual(['frozen parity red', 'frozen parity red']);
		// P3-15: the name is frozen for case.test.ts ONLY — the twin's identical failure is
		// a new red, not absorbed by a name match across files.
		const caseOnly = judgeBunTestRunWithFrozen(exitCode, text, FROZEN);
		expect(caseOnly.ok).toBe(false);
		expect(caseOnly.unfrozen).toEqual(['twin.test.ts > frozen parity red']);
		expect(caseOnly.frozenPerFile).toEqual({ 'case.test.ts': 1 });
		const both = new Map([...FROZEN, ['twin.test.ts', ['frozen parity red']]]);
		const verdict = judgeBunTestRunWithFrozen(exitCode, text, both);
		expect(verdict.ok, verdict.detail).toBe(true);
		expect(verdict.frozenPerFile).toEqual({ 'case.test.ts': 1, 'twin.test.ts': 1 });
	}, 60_000);

	test('a name listed ONCE forgives one failure of it, not two in the same file (P3-15)', async () => {
		const { exitCode, text } = await runScratchSuite(
			'frozen_counted',
			`${ONE_FROZEN_RED}\ntest('frozen parity red', () => { expect(5).toBe(6); });\n`,
		);
		expect(bunTestFailedNames(text)).toEqual(['frozen parity red', 'frozen parity red']);
		const verdict = judgeBunTestRunWithFrozen(exitCode, text, FROZEN);
		expect(verdict.ok).toBe(false);
		expect(verdict.frozenPerFile).toEqual({ 'case.test.ts': 1 });
		expect(verdict.unfrozen).toEqual(['case.test.ts > frozen parity red']);
	}, 60_000);

	test('a failure printed before any file header is never forgiven', () => {
		const text = [
			'(fail) frozen parity red [1.00ms]',
			'',
			' 0 pass',
			' 1 fail',
			'Ran 1 test across 1 file. [1.00ms]',
		].join('\n');
		expect(judgeBunTestRunWithFrozen(1, text, FROZEN).unfrozen).toEqual(['frozen parity red']);
	});

	test('a GitHub Actions group header attributes like the plain one', () => {
		const text = [
			'::group::case.test.ts:',
			'(fail) frozen parity red [1.00ms]',
			'',
			' 0 pass',
			' 1 fail',
			'Ran 1 test across 1 file. [1.00ms]',
		].join('\n');
		expect(judgeBunTestRunWithFrozen(1, text, FROZEN).ok).toBe(true);
	});

	test('an unfrozen red and a load crash stay RED under a recap', async () => {
		const red = await runScratchSuite('recap_red', ONE_FROZEN_RED, 'true', {
			'many.test.ts': `${MANY_PASSING}\ntest('new red', () => { expect(3).toBe(4); });\n`,
		});
		expect(red.text).toMatch(/^\s*2 tests? failed:/m);
		const verdict = judgeBunTestRunWithFrozen(red.exitCode, red.text, FROZEN);
		expect(verdict.ok).toBe(false);
		expect(verdict.unfrozen).toEqual(['many.test.ts > new red']);
		const crash = await runScratchSuite('recap_crash', ONE_FROZEN_RED, 'true', {
			'many.test.ts': MANY_PASSING,
			'crash.test.ts': LOAD_CRASH,
		});
		expect(judgeBunTestRunWithFrozen(crash.exitCode, crash.text, FROZEN).ok).toBe(false);
	}, 60_000);

	test('a header-shaped line a test printed cuts nothing', () => {
		const text = [
			'3 tests failed:',
			'(fail) real one [1.00ms]',
			'',
			' 1 pass',
			' 1 fail',
			'Ran 2 tests across 1 file. [1.00ms]',
		].join('\n');
		expect(bunTestFailedNames(text)).toEqual(['real one']);
	});

	test('the COMMITTED baselines key every file the way the bun header names it (repo-relative, no ./)', () => {
		const frozen = frozenFailuresFrom(FROZEN_BASELINES, join(import.meta.dir, '../..'));
		expect(frozen.size).toBeGreaterThan(0);
		for (const [file, names] of frozen) {
			expect(file).not.toMatch(/^\.\/|^\//);
			expect(existsSync(join(import.meta.dir, '../..', file)), file).toBe(true);
			const parsed = bunTestFailures(`${file}:\n(fail) ${names[0]} [1.00ms]\n`);
			expect(parsed).toEqual([{ file, name: names[0] as string }]);
		}
	});

	test('a corrupt baseline is refused, never read as "nothing to forgive" (P3-17)', () => {
		const dir = scratchDir('frozen_corrupt', { realpath: true });
		scratch.push(dir);
		writeFileSync(join(dir, 'red.json'), '{"files": {"a.test.ts": ["x"]');
		expect(() => frozenFailuresFrom(['red.json'], dir)).toThrow(/CORRUPT/);
		expect(frozenFailuresFrom(['absent.json'], dir).size).toBe(0);
	});

	test('a REAL run over ./test/sub/x.test.ts is forgiven under the key the baselines use', async () => {
		const dir = scratchDir('frozen_nested', { realpath: true });
		scratch.push(dir);
		mkdirSync(join(dir, 'test', 'sub'), { recursive: true });
		writeFileSync(join(dir, 'test', 'sub', 'x.test.ts'), ONE_FROZEN_RED);
		const r = await $`bash -c ${`cd ${dir} && bun test ./test/sub/x.test.ts 2>&1`}`
			.env(withoutAgentEnv())
			.quiet()
			.nothrow();
		const text = r.stdout.toString() + r.stderr.toString();
		expect(r.exitCode).not.toBe(0);
		const forgiven = new Map([['test/sub/x.test.ts', ['frozen parity red']]]);
		const verdict = judgeBunTestRunWithFrozen(r.exitCode, text, forgiven);
		expect(verdict.frozenPerFile).toEqual({ 'test/sub/x.test.ts': 1 });
		expect(verdict.ok).toBe(true);
	}, 60_000);

	test('wiring: runTestFiles judges through judgeBunTestRunWithFrozen, never an exit-code override', () => {
		const src = readFileSync(join(import.meta.dir, '../../scripts/verify.ts'), 'utf8');
		const start = src.indexOf('async function runTestFiles(');
		const body = src.slice(start, src.indexOf('\n}\n', start));
		expect(body).toContain('judgeBunTestRunWithFrozen(');
		expect(body).not.toMatch(/exitCode === 0 \|\|/);
	});
});
