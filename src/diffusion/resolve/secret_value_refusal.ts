/**
 * D3 ON THE PUBLICATION PATH (owner ruling D3 2026-11-30, RC deep audit
 * RCY-319): a component model whose descriptor declares `secretValue: true`
 * (component_password — dd133 on the users section) is NEVER published. Not
 * masked: refused. A publication field mapped to it is a definition error —
 * there is no public reading of a credential, masked or not — so the element
 * does not compile, and a plan that reaches the resolver anyway (a cached plan
 * older than this rule, a hand-built one) throws at the value door instead of
 * writing the stored hash to the public target.
 *
 * Two doors, one rule (this module):
 * - PLAN COMPILE — compile.ts compileSourceChain (every ddo of every field) and
 *   rdf_compile.ts var_uri (a subject IRI part): the element refuses to compile,
 *   the error names field, ddo and model;
 * - THE VALUE DOORS — default_value.ts defaultPublicationValue (every stored
 *   slice the resolver publishes: chain terminals, iri frame labels, rdf
 *   var_uri parts) and resolver.ts resolveComponentFnAtoms (the ddo fn door,
 *   which reads the stored slice itself).
 *
 * KEYED ON THE ONTOLOGY'S MODEL (the compiler resolves it from the node; the
 * resolver receives that compiled model), never on a section or tipo denylist.
 * Census: test/unit/secret_value_never_raw_native.test.ts §publication.
 */

import { getComponentModel } from '../../core/components/registry.ts';
import { DedaloError } from '../../core/errors/index.ts';

/** Is `model` a secretValue component model (the descriptor flag)? */
export function isSecretValueModel(model: string): boolean {
	return getComponentModel(model)?.secretValue === true;
}

/** The compile-error sentence for a secretValue ddo, or null when `model` may be published. */
export function secretValuePublicationRefusal(tipo: string, model: string): string | null {
	if (!isSecretValueModel(model)) return null;
	return `ddo tipo '${tipo}' is a ${model} — a secret value is never published (D3); remove it from the publication map`;
}

/** The value-door refusal: throws for a secretValue model, returns otherwise. */
export function refuseSecretValuePublication(tipo: string, model: string): void {
	const refusal = secretValuePublicationRefusal(tipo, model);
	if (refusal === null) return;
	throw new DedaloError('internal.invariant', {
		message: `publication value door: ${refusal}`,
		coordinates: { tipo, model },
	});
}
