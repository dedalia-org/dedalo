/**
 * logError — the one reporting door for typed failures.
 *
 * A PRODUCER of the structured logger (core/log/emit.ts, Q1.5): severity comes
 * from the registry; `info` → the LINE only (an expected refusal such as an
 * expired session is traffic, not a fault, and a stack per 401 would drown the
 * log), `warn`/`error`/`fatal` → the line with the Error object (stack
 * survives). Coordinates are sanitized like every field (no line forgery).
 * Line grammar (engineering/CONVENTIONS.md §1):
 *
 *   [<subsystem>] <code> k=v … [req <id>]  + the Error object (stack survives)
 *
 * `coordinates` are the k=v pairs (tipo/section_id/job) — they are LOG-ONLY by
 * contract. `details` are never logged (they may echo caller input); nothing
 * here formats a URL, a secret or a payload. Counters: `errors_total` and
 * `error_<code with . → _>` via core/api/counter_store.ts.
 */

import { incrementCounter } from '../api/counter_store.ts';
import { emit, renderLine } from '../log/emit.ts';
import type { DedaloError } from './dedalo_error.ts';

export interface LogErrorContext {
	/** The `[subsystem]` tag; defaults to the code's domain. */
	readonly subsystem?: string;
	readonly requestId?: string;
	/**
	 * The REPORTING site's own k=v fields, beside the error's coordinates (a report issue's
	 * item: its record, column, subject) — a background run has no request id, so these
	 * are what match a report line to its log line. Log-only, sanitized like coordinates.
	 */
	readonly fields?: Readonly<Record<string, string | number>>;
}

/** The line's k=v fields: the error's coordinates, then the reporting site's. */
function lineFields(
	error: DedaloError,
	ctx: LogErrorContext,
): Readonly<Record<string, string | number>> | undefined {
	return ctx.fields === undefined ? error.coordinates : { ...error.coordinates, ...ctx.fields };
}

/** `[<subsystem>] <code> k=v … [req <id>]` — the line logError emits, every value sanitized. */
export function formatErrorLine(error: DedaloError, ctx: LogErrorContext = {}): string {
	return renderLine({
		severity: error.spec.severity,
		subsystem: ctx.subsystem ?? (error.code.split('.')[0] as string),
		event: error.code,
		fields: lineFields(error, ctx),
		requestId: ctx.requestId,
	});
}

export function logError(error: DedaloError, ctx: LogErrorContext = {}): void {
	const severity = error.spec.severity;
	incrementCounter('errors_total');
	incrementCounter(`error_${error.code.replace('.', '_')}`);
	emit({
		severity,
		subsystem: ctx.subsystem ?? (error.code.split('.')[0] as string),
		event: error.code,
		fields: lineFields(error, ctx),
		requestId: ctx.requestId,
		// `info` is traffic (an expired session), not a fault: the line only, no stack.
		error: severity === 'info' ? undefined : error,
	});
}
