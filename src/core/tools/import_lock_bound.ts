/**
 * How many advisory locks ONE imported record may take of one kind (its iri
 * labels, its link names, its identifier's spellings). Each is held to the
 * record's COMMIT, in Postgres's SHARED lock table (max_locks_per_transaction ×
 * max_connections slots for the whole server), so an unbounded cell could
 * exhaust it ('out of shared memory') for every session. The record is refused
 * whole BEFORE the first lock: a prefix of the locks would let the rest create
 * duplicates. 1024: the bound of the RDF importer's term claims.
 */

import { DedaloError } from '../errors/index.ts';

export const IMPORT_MAX_RECORD_LOCKS = 1024;

/** Refuse a record that names more than the bound; `what` completes the sentence. */
export function assertRecordLocks(count: number, what: string): void {
	if (count <= IMPORT_MAX_RECORD_LOCKS) return;
	const sentence = `The record names ${count} different ${what}; an import takes at most ${IMPORT_MAX_RECORD_LOCKS} in one record. Nothing of it was imported — split its values over several records, or create them first and import their record numbers.`;
	throw new DedaloError('request.invalid', {
		message: sentence,
		publicMessage: sentence,
		coordinates: { bound: 'record_locks', limit: IMPORT_MAX_RECORD_LOCKS },
	});
}
