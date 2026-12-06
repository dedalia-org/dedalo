/**
 * A MANIFEST FLOOD that reaches the operator's DEFAULT bounds in a few pages (review fold
 * 82941672dc S2: the production callers pass no bounds — probe.ts `hostMediaManifestHolds`,
 * media_copy.ts `hostMediaManifest` → `collectMediaManifest` — so the defaults themselves
 * need an outcome gate).
 *
 * The default ceiling is millions of entries; a page of 1000 full entries would take
 * thousands of requests. `irregular` paths count as entries (agent_client.ts tallyPage) and
 * are shape-checked only, so a page of one-character irregular paths carries an eighth of
 * the ceiling in ~4 bytes each. The EXPECTED request count is the engine's own tally run
 * with the operator's bounds passed EXPLICITLY (`mediaManifestBounds()`): a door that walks
 * its default must fail at the same request with the same reason. The flood ends
 * (`next: null`) two pages past that, so a door whose default is unbounded RETURNS instead
 * of hanging.
 */

import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	type MediaManifestPage,
	mediaManifestBounds,
	walkMediaManifest,
} from '../../src/core/publication_host/agent_client.ts';

export interface FloodPlan {
	/** Irregular paths per page. */
	perPage: number;
	/** The request at which the operator's bounds refuse the walk. */
	failsAt: number;
	/** The refusal's reason (`more than N entries` / `… path characters`). */
	reason: string;
	/** The last page the flood serves (`next: null`): two past `failsAt`. */
	last: number;
}

/** Page `n` (1-based) of the flood; `next` until `last`. */
export function floodPage(n: number, plan: Pick<FloodPlan, 'perPage' | 'last'>): MediaManifestPage {
	return {
		entries: [],
		irregular: new Array<string>(plan.perPage).fill('x'),
		markers: [],
		next: n >= plan.last ? null : `f${n + 1}`,
	};
}

/** The page number a cursor names (null = the first page). */
export function floodPageNumber(cursor: string | null): number {
	return cursor === null ? 1 : Number(cursor.slice(1));
}

/**
 * The page-size cap, independent of the ambient .env: however far an operator raised the
 * ceiling, every page a test builds stays small and `failsAt` grows instead (review fold
 * 64a71bb8f0 #2/#4).
 */
export const FLOOD_PAGE_CAP = 200_000;

/** The flood against the operator's bounds, measured with those bounds passed explicitly. */
export async function floodPlan(): Promise<FloodPlan> {
	const bounds = mediaManifestBounds();
	const perPage = Math.min(Math.ceil(bounds.maxEntries / 8), FLOOD_PAGE_CAP);
	const probe = { perPage, last: Number.MAX_SAFE_INTEGER };
	let requests = 0;
	try {
		await walkMediaManifest(
			async (cursor) => {
				requests += 1;
				return floodPage(floodPageNumber(cursor), probe);
			},
			() => false,
			'flood',
			bounds,
		);
	} catch (error) {
		// Only the BOUNDS refusal makes a plan (review fold 64a71bb8f0 #1/#3): any other
		// throw, an empty reason (toContain('') passes anything) or a first-page refusal
		// (no paging measured) is a vacuous plan.
		const reason =
			isDedaloError(error) && error.code === 'publication_host.failed'
				? (/more than [^—]+/.exec(error.message)?.[0]?.trim() ?? '')
				: '';
		if (reason === '' || requests <= 1) {
			throw new Error(
				`vacuous plan: the flood failed at request ${requests} without a bounds reason (${(error as Error).message})`,
			);
		}
		return { perPage, failsAt: requests, reason, last: requests + 2 };
	}
	throw new Error('the flood never reached the operator bounds (vacuous plan)');
}
