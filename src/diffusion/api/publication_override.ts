/**
 * DIFFUSION FACADE — the compiled table-level publication override, for the
 * core unpublish doors (boundary_seam_tripwire: core reaches src/diffusion only
 * through src/diffusion/api/).
 *
 * RCY-093: a table node's `is_publishable` (SectionPlan.publishable, compiled —
 * T2-DIF-1) is the FIRST thing the runner's gate asks (resolve/resolver.ts
 * resolveGate): `true` publishes every record of the section whatever its
 * component_publication says, `false` unpublishes every one. The unpublish
 * doors judge a record by the same gate, so they ask the same plan:
 * core/diffusion_bridge/diffusion_delete.ts (the retry settle) and
 * targets/mariadb/public_tier_reconcile.ts (the scan and its apply), both
 * through core/diffusion_bridge/record_verdict.ts.
 */

import { getCompiledPlan } from '../plan/cache.ts';
import type { PublicationPlan } from '../plan/types.ts';

/**
 * The element's compiled override for one section: true / false, or undefined
 * when the element's plan declares none for it. Throws when the element does
 * not compile: the caller must then judge no EXISTING record of it (RCZ-178) —
 * the settle keeps the row pending, the public_tier reconcile lists the target
 * unjudgeable. A record that does not exist owes its unpublish under any plan.
 */
export async function sectionPublishableOverride(
	elementTipo: string,
	sectionTipo: string,
): Promise<boolean | undefined> {
	return planSectionOverride(await getCompiledPlan(elementTipo), sectionTipo);
}

/**
 * The override a compiled plan declares for a section — the LAST section plan
 * of that tipo wins, exactly as the run context's map is built
 * (resolver.ts sectionPublishableOverride). PURE.
 */
export function planSectionOverride(
	plan: Pick<PublicationPlan, 'sections'>,
	sectionTipo: string,
): boolean | undefined {
	let override: boolean | undefined;
	for (const section of plan.sections) {
		if (section.sectionTipo === sectionTipo) override = section.publishable;
	}
	return override;
}
