/**
 * The two DISPOSITION DOORS a swallowed failure goes through (engineering/CONVENTIONS.md §1).
 *
 * The default is to propagate. A catch that does NOT propagate states its disposition,
 * and `test/unit/catch_disposition_census.test.ts` reads it from the AST:
 *
 *  - `// swallow:probe <reason>`   — the catch IS the answer, and what it returns is
 *                                    outside the success domain (a comment; no code here);
 *  - `// swallow:cleanup <reason>` — a void side effect after the outcome is decided
 *                                    (a comment; or `ignoreRejection` below for a promise);
 *  - `reportDegraded(...)`         — an optional subsystem failed and the caller goes on
 *                                    without it: COUNTED and LOGGED, never silent.
 *
 * An AUTHORITATIVE reader (durable state feeding a write, delete, prune, refusal or
 * report) should have no swallow disposition at all: it throws a DedaloError or returns
 * `unavailable` carrying the error (review guidance, ungated — which readers are authoritative is a
 * reviewer's judgement; the census holds the empty-answer bans for every swallow).
 *
 * Counters (`/api/v1/counters`, stored in the leaf core/api/counter_store.ts):
 * `degraded_total` and `degraded_<subsystem>_<event>`; `rejections_ignored_total`
 * for `ignoreRejection`.
 */

import { incrementCounter } from '../api/counter_store.ts';
import { emit } from '../log/emit.ts';

/**
 * The tag grammar of a subsystem or event name: a CLOSED-SHAPED label — lower-case words
 * joined by `_` `.` `:` `-`, no digits, at most 48 characters. Each tag mints a counter for
 * the life of the process, so a tag never carries coordinates (a tipo, an id, a job, a
 * tool): those go in the logged `error` or, when the thrown value cannot name them, in
 * `fields` — logged on the line, never counted.
 */
const NAME = /^[a-z]+(?:[_.:-][a-z]+)*$/;
const NAME_MAX = 48;

/** A counter-safe form of a tag: the grammar's punctuation becomes `_`. */
function counterPart(name: string): string {
	return name.replace(/[^a-z0-9_]/g, '_');
}

/** A tag that breaks the grammar is still reported — under a name that says so. */
function tag(name: string): string {
	return name.length <= NAME_MAX && NAME.test(name) ? name : 'invalid_tag';
}

/**
 * An OPTIONAL subsystem failed and the caller continues without it. Counts the event
 * and logs one line `[<subsystem>] degraded what=<event>` with the error (its stack survives).
 * `subsystem` / `event` are fixed labels (`'rag'`, `'enqueue.retry'`) — never an id: see NAME.
 */
export function reportDegraded(
	subsystem: string,
	event: string,
	error: unknown,
	fields: Readonly<Record<string, string | number>> = {},
): void {
	const owner = tag(subsystem);
	const what = tag(event);
	incrementCounter('degraded_total');
	incrementCounter(`degraded_${counterPart(owner)}_${counterPart(what)}`);
	// A producer of the structured logger (Q1.5): `[<subsystem>] degraded what=<event>`.
	emit({
		severity: 'warn',
		subsystem: owner,
		event: 'degraded',
		fields: { ...fields, what },
		error,
	});
}

/**
 * A fire-and-forget promise whose rejection, if any, has no one to tell: a cleanup
 * after the outcome is decided. The rejection is counted, never unhandled.
 */
export function ignoreRejection(promise: PromiseLike<unknown>): void {
	Promise.resolve(promise).catch(() => {
		// swallow:cleanup the caller already decided its outcome; this rejection is only counted
		incrementCounter('rejections_ignored_total');
	});
}
