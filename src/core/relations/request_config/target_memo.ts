/**
 * THE per-request door to a component's configured targets at one source section.
 *
 * One answer is a full request_config build (request_config/build.ts), so it is built ONCE
 * per request and charged at its weight first (class K1): every search leaf through the
 * same hop rebuilt it uncharged (RCZ-091), and so did every leaf, and every tree badge, of
 * a relation_index that declares a request_config (RDA-1786). Outside a request
 * (diffusion, jobs) nothing is kept: the caller holds its own memo.
 *
 * Principal-independent: each target's grant is judged by the caller, after the read.
 */

import {
	chargeRequestBudget,
	memoizedInRequest,
	REQUEST_CONFIG_BUILD_UNITS,
} from '../../api/request_budget.ts';

/** request_config/build.ts getElementTargetSectionTipos. */
type TargetBuild = (componentTipo: string, sourceSection: string) => Promise<readonly string[]>;

/**
 * The target sections `componentTipo` is configured with, asked from `sourceSection`.
 * `loadBuild` hands the builder over: this module stays outside the config graph's cycle.
 */
export function requestTargetSections(
	componentTipo: string,
	sourceSection: string,
	loadBuild: () => Promise<TargetBuild>,
): Promise<readonly string[]> {
	return memoizedInRequest(
		`relations.target_sections\u0000${componentTipo}\u0000${sourceSection}`,
		async () => {
			const build = await loadBuild();
			chargeRequestBudget(REQUEST_CONFIG_BUILD_UNITS, 'relations.target_sections');
			return build(componentTipo, sourceSection);
		},
	);
}
