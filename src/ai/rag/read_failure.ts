/**
 * "NO CONTENT" OR "COULD NOT READ"? — the one judgement the indexing pass makes on
 * a caught error (RCZ-175, the RCY-241 class).
 *
 * The indexer PRUNES the vectors of what has no content any more and drops the
 * record's queue marker. So an error may only be read as "no content" when the next
 * pass is sure to meet it again: a typed refusal of what was ASKED (a tipo that is
 * no component, a model with no emitter) or of the DEFINITION asked about
 * (`ontology.invalid_node`: a broken alias). Everything else — a driver error, a
 * timeout, an I/O error, any untyped throw — leaves the answer UNKNOWN: the caller
 * rethrows it, the stored vectors stay and the queue retries.
 */

import { spec, toDedaloError } from '../../core/errors/index.ts';

/** The categories of a refusal that depends only on what was asked. */
const SETTLED_CATEGORIES: ReadonlySet<string> = new Set(['caller', 'not_found']);

/** Refusals outside those categories that the same question always meets again. */
const SETTLED_CODES: ReadonlySet<string> = new Set([
	'engine.uncovered_scope',
	'ontology.invalid_node',
]);

/** Whether `error` is a refusal of the question itself, the same on every pass. */
export function isSettledRefusal(error: unknown): boolean {
	const typed = toDedaloError(error);
	if (typed.cause !== undefined) return false;
	return SETTLED_CODES.has(typed.code) || SETTLED_CATEGORIES.has(spec(typed).category);
}
