/**
 * THE DISPOSITION DOORS (src/core/errors/swallow.ts, engineering/CONVENTIONS.md §1) — what
 * `reportDegraded` and `ignoreRejection` actually DO, measured: a degraded event is counted
 * and logged once with its error; an ignored rejection is counted and never escapes as an
 * unhandled rejection. catch_disposition_census proves the doors are recognised; this
 * proves they are not silent.
 */

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { ignoreRejection, reportDegraded } from '../../src/core/errors/swallow.ts';
import { engineTreeFiles } from '../helpers/door_census.ts';

function counter(name: string): number {
	return getCounters()[name] ?? 0;
}

describe('reportDegraded', () => {
	const warn = spyOn(console, 'warn').mockImplementation(() => {});
	afterEach(() => warn.mockClear());
	afterAll(() => warn.mockRestore());

	test('counts the event under its subsystem and logs one line with the error', () => {
		const total = counter('degraded_total');
		const own = counter('degraded_rag_enqueue_retry');
		const error = new Error('the vector store is down');
		reportDegraded('rag', 'enqueue.retry', error);
		expect(counter('degraded_total')).toBe(total + 1);
		expect(counter('degraded_rag_enqueue_retry')).toBe(own + 1);
		expect(warn).toHaveBeenCalledTimes(1);
		// the error rides beside the line as escaped text (P3-3): its stack, no line break
		const [line, shown] = warn.mock.calls[0] as unknown[];
		expect(line).toBe('[rag] degraded what=enqueue.retry');
		expect(shown).toStartWith('Error: the vector store is down\\n');
		expect(shown).toContain('error_swallow_doors.test.ts');
		expect(shown).not.toContain('\n');
	});

	test('a tag outside the grammar is still reported, under a name that says so', () => {
		const invalid = counter('degraded_invalid_tag_invalid_tag');
		reportDegraded('RAG\nforged', 'x y', new Error('e'));
		expect(counter('degraded_invalid_tag_invalid_tag')).toBe(invalid + 1);
		expect(warn.mock.calls[0]?.[0]).toBe('[invalid_tag] degraded what=invalid_tag');
	});

	test('a tag carrying coordinates (digits, an over-long label) mints no counter of its own', () => {
		const invalid = counter('degraded_rag_invalid_tag');
		reportDegraded('rag', 'enqueue:test3', new Error('e'));
		reportDegraded('rag', 'job_4821', new Error('e'));
		reportDegraded('rag', 'x'.repeat(49), new Error('e'));
		expect(counter('degraded_rag_invalid_tag')).toBe(invalid + 3);
		expect(getCounters()).not.toHaveProperty('degraded_rag_enqueue_test3');
	});

	// RDA-1444: a caller's fixed tag the grammar refuses is logged and counted as 'invalid_tag'
	test('every literal tag the engine reports under is one the grammar takes', () => {
		const calls = engineTreeFiles().flatMap(({ file, source }) =>
			[...source.matchAll(/\breportDegraded\(\s*'([^']*)',\s*'([^']*)'/g)].map((match) => ({
				file,
				subsystem: match[1] as string,
				event: match[2] as string,
			})),
		);
		expect(calls.length).toBeGreaterThan(100);
		for (const { file, subsystem, event } of calls) {
			warn.mockClear();
			reportDegraded(subsystem, event, new Error('e'));
			expect(warn.mock.calls[0]?.[0], file).toBe(`[${subsystem}] degraded what=${event}`);
		}
	});
});

/**
 * Run `body` in a CHILD bun process (the runner itself fails a test on an unhandled
 * rejection before any listener sees it, so the escape is only observable from outside).
 */
function childRun(body: string): { exitCode: number; stdout: string; stderr: string } {
	const dir = mkdtempSync(join(tmpdir(), 'swallow_doors_'));
	try {
		const script = join(dir, 'probe.ts');
		writeFileSync(script, body);
		const run = Bun.spawnSync(['bun', 'run', script], { stdout: 'pipe', stderr: 'pipe' });
		return {
			exitCode: run.exitCode ?? -1,
			stdout: run.stdout.toString(),
			stderr: run.stderr.toString(),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const DOORS = JSON.stringify(join(import.meta.dir, '../../src/core/errors/swallow.ts'));
const COUNTERS = JSON.stringify(join(import.meta.dir, '../../src/core/api/counter_store.ts'));

describe('ignoreRejection', () => {
	test('a rejection is counted and handled; a resolution counts nothing', async () => {
		const before = counter('rejections_ignored_total');
		ignoreRejection(Promise.reject(new Error('the temp file was already gone')));
		ignoreRejection(Promise.resolve('fine'));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(counter('rejections_ignored_total')).toBe(before + 1);
	});

	test('the rejection never escapes the process (a child proves it; a bare one escapes)', () => {
		const handled = childRun(
			`import { ignoreRejection } from ${DOORS};\nimport { getCounters } from ${COUNTERS};\n` +
				"ignoreRejection(Promise.reject(new Error('gone')));\n" +
				'await new Promise((resolve) => setTimeout(resolve, 20));\n' +
				"console.log('ignored', getCounters().rejections_ignored_total);\n",
		);
		expect(handled.exitCode, handled.stderr).toBe(0);
		expect(handled.stdout).toContain('ignored 1');
		// Positive control: the same rejection, unhandled, DOES escape and fails the process.
		const bare = childRun(
			"void Promise.reject(new Error('gone'));\nawait new Promise((resolve) => setTimeout(resolve, 20));\nconsole.log('survived');\n",
		);
		expect(bare.exitCode).not.toBe(0);
		expect(bare.stderr).toContain('gone');
		expect(handled.stderr).not.toContain('gone');
	}, 30_000);
});
