/**
 * What a run publishes BY, as one hash (RDA-793): the compiled plan, each field's own ontology
 * properties, because the run reads rewriter options and iconography maps from the node
 * (resolver.ts prepareFields), and those of every component its source chain reads
 * (`tags_reference`, a relation's own config: RDA-1706), none of which the plan holds. A resumed run compares it with the one its
 * committed batches were written under. `planId` cannot serve: it counts this process's ontology
 * writes, so it changes without the plan changing and repeats across restarts.
 */

import { createHash } from 'node:crypto';
import { canonicalJson } from '../../core/concepts/canonical_json.ts';
import { getNode } from '../../core/ontology/resolver.ts';
import type { PublicationPlan, ResolveStep } from './types.ts';

/** The ontology nodes a source chain reads (a `system` step reads none). */
const chainTipos = (chain: readonly ResolveStep[]): string[] =>
	chain.flatMap((step) => ('tipo' in step ? [step.tipo] : []));

/** The plan without its per-process ids, its embedded RDF plans included. */
function planContent({ planId: _perProcess, embeddedRdf, ...content }: PublicationPlan): unknown {
	if (embeddedRdf === undefined) return content;
	return { ...content, embeddedRdf: Object.values(embeddedRdf).map(planContent) };
}

export async function planFingerprint(plan: PublicationPlan): Promise<string> {
	const content = planContent(plan);
	const nodeIds = new Set(
		[plan, ...Object.values(plan.embeddedRdf ?? {})]
			.flatMap(({ sections }) => sections)
			.flatMap((section) =>
				section.fields.flatMap((field) => [field.id, ...chainTipos(field.sourceChain)]),
			),
	);
	const properties: Record<string, unknown> = {};
	for (const id of nodeIds) properties[id] = (await getNode(id))?.properties ?? null;
	return createHash('sha256').update(canonicalJson({ content, properties })).digest('hex');
}
