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
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { bunTestSummary, judgeBunTestRun } from '../../scripts/lib/bun_test_verdict.ts';
import { daemonStageEnv, runDaemonStage } from '../../scripts/lib/daemon_stage.ts';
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
): Promise<{ exitCode: number; text: string }> {
	const dir = scratchDir(label, { realpath: true });
	scratch.push(dir);
	writeFileSync(join(dir, 'case.test.ts'), body);
	// The stage's own shape: one bash line, stderr folded in, `&&` before the suite.
	const r = await $`bash -c ${`cd ${dir} && ${prelude} && bun test 2>&1`}`.quiet().nothrow();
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
		expect(bunTestSummary(text)).toEqual({ pass: 2, fail: 0 });
		expect(judgeBunTestRun(exitCode, text)).toEqual({
			ok: true,
			summary: { pass: 2, fail: 0 },
			detail: '2 pass / 0 fail',
		});
	}, 60_000);

	test('leg 2: a run with a real failing test goes red with the true tally', async () => {
		const { exitCode, text } = await runScratchSuite('verdict_red', REALLY_FAILING);
		expect(exitCode).not.toBe(0);
		const verdict = judgeBunTestRun(exitCode, text);
		expect(verdict.ok).toBe(false);
		expect(verdict.summary).toEqual({ pass: 1, fail: 1 });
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

	test('wiring: both daemon stages hand their run to the judge; no unanchored tally regex remains', () => {
		const src = readFileSync(join(import.meta.dir, '../../scripts/verify.ts'), 'utf8');
		for (const stage of ['site_builder', 'host_agent']) {
			// The stage spawns through the lib (measured below), WITH the run's scratch root.
			const start = src.indexOf(
				`runDaemonStage('publication/${stage}', daemonStageEnv(daemonRoot()))`,
			);
			expect(start, `${stage}: stage call not found`).toBeGreaterThan(0);
			const body = src.slice(start, src.indexOf('results.push', start) + 120);
			expect(body, stage).toContain('judgeBunTestRun(r.exitCode, text)');
			expect(body, stage).toContain('ok: verdict.ok');
		}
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
		expect(tallies.length).toBeGreaterThan(0); // runTestFiles' anchored pass regex: the scan sees code
		for (const t of tallies) expect(t.startsWith('^') && t.endsWith('$'), t).toBe(true);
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
