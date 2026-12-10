/**
 * tool_uca_maps — one deadline per action, under core's idle timeout: a run is
 * cut to what the action has left, a step after the deadline never starts, a
 * nested scope never extends it, and no binary runs outside one.
 */

import { describe, expect, test } from 'bun:test';
import { DedaloError } from '../../src/core/errors/index.ts';
import {
	ANSWER_ROOM_MS,
	actionBudgetMs,
	deadlineBoundMs,
	withActionDeadline,
} from '../../tools/tool_uca_maps/server/action_deadline.ts';
import { runToolBinary } from '../../tools/tool_uca_maps/server/gdal.ts';

const sh = Bun.which('sh') as string;

async function failureOf(run: Promise<unknown>): Promise<DedaloError> {
	try {
		await run;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a refusal');
}

describe('tool_uca_maps action deadline', () => {
	test("the whole action ends, its answer included, within core's idle timeout", () => {
		expect(actionBudgetMs(255) + ANSWER_ROOM_MS).toBe(255_000);
		expect(actionBudgetMs(30)).toBe(30_000 - ANSWER_ROOM_MS);
	});

	test('a run is cut to what the action has left, and the next step never starts', async () => {
		expect(sh).toBeTruthy();
		const started = Date.now();
		const steps: string[] = [];
		const error = await failureOf(
			withActionDeadline(async () => {
				const first = await runToolBinary([sh, '-c', 'exec sleep 5'], 'deadline first', {
					scratchDir: '/tmp',
				}).catch((cut: unknown) => cut);
				steps.push('first ended');
				expect(first).toBeInstanceOf(DedaloError);
				await runToolBinary([sh, '-c', 'true'], 'deadline second', { scratchDir: '/tmp' });
				steps.push('second ran');
			}, 400),
		);
		expect(Date.now() - started).toBeLessThan(3000);
		expect(steps).toEqual(['first ended']);
		expect(error.code).toBe('tool.action_failed');
		expect(error.message).toContain('ran out of time');
	});

	test('a nested scope keeps the outer deadline', async () => {
		await withActionDeadline(async () => {
			await withActionDeadline(async () => {
				expect(deadlineBoundMs(60_000, 'nested')).toBeLessThanOrEqual(1000);
			}, 60_000);
		}, 1000);
	});

	test('no binary runs outside a deadline; a probe outside one keeps its own bound', async () => {
		const error = await failureOf(
			runToolBinary([sh, '-c', 'true'], 'no deadline', { scratchDir: '/tmp' }),
		);
		expect(error.code).toBe('internal.invariant');
		expect(deadlineBoundMs(5000, 'probe', false)).toBe(5000);
	});
});
