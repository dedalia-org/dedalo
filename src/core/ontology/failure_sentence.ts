/**
 * The ONE spelling of "a step threw" in the ontology / hierarchy failure reports
 * (SEC-18, RCZ-140). The reports these doors build (`errors[]`, `msg`) reach the
 * wire — tool_hierarchy's failure envelope extends with them, the ontology update
 * report is the admin's panel — and ERRORS_SPEC reserves the thrown text (driver
 * SQL fragments, table and door names, a DedaloError's log-only `.message`) for
 * the server log. So: the raw error is LOGGED here, under `where`, and the report
 * gets a deliberate sentence — a DedaloError's wire text through the one converter
 * (`wireMessage`) plus its code, anything else a fixed sentence.
 *
 * Gate: error_taxonomy_tripwire A6 (the raw-keyed census of these files) +
 * ontology_failure_sentence_native (each door, driven to throw).
 */

import { isDedaloError, wireMessage } from '../errors/index.ts';

/** Log `error` under `where`; return the sentence a report may carry instead. */
export function loggedFailureSentence(where: string, error: unknown): string {
	console.error(`[${where}]`, error);
	return isDedaloError(error)
		? `${wireMessage(error)} (${error.code})`
		: 'an internal error occurred (see the server log)';
}
