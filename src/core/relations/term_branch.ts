/**
 * THE BRANCH OF A TERM — the term and every descendant, at every depth and in every
 * section the branch crosses.
 *
 * ONE EXPANSION, TWO READERS: the recursive indexation badge counts over it
 * (ts_object.ts getCountDataGroupBy) and the list the badge opens is built from it
 * (api/handlers/core_read_gates.ts gateIndexationTerms), so the number and the list can
 * never be about different terms. Gate: test/unit/indexation_branch_native.test.ts.
 *
 * UNSCOPED: the badge counts every pointer (owner rule: a term somebody points at never
 * looks unused) and the list has a row for each. The list withholds the content of a row
 * whose term its caller may not read (section/indexation_grid.ts rowsOfReadableTerms).
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import { createDataCache } from '../ontology/cache_factory.ts';
import { currentSectionDataGeneration, memoizeDataReadAt } from '../section_record/save_event.ts';
import { type ChildLocator, getChildrenRecursive } from './children.ts';

/** One term of a branch. */
export interface BranchTerm {
	section_tipo: string;
	section_id: number;
}

/** Branch terms one E2 work unit covers. */
const TERMS_PER_UNIT = 64;
/** Branches kept before the cache starts over. */
const BRANCHES_KEPT = 1000;

/**
 * The descendants of a term, by its address. Data-derived with no cheap reverse mapping
 * from a written record to the branches holding it, so ANY record write or delete drops
 * the whole cache (S2-10). The badge, the list's page and its total then share one walk.
 */
const descendantsCache = createDataCache<string, ChildLocator[]>((cache) => {
	cache.clear();
});

/** Targeted eviction after a tree write (ts_object.ts invalidateNode). */
export function clearTermBranches(): void {
	descendantsCache.clear();
}

async function descendantsOf(term: BranchTerm): Promise<ChildLocator[]> {
	const key = `${term.section_tipo}_${term.section_id}`;
	const cached = descendantsCache.get(key);
	if (cached !== undefined) return cached;
	const generation = currentSectionDataGeneration(); // before the await (RCX-271 class)
	const descendants = await getChildrenRecursive(term.section_id, term.section_tipo);
	if (descendantsCache.size >= BRANCHES_KEPT) descendantsCache.clear();
	memoizeDataReadAt(descendantsCache, key, descendants, generation);
	return descendants;
}

/**
 * The branch of `term`: the term first, then its descendants, each once. The walk refuses
 * past its own bounds (`relation.subtree_too_large`), never a cut branch.
 */
export async function termBranch(term: BranchTerm): Promise<BranchTerm[]> {
	const descendants = await descendantsOf(term);
	// the branch is the work, cached or not (E2 budget)
	chargeRequestBudget(Math.ceil(descendants.length / TERMS_PER_UNIT), 'term_branch.terms');
	return [
		{ section_tipo: term.section_tipo, section_id: term.section_id },
		...descendants.map(({ section_tipo, section_id }) => ({
			section_tipo,
			section_id: Number(section_id),
		})),
	];
}
