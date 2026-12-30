/**
 * THE SEARCH COMPONENT KEY — one rule for every (section, component) a search
 * reads: the ROOT step (conform.ts rootStepKey), every HOP step
 * (buildJoinChain's step pre-check and hop_scope.ts's per-section check) and a
 * relation leaf's from_component_tipo key.
 *
 * THE RULING (owner rulings sheet 2026-11-27, SEARCH-ACL: "same as read path —
 * search must not be an oracle the read path refuses";
 * WC-2026-08-28-search-path-acl-every-hop, addendum 2026-11-27). A search asks
 * exactly what the read path asks before it shows a (section, component):
 *
 *   - the SECTION read grant at the ROOT only — the read door's Gate B
 *     (caller_chain.ts: "past the root, no further grant is asked"; read.ts:
 *     portal targets stay visible without a target-section grant). The root
 *     section grant is the search's own door, not this key;
 *   - per step, the COMPONENT: its grant (getPermissions — the profile, the
 *     rule grants, the public-list read of matrix_list / matrix_dd /
 *     matrix_notes but not rsc832), OR the SUBDATUM FLOOR — it is a child named
 *     by the effective request_config of the component the previous step read,
 *     itself authorized on a non-rule basis (read_floor.ts searchHopFloor, PHP
 *     get_subdatum / inheritSubdatumPermission), OR dd153 (projects, globally
 *     visible) / an identity path tipo.
 *
 * What it no longer asks: the TABLE. frontier_scope.ts grantedComponentOf
 * exempts every step whose table is one of FRONTIER_VISIBLE_TABLES, so a
 * thesaurus / langs / tools / notes component was searchable with no grant at
 * all — a component the read path drops, the rsc832 note text T0-4 made
 * non-public. That arm is the RECORD key's (projects containment: those tables
 * carry no project locators), never a component grant; this key does not pass
 * the table, so only the dd153 section arm of frontierComponentAllowed remains.
 * The export / diffusion / identify frontiers still pass it (open question,
 * WC addendum).
 *
 * Unchanged: a SCOPED floor (exclusiveFloorVerdict) decides its own sections
 * alone; the caller's subdatum read floor (`scope.readFloor`) and the search
 * surface's standing grants (searchSurfaceGrants) admit; an internal search
 * (no principal) keys nothing.
 */

import {
	chargeRequestBudget,
	memoizedForOwner,
	REQUEST_CONFIG_BUILD_UNITS,
} from '../api/request_budget.ts';
import {
	exclusiveFloorVerdict,
	frontierComponentAllowed,
	type SqlFrontierScope,
} from '../security/frontier_scope.ts';
import type { Principal } from '../security/permissions.ts';
import { searchSurfaceGrants } from '../security/permissions.ts';
import { searchHopFloor, searchHopShown } from '../security/read_floor.ts';

/**
 * The pairs a hop's subdatum floor admits, built only when asked (most steps
 * pass on a grant and never need it). Per search, never shared between
 * principals.
 */
export interface HopFloor {
	/** The chain it stands for: this hop, its sources, and every hop before it. */
	readonly key: string;
	has(pair: string): Promise<boolean>;
	/**
	 * Is the pair one the hop component SHOWS (its `show` slot), not merely one
	 * it searches, hides, filters or orders by? Only a shown field is free of the
	 * caller's projects on a hop (hop_scope.ts linkShowsStep).
	 */
	shows(pair: string): Promise<boolean>;
}

/**
 * True when the caller may read `componentTipo` at `sectionTipo` in a search.
 * `hopFloor` is given at a hop step (the previous step's subdatum floor).
 */
export async function searchComponentReadable(
	scope: SqlFrontierScope,
	sectionTipo: string,
	componentTipo: string | undefined,
	hopFloor?: HopFloor,
): Promise<boolean> {
	const scoped = exclusiveFloorVerdict(scope.readFloor, sectionTipo, componentTipo);
	if (scoped !== null) return scoped;
	if (componentTipo === undefined || componentTipo === '') return true;
	if (await standingKeyAdmits(scope, sectionTipo, componentTipo)) return true;
	return hopFloorAdmits(hopFloor, `${sectionTipo}_${componentTipo}`);
}

/** The caller's read floor, the search surface's standing grants, or the grant (no table). */
async function standingKeyAdmits(
	scope: SqlFrontierScope,
	sectionTipo: string,
	componentTipo: string,
): Promise<boolean> {
	if (scope.readFloor?.has(`${sectionTipo}_${componentTipo}`) === true) return true;
	if (searchSurfaceGrants(sectionTipo, componentTipo)) return true;
	// No `table`: the component key is a grant question (module header).
	return frontierComponentAllowed(scope, { sectionTipo, componentTipo });
}

/** A hop step's own floor (none at the root). */
function hopFloorAdmits(hopFloor: HopFloor | undefined, pair: string): Promise<boolean> {
	return hopFloor === undefined ? Promise.resolve(false) : hopFloor.has(pair);
}

/**
 * The subdatum floor of ONE hop: the children the hop component's effective
 * request_config names, at each source section where the caller read that
 * hop component on a basis that may raise children (searchHopFloor). The
 * build is lazy and memoised for this hop only.
 *
 * `previous` is the floor of the hop before (undefined on the first hop): a
 * hop component that was itself floored there raises its own children, as
 * the read path's inheritance does (node_permissions.ts levelOf, recursive).
 *
 * Built ONCE per search scope for a chain (RDA-034): every leaf through one hop
 * makes its own floor object, and each rebuilt the hop component's request_config
 * at every source — leaves × sections full builds. The memo hangs on the SCOPE, so
 * it is one principal's, one search's; its key is the whole chain.
 */
export function hopFloorOf(
	scope: SqlFrontierScope,
	hopComponent: string,
	sources: readonly string[],
	isFirstHop: boolean,
	previous: HopFloor | undefined,
): HopFloor | undefined {
	const principal = scope.principal;
	if (principal === undefined) return undefined;
	let pairs: Promise<ReadonlySet<string>> | undefined;
	let shown: Promise<ReadonlySet<string>> | undefined;
	const sourcesRaising = () =>
		memoizedForOwner(scope, `search.hop_raising\u0000${key}`, () =>
			raisingSources(scope, principal, hopComponent, sources, isFirstHop, previous),
		);
	const key = [
		previous?.key ?? '',
		hopComponent,
		String(isFirstHop),
		...[...new Set(sources)].sort(),
	].join('\u0000');
	return {
		key,
		has(pair: string): Promise<boolean> {
			pairs ??= memoizedForOwner(scope, `search.hop_floor\u0000${key}`, async () =>
				buildHopPairs(principal, hopComponent, await sourcesRaising(), searchHopFloor),
			);
			return pairs.then((set) => set.has(pair));
		},
		shows(pair: string): Promise<boolean> {
			shown ??= memoizedForOwner(scope, `search.hop_shown\u0000${key}`, async () =>
				buildHopPairs(principal, hopComponent, await sourcesRaising(), searchHopShown),
			);
			return shown.then((set) => set.has(pair));
		},
	};
}

/** The sources where the caller read the hop component on a basis that raises its children. */
async function raisingSources(
	scope: SqlFrontierScope,
	principal: Principal,
	hopComponent: string,
	sources: readonly string[],
	isFirstHop: boolean,
	previous: HopFloor | undefined,
): Promise<readonly string[]> {
	const raising: string[] = [];
	for (const source of new Set(sources)) {
		if (await raisesChildren(scope, principal, source, hopComponent, isFirstHop, previous)) {
			raising.push(source);
		}
	}
	return raising;
}

/** One pair set of the hop component's config (its floor, or what it shows) at the raising sources. */
async function buildHopPairs(
	principal: Principal,
	hopComponent: string,
	raising: readonly string[],
	pairsOf: typeof searchHopFloor,
): Promise<ReadonlySet<string>> {
	if (raising.length === 0) return new Set();
	// one full request_config build per source, the price its twin (hop_scope.ts
	// requestTargetSections) pays — charged before it runs
	chargeRequestBudget(raising.length * REQUEST_CONFIG_BUILD_UNITS, 'search.hop_floor');
	return pairsOf(principal, hopComponent, raising);
}

/**
 * Whether the hop component, read at `source`, raises its children — the
 * read_floor.ts law: a PROFILE (or superuser) basis, never a RULE grant
 * (dd655 / dd1324 answer for any tipo; carrying them into the target search is
 * the SEC-02 oracle), or the hop component was itself FLOORED (the caller's
 * subdatum read floor, or the previous hop's). At the ROOT the section half is
 * asked too (the read door's pair); past it, no section grant (the read path
 * asks none). A section a SCOPED floor owns raises nothing: the scope opens
 * exactly its writer pairs there.
 */
async function raisesChildren(
	scope: SqlFrontierScope,
	principal: Principal,
	source: string,
	hopComponent: string,
	isFirstHop: boolean,
	previous: HopFloor | undefined,
): Promise<boolean> {
	if (source === '') return false;
	if (exclusiveFloorVerdict(scope.readFloor, source, hopComponent) !== null) return false;
	if (await wasFloored(scope, `${source}_${hopComponent}`, previous)) return true;
	const { profileComponentGrant, profileReadPair } = await import('../security/read_floor.ts');
	return isFirstHop
		? profileReadPair(principal, source, hopComponent)
		: profileComponentGrant(principal, source, hopComponent);
}

/** The hop component was itself FLOORED: by the caller's read floor, or by the hop before. */
async function wasFloored(
	scope: SqlFrontierScope,
	pair: string,
	previous: HopFloor | undefined,
): Promise<boolean> {
	if (scope.readFloor?.has(pair) === true) return true;
	return hopFloorAdmits(previous, pair);
}
