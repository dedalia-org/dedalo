/**
 * What a run publishes BY, as one hash (RDA-793): the compiled plan, and each field's own
 * ontology properties, because the run reads rewriter options and iconography maps from the node
 * (resolver.ts prepareFields), not from the plan. A resumed run compares it with the one its
 * committed batches were written under. `planId` cannot serve: it counts this process's ontology
 * writes, so it changes without the plan changing and repeats across restarts.
 */

import { createHash } from 'node:crypto';
import { canonicalJson } from '../../core/concepts/canonical_json.ts';
import { getNode } from '../../core/ontology/resolver.ts';
import type { PublicationPlan } from './types.ts';

export async function planFingerprint(plan: PublicationPlan): Promise<string> {
	const { planId: _perProcess, ...content } = plan;
	const fieldIds = new Set(plan.sections.flatMap((section) => section.fields.map(({ id }) => id)));
	const properties: Record<string, unknown> = {};
	for (const id of fieldIds) properties[id] = (await getNode(id))?.properties ?? null;
	return createHash('sha256').update(canonicalJson({ content, properties })).digest('hex');
}
