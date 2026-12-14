/**
 * The ontology layer's SQL door for "the tipos whose model is one of these":
 * a subquery a caller embeds in its own WHERE when the answer must stay LIVE
 * inside one statement (no snapshot of the ontology taken in JS, nothing to
 * invalidate). dd_ontology SQL lives here, in the repository layer
 * (sql_confinement T3) — a resolver of another subsystem asks for the subquery,
 * it never spells `FROM dd_ontology` itself.
 *
 * Model names are inlined, so each must be an engine constant (a descriptor
 * registry name): shape-checked here, refused loudly otherwise.
 */

import { DedaloError } from '../errors/dedalo_error.ts';

/** SQL subquery `(SELECT tipo FROM dd_ontology WHERE model IN (…))`; an empty list matches nothing. */
export function tiposOfModelsSubquerySql(models: readonly string[]): string {
	for (const model of models) {
		if (!/^[a-z0-9_]+$/.test(model)) {
			throw new DedaloError('internal.invariant', {
				message: `ontology: model name '${model}' is not an SQL-safe identifier`,
			});
		}
	}
	const list = models.length === 0 ? "('')" : `(${models.map((model) => `'${model}'`).join(', ')})`;
	return `(SELECT o.tipo FROM dd_ontology o WHERE o.model IN ${list})`;
}
