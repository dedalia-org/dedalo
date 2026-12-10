/**
 * One deadline per action, under core's idle timeout (`SERVER_IDLE_TIMEOUT_S`):
 * an action that chains GDAL runs, each bounded on its own, could otherwise
 * outlast the connection, and the user would read a network failure instead of
 * the tool's reason. Every run takes the smaller of its own bound and what the
 * action has left; `runToolBinary` refuses to run outside a deadline.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../../../src/config/config.ts';
import { DedaloError } from '../../../src/core/errors/index.ts';

/** What an action leaves for its answer to travel back before core closes the connection. */
export const ANSWER_ROOM_MS = 10_000;

// request-scoped by construction: only `withActionDeadline` opens a scope, and
// nothing outside one reads a deadline
const deadlines = new AsyncLocalStorage<number>();

/** The whole time an action may take, read per call: the idle timeout is configurable. */
export function actionBudgetMs(idleTimeoutSeconds: number = config.ops.idleTimeoutSeconds): number {
	return idleTimeoutSeconds * 1000 - ANSWER_ROOM_MS;
}

/**
 * Run `fn` under a deadline `budgetMs` from now; inside an action that already
 * has one, under that one (a nested scope never extends it).
 */
export function withActionDeadline<T>(
	fn: () => Promise<T>,
	budgetMs: number = actionBudgetMs(),
): Promise<T> {
	if (deadlines.getStore() !== undefined) return fn();
	return deadlines.run(Date.now() + budgetMs, fn);
}

/**
 * `boundMs`, cut to what the action has left. Outside a deadline it returns
 * `boundMs` when `required` is false (a probe from `get_capabilities`) and
 * refuses otherwise; with no time left it refuses before anything starts.
 */
export function deadlineBoundMs(boundMs: number, context: string, required = true): number {
	const deadline = deadlines.getStore();
	if (deadline === undefined) {
		if (!required) return boundMs;
		throw new DedaloError('internal.invariant', {
			message: `${context}: a tool binary runs only inside an action deadline (withActionDeadline)`,
		});
	}
	const left = deadline - Date.now();
	if (left <= 0) {
		throw new DedaloError('tool.action_failed', {
			coordinates: { tool: 'tool_uca_maps' },
			message: `${context}: the action ran out of time before this step`,
		});
	}
	return Math.min(boundMs, left);
}
