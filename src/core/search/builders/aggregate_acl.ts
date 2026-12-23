/**
 * The records the duplicate aggregate ('!!') may count: the caller's own, or all of them for
 * a search the engine runs for itself. Judged here, rendered by types.ts.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import type { BuilderContext, BuilderOpts } from './types.ts';

/**
 * The '!!' ACL restriction of the duplicate aggregate (BuilderOpts aggAcl),
 * shallow and deep alike (conform.ts duplicateAggregateOpts): '' only when the
 * caller's record predicate is empty (internal search, global admin).
 */
export function aggAclClause(context: BuilderContext, opts: BuilderOpts | undefined): string {
	if (opts?.aggAcl) return ` AND (${opts.aggAcl('m2')})`;
	if (context.recordScoped === true && opts?.aggUnrestricted !== true) {
		throw new DedaloError('internal.invariant', {
			message: `search: a '!!' duplicate aggregate on ${context.tipo} reached rendering with no record decision for its caller`,
		});
	}
	return '';
}
