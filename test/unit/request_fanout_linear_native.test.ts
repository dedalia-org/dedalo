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
 *  - RCY-002/004 a client ddo_map's repeats collapse before work (from_rqo.ts; since
 *    RCZ-001/005 every copy of one column identity, not only a verbatim one —
 *    request_inner_fanout_native)
 *  - RCY-010 an SQO's repeated sections are one section, and the search key's
 *    per-section verdicts are asked once per search, not per leaf × locator (conform.ts)
 *  - RCY-003 a parent's configured targets resolve once, only for a judged parent (from_rqo.ts)
 *  - E2 the stage-1 build charges the request budget per fresh ddo
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	REQUEST_CONFIG_BUILD_UNITS,
	RequestBudget,
	runWithRequestBudget,
} from '../../src/core/api/request_budget.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { getModelByTipo, getRecursiveChildrenTipos } from '../../src/core/ontology/resolver.ts';
import * as build from '../../src/core/relations/request_config/build.ts';
import { resolveSectionMapGetDdoMap } from '../../src/core/relations/request_config/explicit.ts';
import {
	buildRequestConfigFromRqo,
	type RqoElement,
} from '../../src/core/relations/request_config/from_rqo.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import * as componentKey from '../../src/core/search/component_key.ts';
import { applyTemporalLiteralChanges } from '../../src/core/section/record/temporal.ts';
import * as permissions from '../../src/core/security/permissions.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	ACL_DENIED_COMPONENT,
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { assertLinear, assertLinearAsync } from '../helpers/linear_timing.ts';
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
				assertLinear(
					`temporal mint (${options.lang})`,
					(size) => Array.from({ length: size }, () => ({ value: 'a' })),
					(entries) => applyTemporalLiteralChanges(entries, [], options),
					2_000,
					1 << 18,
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

		test('E2: one unit per item, charged before the mint — one short of N is refused typed', () => {
			const entries = Array.from({ length: 500 }, () => ({ value: 'a' }));
			expect(() =>
				runWithRequestBudget(new RequestBudget(499), () =>
					applyTemporalLiteralChanges(entries, [], PLAIN),
				),
			).toThrow(expect.objectContaining({ code: 'request.budget_exceeded' }));
			const budget = new RequestBudget(500);
			runWithRequestBudget(budget, () => applyTemporalLiteralChanges(entries, [], PLAIN));
			expect(budget.spent).toBe(500);
		});
	});

	describe('RCY-006 — a get_ddo_map directive', () => {
		const directive = (size: number) => ({
			model: 'section_map',
			columns: Array.from({ length: size }, () => ({ path: ['default', 'term'] })),
		});

		test('N copies of one column cost linear time and add nothing (one ddo, one section)', async () => {
			const one = await resolveSectionMapGetDdoMap('dd623', 'dd623', directive(1));
			// floor: the section map really resolves the column (else the leg is vacuous)
			expect(one).toHaveLength(1);
			expect(one[0]?.section_tipo).toBe('dd623');
			const many = await resolveSectionMapGetDdoMap('dd623', 'dd623', directive(2048));
			expect(many).toEqual(one);
			for (const ddo of many) expect(ddo.section_tipo).toBe('dd623');
			await assertLinearAsync(
				'get_ddo_map directive',
				(size) => resolveSectionMapGetDdoMap('dd623', 'dd623', directive(size)),
				20_000,
			);
		});
	});

	test('RCY-006 E2: the directive charges targets × DISTINCT columns, before the build', async () => {
		const budget = new RequestBudget(10);
		await runWithRequestBudget(budget, () =>
			resolveSectionMapGetDdoMap('dd623', 'dd623', {
				model: 'section_map',
				columns: Array.from({ length: 2048 }, () => ({ path: ['default', 'term'] })),
			}),
		);
		expect(budget.spent).toBe(1); // 1 target × 1 distinct column (was 2048)
		await expect(
			runWithRequestBudget(new RequestBudget(0), () =>
				resolveSectionMapGetDdoMap('dd623', 'dd623', {
					model: 'section_map',
					columns: [{ path: ['default', 'term'] }],
				}),
			),
		).rejects.toMatchObject({ code: 'request.budget_exceeded' });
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

		test('not only a VERBATIM repeat: a copy differing in presentation or section spelling is the SAME column (RCZ-001/005)', async () => {
			const built = await stageOneShow([
				{ tipo: GRANTED, parent: 'self', section_tipo: SECTION },
				{ tipo: GRANTED, parent: 'self', section_tipo: SECTION },
				{ tipo: GRANTED, parent: 'self', section_tipo: [SECTION] },
				// differs in a PRESENTATION key (a client's `mode` is no longer one — RCY-032,
				// client_mode_flip_native: a section column's mode is the server's)
				{ tipo: GRANTED, parent: 'self', section_tipo: SECTION, view: 'mini' },
			]);
			const granted = built.filter((ddo) => ddo.tipo === GRANTED);
			// one identity (tipo, parent, judged mode): the FIRST copy's keys
			expect(granted).toHaveLength(1);
			expect(granted[0]?.view).toBeUndefined();
			// request_inner_fanout_native holds the class (1000 varied copies, unions, parents)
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

		/**
		 * getElementTargetSectionTipos calls (`tipo@section`) while staging `map`. The
		 * non-admin reads only test92 at test3; `alsoReadable` (`section/tipo`) widens
		 * that for one leg — the PORTAL a nested parent hangs from must be readable,
		 * or its refusal proves nothing about the parent under it.
		 */
		const buildsWhileStaging = async (
			map: unknown[],
			principal: Principal,
			alsoReadable: readonly string[] = [],
		) => {
			const spy = spyOn(build, 'getElementTargetSectionTipos');
			const original = permissions.ddoIsAuthorized;
			const authorize = spyOn(permissions, 'ddoIsAuthorized').mockImplementation(
				async (who, section, tipo) =>
					alsoReadable.includes(`${section}/${tipo}`) || original(who, section, tipo),
			);
			try {
				const built = await stageOneShow(map, principal);
				const calls = spy.mock.calls.map((call) => `${call[0]}@${call[1]}`);
				return { built, calls };
			} finally {
				spy.mockRestore();
				authorize.mockRestore();
			}
		};

		// A parent is judged as its OWN ddo is: a nested parent at its parent's targets
		// (PORTAL test80 → test3, where the non-admin cannot read DENIED). One portal
		// hop is no way around the refusal, whatever the nested parent declares.
		for (const [label, nested] of [
			['undeclared', { tipo: DENIED, parent: PORTAL }],
			['declared [test3]', { tipo: DENIED, parent: PORTAL, section_tipo: [SECTION] }],
		] as const) {
			test(`a NESTED parent (${label}) unreadable at its real section builds nothing; its children drop`, async () => {
				const { built, calls } = await buildsWhileStaging(
					[
						{ tipo: PORTAL, parent: 'self', section_tipo: SECTION },
						nested,
						{ tipo: GRANTED, parent: DENIED },
					],
					nonAdmin,
					[`${SECTION}/${PORTAL}`],
				);
				expect(calls.filter((call) => call.startsWith(`${DENIED}@`))).toEqual([]);
				expect(built.filter((ddo) => ddo.parent === DENIED)).toEqual([]);
				// controls: the portal (readable) is served; the undeclared parent was judged
				// at the portal's targets (built), the declared one at its own section
				expect(built.map((ddo) => ddo.tipo)).toContain(PORTAL);
				expect(calls.includes(`${PORTAL}@${SECTION}`)).toBe(!('section_tipo' in nested));
			});
		}

		// Every spelling of a DIRECT child is judged at the read section.
		for (const [label, direct] of [
			["parent 'self', no section", { tipo: DENIED, parent: 'self' }],
			["parent 'self', section 'self'", { tipo: DENIED, parent: 'self', section_tipo: 'self' }],
			['parent = the read tipo', { tipo: DENIED, parent: SECTION }],
		] as const) {
			test(`a DIRECT parent (${label}) unreadable at the read builds nothing`, async () => {
				const { built, calls } = await buildsWhileStaging(
					[direct, { tipo: GRANTED, parent: DENIED }],
					nonAdmin,
				);
				expect(calls.filter((call) => call.startsWith(`${DENIED}@`))).toEqual([]);
				expect(built.filter((ddo) => ddo.parent === DENIED)).toEqual([]);
			});
		}

		test('a NESTED parent is built at ITS section (its parent’s target), never the read section', async () => {
			// test62 is a portal of test3 targeting test65: a parent nested under it
			// stands at test65 — built there, and its child survives.
			const { built, calls } = await buildsWhileStaging(
				[
					{ tipo: 'test62', parent: 'self', section_tipo: SECTION },
					{ tipo: PORTAL, parent: 'test62' },
					{ tipo: GRANTED, parent: PORTAL },
				],
				root,
			);
			expect(calls).toContain('test62@test3');
			expect(calls.filter((call) => call.startsWith(`${PORTAL}@`))).toEqual([`${PORTAL}@test65`]);
			expect(built.filter((ddo) => ddo.tipo === GRANTED && ddo.parent === PORTAL)).toHaveLength(1);
		});

		test('non-admin: a nested parent readable ONLY at its real section is admitted there (never judged at the read)', async () => {
			// test62 (test3 → test65) readable at test3; PORTAL readable at test65 but
			// NOT at test3; GRANTED readable at PORTAL's targets (test3). Judged at the
			// read section, PORTAL was refused and GRANTED dropped (34dd5cffad).
			const { built, calls } = await buildsWhileStaging(
				[
					{ tipo: 'test62', parent: 'self', section_tipo: SECTION },
					{ tipo: PORTAL, parent: 'test62' },
					{ tipo: GRANTED, parent: PORTAL },
				],
				nonAdmin,
				[`${SECTION}/test62`, `test65/${PORTAL}`],
			);
			expect(await permissions.ddoIsAuthorized(nonAdmin, SECTION, PORTAL)).toBe(false);
			expect(calls.filter((call) => call.startsWith(`${PORTAL}@`))).toEqual([`${PORTAL}@test65`]);
			expect(built.filter((ddo) => ddo.tipo === GRANTED && ddo.parent === PORTAL)).toHaveLength(1);
		});

		test('a NESTED parent declaring several sections is built at each ADMITTED one only (targets unioned)', async () => {
			// PORTAL under test62 (test3 → test65), declaring [test3, test65]; the
			// non-admin reads it at test65 only
			const map = [
				{ tipo: 'test62', parent: 'self', section_tipo: SECTION },
				{ tipo: PORTAL, parent: 'test62', section_tipo: [SECTION, 'test65'] },
				{ tipo: GRANTED, parent: PORTAL },
			];
			const narrowed = await buildsWhileStaging(map, nonAdmin, [
				`${SECTION}/test62`,
				`test65/${PORTAL}`,
			]);
			expect(narrowed.calls.filter((call) => call.startsWith(`${PORTAL}@`))).toEqual([
				`${PORTAL}@test65`,
			]);
			// control: root is admitted at both — both built
			const both = await buildsWhileStaging(map, root);
			expect(both.calls.filter((call) => call.startsWith(`${PORTAL}@`)).sort()).toEqual([
				`${PORTAL}@${SECTION}`,
				`${PORTAL}@test65`,
			]);
		});

		test("a section's DIRECT child is built once, at the section its rows are read from, whatever it declares (RCY-007)", async () => {
			// a direct column is emitted from each row's own record (read_source.ts
			// emitRow): declaring test65 too adds no build there — it is judged at the
			// row section at emission (the column gate), never read from test65
			const map = [
				{ tipo: PORTAL, parent: 'self', section_tipo: [SECTION, 'test65'] },
				{ tipo: GRANTED, parent: PORTAL },
			];
			const { calls } = await buildsWhileStaging(map, root);
			expect(calls.filter((call) => call.startsWith(`${PORTAL}@`))).toEqual([
				`${PORTAL}@${SECTION}`,
			]);
		});

		test('a parent chain that LOOPS resolves nothing (and terminates)', async () => {
			const { built, calls } = await buildsWhileStaging(
				[
					{ tipo: PORTAL, parent: 'test62' },
					{ tipo: 'test62', parent: PORTAL },
					{ tipo: GRANTED, parent: PORTAL },
				],
				root,
			);
			expect(calls).toEqual([]);
			expect(built.filter((ddo) => ddo.tipo === GRANTED)).toEqual([]);
		});

		test('a parent deeper than emission goes is not judged (RDA-155): no walk up an N-long chain per ddo', async () => {
			const { MAX_DDO_DEPTH } = await import('../../src/core/relations/element_node.ts');
			const tipos = (await getRecursiveChildrenTipos(SECTION)).filter(
				(tipo) => tipo !== PORTAL && tipo !== GRANTED,
			);
			const components: string[] = [];
			for (const tipo of tipos) {
				if ((await getModelByTipo(tipo))?.startsWith('component_') === true) components.push(tipo);
				if (components.length === MAX_DDO_DEPTH + 1) break;
			}
			expect(components).toHaveLength(MAX_DDO_DEPTH + 1); // FLOOR
			/** GRANTED under PORTAL, itself under `above` nested ddos. */
			const leafBuilt = async (above: number) => {
				const chain = components.slice(0, above);
				const map = [
					...chain.map((tipo, index) => ({
						tipo,
						parent: chain[index - 1] ?? 'self',
						section_tipo: SECTION,
					})),
					{ tipo: PORTAL, parent: chain.at(-1) ?? 'self', section_tipo: SECTION },
					{ tipo: GRANTED, parent: PORTAL },
				];
				const { built, calls } = await buildsWhileStaging(map, root);
				return { kept: built.some((ddo) => ddo.tipo === GRANTED), builds: calls.length };
			};
			expect(await leafBuilt(3)).toEqual({ kept: true, builds: 1 });
			expect(await leafBuilt(MAX_DDO_DEPTH + 1)).toEqual({ kept: false, builds: 0 });
		});

		test('E2: the parent build is charged ONCE (REQUEST_CONFIG_BUILD_UNITS), before it runs', async () => {
			const map = [
				{ tipo: PORTAL, parent: 'self', section_tipo: SECTION },
				...Array.from({ length: 5 }, (_, index) => ({
					tipo: GRANTED,
					parent: PORTAL,
					label: `g${index}`,
				})),
			];
			const budget = new RequestBudget();
			await runWithRequestBudget(budget, () => stageOneShow(map, root));
			// two fresh ddo builds (the five label-varied grandchildren are ONE identity,
			// collapsed before any work — RCZ-001/005) + ONE parent build
			expect(budget.spent).toBe(2 + REQUEST_CONFIG_BUILD_UNITS);
			const spy = spyOn(build, 'getElementTargetSectionTipos');
			try {
				await expect(
					runWithRequestBudget(new RequestBudget(REQUEST_CONFIG_BUILD_UNITS), () =>
						stageOneShow(map, root),
					),
				).rejects.toMatchObject({ code: 'request.budget_exceeded' });
				expect(spy.mock.calls.filter((call) => call[0] === PORTAL)).toHaveLength(0);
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

		const rootKeySqo = (leaves: number) => ({
			section_tipo: [SECTION, 'test1', 'test65'],
			limit: 10,
			filter: {
				$or: Array.from({ length: leaves }, (_, index) => ({
					q: `v${index}`,
					path: [{ section_tipo: SECTION, component_tipo: 'test52' }],
				})),
			},
		});
		const rootKeyCalls = async (leaves: number, budget: RequestBudget) => {
			const calls = spyOn(componentKey, 'searchComponentReadable');
			try {
				const outcome = await runWithRequestBudget(budget, () =>
					withLangs(() => buildSearchSql(rootKeySqo(leaves) as never, { principal: root })),
				).then(
					() => 'built',
					(error: { code?: string; details?: { bound?: string } }) =>
						`${error.code}:${error.details?.bound}`,
				);
				return { outcome, calls: calls.mock.calls.length };
			} finally {
				calls.mockRestore();
			}
		};

		test('the ROOT key is asked once per (search, component): 50 leaves cost the grant calls of one', async () => {
			const one = await rootKeyCalls(1, new RequestBudget());
			expect(one).toEqual({ outcome: 'built', calls: expect.any(Number) });
			expect(one.calls).toBeGreaterThan(0);
			expect((await rootKeyCalls(50, new RequestBudget())).calls).toBe(one.calls);
		});

		test('E2: the root key charges its mains BEFORE the grant work — a budget under them refuses typed, no grant asked', async () => {
			expect(await rootKeyCalls(1, new RequestBudget(2))).toEqual({
				outcome: 'request.budget_exceeded:work',
				calls: 0,
			});
			// control: exactly the mains is enough for one leaf
			expect((await rootKeyCalls(1, new RequestBudget(3))).outcome).toBe('built');
		});

		test('the EXPLICIT from_component key is asked once per (section, component): calls do not grow with locators', async () => {
			const explicitSqo = (count: number) => {
				const sqo = relationSqo(1, count);
				const leaf = sqo.filter.$and[0] as { q: Record<string, unknown>[] };
				for (const locator of leaf.q) locator.from_component_tipo = PORTAL;
				return sqo;
			};
			const calls = spyOn(componentKey, 'searchComponentReadable');
			try {
				const count = async (locators: number): Promise<number> => {
					calls.mockClear();
					await runWithRequestBudget(new RequestBudget(), () =>
						withLangs(() => buildSearchSql(explicitSqo(locators) as never, { principal: root })),
					);
					return calls.mock.calls.length;
				};
				const base = await count(10);
				expect(base).toBeGreaterThan(0);
				expect(await count(400)).toBe(base);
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
