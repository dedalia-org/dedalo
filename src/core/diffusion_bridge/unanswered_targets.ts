/**
 * THE TARGETS THAT DID NOT ANSWER, for the length of one drain (RDA-794).
 *
 * Every owed unpublish of a drain reaches its MariaDB target on its own, and a server that is
 * off costs each of them the whole connection timeout: 100 owed rows held a publication run for
 * minutes before its first record. Inside one scope a database that gave no answer is not asked
 * again; the unpublishes it owes stay pending for the next drain, and rows of other targets go
 * on. The scope is the drain's: the next one asks again.
 *
 * Open one around any loop that settles many records. A nested scope joins the outer one.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const unansweredScope = new AsyncLocalStorage<Set<string>>();

/** Run `work` remembering the databases that do not answer in it. */
export function withUnansweredTargets<T>(work: () => Promise<T>): Promise<T> {
	return unansweredScope.getStore() === undefined ? unansweredScope.run(new Set(), work) : work();
}

/** Remember, for the rest of the scope, that `database` gave no answer. */
export function noteUnansweredTarget(database: string): void {
	unansweredScope.getStore()?.add(database);
}

/** Did `database` already give no answer in this scope? */
export function isTargetUnanswered(database: string): boolean {
	return unansweredScope.getStore()?.has(database) === true;
}
