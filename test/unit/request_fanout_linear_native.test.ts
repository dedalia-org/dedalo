/**
 * REQUEST FAN-OUT IS LINEAR — the C3 S1 sites (RC delta, E2 / WC-2026-12-11-request-weight-budget).
 *
 * The class: a loop over REQUEST INPUT whose per-item step re-walks the whole
 * input (a reduce, a find, a spread), so one in-bounds body bought O(n²)
 * synchronous work on the single event loop. The structural walk now caps any
 * one list at SERVER_REQUEST_MAX_ARRAY, but a cap only shrinks the square — each
 * site below is LINEAR by construction, measured here by OUTCOME: the time at 4N
 * is at most ~4× the time at N (a quadratic loop is 16×), with an absolute ceiling
 * the old loop broke. Each leg also pins that the linear rewrite gives the SAME
 * answer as the rule it replaced.
 *
 * Legs:
 *  - RCY-013 temporal literal id mint (section/record/temporal.ts applyTemporalLiteralChanges)
 *  - RCY-006 a get_ddo_map directive's repeated columns (request_config/explicit.ts)
 *  - RCY-002/004 a client ddo_map's verbatim repeats collapse before work (from_rqo.ts)
 *  - RCY-010 an SQO's repeated sections are one section, and the search key's
 *    per-section verdicts are asked once per search, not per leaf × locator (conform.ts)
 *  - RCY-003 a parent's configured targets resolve once, only for a judged parent (from_rqo.ts)
 *  - E2 the stage-1 build charges the request budget per fresh ddo
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import * as build from '../../src/core/relations/request_config/build.ts';
import { resolveSectionMapGetDdoMap } from '../../src/core/relations/request_config/explicit.ts';
import {
	buildRequestConfigFromRqo,
	type RqoElement,
} from '../../src/core/relations/request_config/from_rqo.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import * as componentKey from '../../src/core/search/component_key.ts';
import { applyTemporalLiteralChanges } from '../../src/core/section/record/temporal.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	ACL_DENIED_COMPONENT,
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const SECTION = ACL_GRANTED_SECTION; // test3
const GRANTED = ACL_GRANTED_COMPONENT; // test92
const DENIED = ACL_DENIED_COMPONENT; // test91 (the non-admin cannot read it)
/** test3's component_portal (configured targets of its own). */
const PORTAL = 'test80';
const sectionElement: RqoElement = { kind: 'section', tipo: SECTION, mode: 'list' };

let nonAdmin: Principal;
let root: Principal;
beforeAll(async () => {
	await installAclIdentityFixture();
	nonAdmin = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
	root = await resolvePrincipal(-1);
});
afterAll(async () => {
	await removeAclIdentityFixture();
});

const withLangs = <T>(fn: () => Promise<T>): Promise<T> =>
	runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, fn);

/** Stage 1's show map for a client map on test3 (as `principal`). */
async function stageOneShow(
	ddoMap: unknown[],
	principal?: Principal,
): Promise<Record<string, unknown>[]> {
	const rqo = {
		source: { tipo: SECTION, section_tipo: SECTION, mode: 'list' },
		show: { ddo_map: ddoMap },
	};
	const items = await withLangs(() => buildRequestConfigFromRqo(rqo, sectionElement, principal));
	return (items?.[0]?.show.ddo_map ?? []) as unknown as Record<string, unknown>[];
}

/** Median wall time of `runs` calls of `fn` (ms). */
function medianMs(fn: () => void, runs = 5): number {
	const times: number[] = [];
	for (let index = 0; index < runs; index += 1) {
		const started = performance.now();
		fn();
		times.push(performance.now() - started);
	}
	return times.sort((a, b) => a - b)[Math.floor(runs / 2)] as number;
}

/** Linear: t(4N) ≤ 8·t(N) (+ a 25 ms floor for GC/timer noise) and under `ceilingMs`. */
function expectLinear(at: (size: number) => () => void, size: number, ceilingMs: number): void {
	at(size)(); // warm
	const small = medianMs(at(size));
	const large = medianMs(at(4 * size));
	expect(large, `t(4N)=${large.toFixed(1)}ms vs t(N)=${small.toFixed(1)}ms`).toBeLessThan(
		8 * small + 25,
	);
	expect(large).toBeLessThan(ceilingMs);
}

describe('request fan-out is linear (C3 S1 sites)', () => {
	describe('RCY-013 — temporal literal id mint', () => {
		const SLICED = {
			langSliced: true,
			effectiveLang: 'lg-eng',
			translatable: true,
			lang: 'lg-eng',
		};
		const PLAIN = {
			langSliced: false,
			effectiveLang: 'lg-nolan',
			translatable: false,
			lang: 'lg-nolan',
		};

		test('id-less entries mint in linear time (was a full reduce per item)', () => {
			for (const options of [SLICED, PLAIN]) {
				expectLinear(
					(size) => {
						// built OUTSIDE the timed call (the call copies, never mutates, them)
						const entries = Array.from({ length: size }, () => ({ value: 'a' }));
						return () => applyTemporalLiteralChanges(entries, [], options);
					},
					50_000,
					1000,
				);
			}
		});

		test('the same ids as the rule it replaced: running max, held ids kept, gaps not reused', () => {
			const result = applyTemporalLiteralChanges(
				[
					{ value: 'a' },
					{ id: 7, value: 'b' },
					{ value: 'c' },
					{ id: '3', value: 'd' },
					{ id: '', value: 'e' },
				],
				[],
				PLAIN,
			);
			expect(result.ok).toBe(true);
			const ids = (result as { items: { id: unknown }[] }).items.map((item) => item.id);
			// the old per-item reduce: max(7,'3')=7 → 8, then 9, then 10
			expect(ids).toEqual([8, 7, 9, '3', 10]);
		});
	});

	describe('RCY-006 — a get_ddo_map directive', () => {
		const directive = (size: number) => ({
			model: 'section_map',
			columns: Array.from({ length: size }, () => ({ path: ['default', 'term'] })),
		});

		test('N copies of one column cost linear time and add nothing (one ddo, one section)', async () => {
			const one = await resolveSectionMapGetDdoMap('dd623', 'dd623', directive(1));
			const many = await resolveSectionMapGetDdoMap('dd623', 'dd623', directive(2048));
			expect(many).toEqual(one);
			for (const ddo of many) expect(ddo.section_tipo).toBe('dd623');
			const time = async (size: number): Promise<number> => {
				const started = performance.now();
				await resolveSectionMapGetDdoMap('dd623', 'dd623', directive(size));
				return performance.now() - started;
			};
			await time(20_000);
			const small = await time(20_000);
			const large = await time(80_000);
			expect(large, `t(4N)=${large.toFixed(1)} t(N)=${small.toFixed(1)}`).toBeLessThan(
				8 * small + 25,
			);
			expect(large).toBeLessThan(1000);
		});
	});

	describe('RCY-002/004 — a client ddo_map’s verbatim repeats', () => {
		test('2047 copies of one column build ONE ddo (was 2047 emissions per row)', async () => {
			const column = { tipo: GRANTED, parent: 'self', section_tipo: SECTION };
			const built = await stageOneShow(
				Array.from({ length: 2047 }, () => ({ ...column })),
				root,
			);
			expect(built.filter((ddo) => ddo.tipo === GRANTED)).toHaveLength(1);
		});

		test('only a VERBATIM repeat collapses: a copy that differs in anything is its own entry, as before', async () => {
			const built = await stageOneShow([
				{ tipo: GRANTED, parent: 'self', section_tipo: SECTION },
				{ tipo: GRANTED, parent: 'self', section_tipo: SECTION },
				{ tipo: GRANTED, parent: 'self', section_tipo: [SECTION] },
				{ tipo: GRANTED, parent: 'self', section_tipo: SECTION, mode: 'edit' },
			]);
			const granted = built.filter((ddo) => ddo.tipo === GRANTED);
			expect(granted).toHaveLength(3);
			expect(granted.map((ddo) => ddo.mode).sort()).toEqual(['edit', 'list', 'list']);
		});

		test('E2: every FRESH ddo build is charged before it runs — past the budget, refused typed', async () => {
			const distinct = Array.from({ length: 11 }, (_, index) => ({
				tipo: `test99999${index}`,
				parent: 'self',
			}));
			await expect(
				runWithRequestBudget(new RequestBudget(10), () => stageOneShow(distinct, root)),
			).rejects.toMatchObject({ code: 'request.budget_exceeded', details: { bound: 'work' } });
			// …and a map of verbatim repeats, collapsed to one entry, is one unit
			const repeated = Array.from({ length: 11 }, () => ({
				tipo: GRANTED,
				parent: 'self',
				section_tipo: SECTION,
			}));
			const budget = new RequestBudget(10);
			await runWithRequestBudget(budget, () => stageOneShow(repeated, root));
			expect(budget.spent).toBe(1);
		});
	});

	describe('RCY-003 — a parent’s configured targets', () => {
		test('resolved ONCE per (parent, section) however many grandchildren name it', async () => {
			const spy = spyOn(build, 'getElementTargetSectionTipos');
			try {
				const map = [
					{ tipo: PORTAL, parent: 'self', section_tipo: SECTION },
					...Array.from({ length: 200 }, (_, index) => ({
						tipo: GRANTED,
						parent: PORTAL,
						label: `g${index}`,
					})),
				];
				await stageOneShow(map, root);
				const forPortal = spy.mock.calls.filter((call) => call[0] === PORTAL);
				expect(forPortal).toHaveLength(1);
			} finally {
				spy.mockRestore();
			}
		});

		test('and only for a JUDGED parent: an unreadable parent builds no config at all', async () => {
			const spy = spyOn(build, 'getElementTargetSectionTipos');
			try {
				const map = [
					{ tipo: DENIED, parent: 'self', section_tipo: SECTION },
					{ tipo: GRANTED, parent: DENIED },
				];
				const built = await stageOneShow(map, nonAdmin);
				expect(spy.mock.calls.filter((call) => call[0] === DENIED)).toHaveLength(0);
				// the grandchild under it is unjudgeable → dropped
				expect(built.filter((ddo) => ddo.parent === DENIED)).toHaveLength(0);
			} finally {
				spy.mockRestore();
			}
		});

		test('one memo per REQUEST: two stage-1 builds of one request share the parent build', async () => {
			const spy = spyOn(build, 'getElementTargetSectionTipos');
			try {
				const map = [
					{ tipo: PORTAL, parent: 'self', section_tipo: SECTION },
					{ tipo: GRANTED, parent: PORTAL },
				];
				await runWithRequestBudget(new RequestBudget(), async () => {
					await stageOneShow(map, root);
					await stageOneShow(map, root);
				});
				expect(spy.mock.calls.filter((call) => call[0] === PORTAL)).toHaveLength(1);
			} finally {
				spy.mockRestore();
			}
		});
	});

	describe('RCY-010 — an SQO’s repeated sections and the search key', () => {
		/** A relation leaf on test3's portal with `count` locators, over `copies` × test3. */
		const relationSqo = (copies: number, count: number) => ({
			section_tipo: Array.from({ length: copies }, () => SECTION),
			limit: 10,
			filter: {
				$and: [
					{
						format: 'relation',
						path: [{ section_tipo: SECTION, component_tipo: PORTAL }],
						q: Array.from({ length: count }, (_, index) => ({
							section_tipo: SECTION,
							section_id: index + 1,
						})),
					},
				],
			},
		});

		test('the client door dedupes section_tipo (first-seen order)', () => {
			const sqo = sanitizeClientSqo({
				section_tipo: [...Array(2000).fill(SECTION), 'test1', SECTION],
			});
			expect(sqo.section_tipo).toEqual([SECTION, 'test1']);
		});

		test('the per-section key is asked once per search: grant calls do not grow with copies or locators', async () => {
			const calls = spyOn(componentKey, 'searchComponentReadable');
			try {
				const count = async (copies: number, locators: number): Promise<number> => {
					calls.mockClear();
					await runWithRequestBudget(new RequestBudget(), () =>
						withLangs(() =>
							buildSearchSql(relationSqo(copies, locators) as never, { principal: root }),
						),
					);
					return calls.mock.calls.length;
				};
				const base = await count(1, 10);
				expect(base).toBeGreaterThan(0);
				// 500 copies of the section and 40× the locators: the same verdicts
				expect(await count(500, 400)).toBe(base);
			} finally {
				calls.mockRestore();
			}
		});

		test('E2: every locator × keyed section is charged before the key work — past the budget, refused typed', async () => {
			await expect(
				runWithRequestBudget(new RequestBudget(100), () =>
					withLangs(() => buildSearchSql(relationSqo(1, 200) as never, { principal: root })),
				),
			).rejects.toMatchObject({ code: 'request.budget_exceeded', details: { bound: 'work' } });
		});
	});
});
