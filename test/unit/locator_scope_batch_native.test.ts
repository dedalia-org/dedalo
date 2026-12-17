/**
 * THE LOCATOR SCOPE IS BATCHED, DEDUPED AND CHARGED (RCZ-073, the RCY-126 / RCY-022 class).
 *
 * `filterLocatorsInScope` (security/record_scope.ts) is the read-time scope of a
 * stored locator list — the temporal scratch graft and the relation reads run it on
 * every get_data. It probed `principalCanAccessRecord` ONCE PER LOCATOR: a pick of a
 * few thousand locators (the scratch store holds ~5k) was a few thousand sequential
 * statements per read, uncharged, a repeated locator probed again each time.
 *
 * Now each DISTINCT record is judged once, one batched probe per section, charged to the
 * request budget (`record_scope.locators`, one unit per distinct record) BEFORE the
 * probes. The rule is unchanged: the in-project record kept (every repetition, in input
 * order), the out-of-project one dropped, the root-label carve-out and an identity-less
 * locator passing through.
 *
 * Situation: two scratch `test3` records — one in the non-admin reader's project, one in
 * project 1 — read as the acl_identity_fixture reader; swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { filterLocatorsInScope } from '../../src/core/security/record_scope.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { expectQueryBudget } from '../helpers/query_budget.ts';
import {
	cleanScratchRecord,
	createScratchRecord,
	ensureCanonicalTest3,
} from '../helpers/test_data.ts';

const SECTION = 'test3';
const FILTER = 'test101';
const IN_PROJECT = 946831;
const OUT_OF_PROJECT = 946832;
const READER: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};
/** How many times each record repeats in the pick (a scratch-sized list). */
const REPEATS = 1500;

function projectFilter(projectId: number) {
	return [
		{
			id: 1,
			type: 'dd675',
			section_id: String(projectId),
			section_tipo: 'dd153',
			from_component_tipo: FILTER,
		},
	];
}

beforeAll(async () => {
	if (!DB_READY) return;
	await ensureCanonicalTest3();
	await installAclIdentityFixture();
	for (const [id, project] of [
		[IN_PROJECT, ACL_PROJECT_ID],
		[OUT_OF_PROJECT, 1],
	] as const) {
		await cleanScratchRecord(SECTION, id);
		await createScratchRecord(SECTION, id, { relation: { [FILTER]: projectFilter(project) } });
	}
}, 60_000);

afterAll(async () => {
	if (!DB_READY) return;
	for (const id of [IN_PROJECT, OUT_OF_PROJECT]) await cleanScratchRecord(SECTION, id);
	await removeAclIdentityFixture();
}, 60_000);

const at = (id: number, extra: Record<string, unknown> = {}) => ({
	section_tipo: SECTION,
	section_id: String(id),
	...extra,
});

/** A scratch-sized pick: the two records interleaved, REPEATS times each. */
function bigPick(): Record<string, unknown>[] {
	const pick: Record<string, unknown>[] = [];
	for (let index = 0; index < REPEATS; index++) {
		pick.push(at(IN_PROJECT, { n: index }), at(OUT_OF_PROJECT, { n: index }));
	}
	return pick;
}

describe.if(DB_READY)(
	'filterLocatorsInScope: each distinct record once, batched, charged (RCZ-073)',
	() => {
		test('the rule is unchanged: in-project kept (every repetition, in order), out-of-project dropped, carve-outs pass', async () => {
			const kept = await filterLocatorsInScope(
				[
					at(OUT_OF_PROJECT),
					at(IN_PROJECT, { n: 1 }),
					{ section_tipo: 'dd128', section_id: '-1' },
					{ type: 'dd151' },
					at(IN_PROJECT, { n: 2 }),
					at(0),
				],
				READER,
				'dd128',
			);
			expect(kept).toEqual([
				at(IN_PROJECT, { n: 1 }),
				{ section_tipo: 'dd128', section_id: '-1' },
				{ type: 'dd151' },
				at(IN_PROJECT, { n: 2 }),
			]);
		}, 30_000);

		test(`a pick of ${REPEATS * 2} locators over 2 records costs a constant number of statements, and 2 budget units`, async () => {
			// warm the ambient caches (grants, ontology) so the count is the scope's own
			await filterLocatorsInScope([at(IN_PROJECT)], READER, 'dd128');
			const budget = new RequestBudget(1_000_000);
			const { result } = await expectQueryBudget(
				`filterLocatorsInScope over ${REPEATS * 2} locators of 2 records`,
				// one batched probe for the section (+ slack for an ambient lookup); the old
				// shape was one statement per locator
				{ ceiling: 4, corpus: REPEATS * 2 },
				() => runWithRequestBudget(budget, () => filterLocatorsInScope(bigPick(), READER, 'dd128')),
			);
			expect(result).toHaveLength(REPEATS);
			expect(result.every((locator) => locator.section_id === String(IN_PROJECT))).toBe(true);
			expect(result.map((locator) => locator.n)).toEqual([...Array(REPEATS).keys()]);
			expect(budget.spent).toBe(2);
		}, 60_000);

		test('the charge lands BEFORE the probe: an exhausted budget refuses, nothing is read', async () => {
			const budget = new RequestBudget(1);
			const outcome = await runWithQueryTap(
				'filterLocatorsInScope over 2 records with a 1-unit budget',
				() =>
					runWithRequestBudget(budget, () =>
						filterLocatorsInScope([at(IN_PROJECT), at(OUT_OF_PROJECT)], READER, 'dd128').then(
							() => 'answered',
							(error: { code?: string }) => error.code ?? String(error),
						),
					),
			);
			expect(outcome.result).toBe('request.budget_exceeded');
			expect(outcome.report.count).toBe(0);
		}, 30_000);
	},
);
