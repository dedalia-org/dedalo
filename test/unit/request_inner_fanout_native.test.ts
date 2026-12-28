/**
 * THE INNER FAN-OUTS ARE LINEAR AND CHARGED — Phase C re-audit, workstream Z3
 * (class K1: the E2 budget was charged at the DOORS, not at the inner loops
 * that grow with input).
 *
 * Each leg measures an OUTCOME — a count of builds / tokens / columns, or the
 * time at 4N against N (a quadratic loop is 16×, linear 4×; test/helpers/
 * linear_timing.ts) — never a spelling.
 *
 * Legs:
 *  - RCZ-001/005 a client map collapses to ONE column per identity (tipo,
 *    parent, judged mode), sections unioned — whatever presentation, limit,
 *    junk key or section spelling its copies vary (from_rqo.ts)
 *  - RCZ-003 the ModeJudge walk is linear in the map (from_rqo.ts)
 *  - RCZ-006 an owner's declared modes are built once per REQUEST across every
 *    target of a component-sourced read, charged REQUEST_CONFIG_BUILD_UNITS
 *  - RCZ-020 a many-row target section keeps no 'edit' column
 *  - RCZ-007 placeholder substitution is one pass; the named collector is
 *    capped; a keyed relation leaf binds each section's IN list once
 *    (params.ts, conform.ts, builder_referenced_by.ts)
 *  - RCZ-004 one relation set_data and one children change list are linear
 *    (relations/save.ts, relations/children_write.ts)
 *  - RCZ-099/109 an ORDER of several entries on one tipo / through one hop runs:
 *    one alias per distinct sort expression, hop ACL bound only for an emitted
 *    join (search/sql_assembler.ts) — the assembler's own statement, executed
 *  - RCZ-100 picker text that is no date drops the date clause, never 503s the
 *    whole picker search; '-200' is a signed year (search/builders/builder_date.ts)
 *  - RCZ-101 a relation_index '*'/'!*' leaf whose step omits section_tipo still
 *    renders (search/builders/builder_relation_index.ts)
 *  - RCZ-091 one request notes a refusal ONCE however many leaves repeat it, and
 *    a hop's target build runs once per request, charged (security/frontier_scope.ts,
 *    search/hop_scope.ts)
 *  - RCZ-090 a references leaf judges its targets through the BATCHED host door
 *    (search/builders/builder_references.ts)
 *  - RCZ-001/005 remainder (owner ruling 2026-12-17): every emitted item is charged
 *    by its WEIGHT (estimated bytes / SERVER_REQUEST_EMIT_BYTES_PER_UNIT) as it enters
 *    the response; a backlink scan is charged before it runs (resolve/emission_budget.ts,
 *    components/component_inverse/emit.ts)
 *  - RCZ-024 the MCP tool door (both transports): every array of every tool's
 *    input declares a maximum; the arguments pass the structural walk before zod;
 *    a search resolves each distinct label once, charged (ai/mcp/)
 *
 * Mutants (each red, proven while writing): raw-JSON collapse key → A legs;
 * `new Set(seen)` per step / no depth cap → B; declared modes memoized per judge
 * (no memoizedInRequest) → C count; isEditColumn without oneRow → D; replaceAll
 * per token → E timing; per-locator componentInList → E count; per-element
 * length-1 door / `find` dedup → F timing; filter-per-remove → F children.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { pickUnambiguous, resolveFieldCandidates } from '../../src/ai/mcp/label_resolution.ts';
import { getToolSpec, runTool, TOOL_REGISTRY } from '../../src/ai/mcp/registry.ts';
import { utilsApiActions } from '../../src/core/api/handlers/dd_utils_api.ts';
import { readRaw } from '../../src/core/api/handlers/read_raw.ts';
import {
	REQUEST_CONFIG_BUILD_UNITS,
	RequestBudget,
	runWithRequestBudget,
} from '../../src/core/api/request_budget.ts';
import {
	boundedInverseEntries,
	INVERSE_SCAN_UNITS,
} from '../../src/core/components/component_inverse/emit.ts';
import * as matrixModule from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { memoizedReadMatrixRecord, runWithRecordMemo } from '../../src/core/db/record_memo.ts';
import { getOrderedSubtree } from '../../src/core/ontology/resolver.ts';
import {
	type ChildRef,
	desiredChildren,
	type HostContext,
} from '../../src/core/relations/children_write.ts';
import { mergeCallerEntries } from '../../src/core/relations/dataframe.ts';
import { assertParentLinksAcyclic } from '../../src/core/relations/parent.ts';
import * as build from '../../src/core/relations/request_config/build.ts';
import {
	buildRequestConfigFromRqo,
	buildTargetSectionShowMapFromRqo,
	newStageOneTargetsScope,
	type RqoElement,
} from '../../src/core/relations/request_config/from_rqo.ts';
import * as ownConfig from '../../src/core/relations/request_config/own_config.ts';
import { adoptStoredLocatorIds, validateRelationInserts } from '../../src/core/relations/save.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import {
	emissionBytesPerUnit,
	estimatedJsonBytes,
} from '../../src/core/resolve/emission_budget.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { normalizeDateQ } from '../../src/core/search/builders/builder_date.ts';
import * as componentKey from '../../src/core/search/component_key.ts';
import { combineSectionConditions } from '../../src/core/search/conform.ts';
import {
	MAX_STATEMENT_PARAMS,
	NamedTokenCollector,
	ParamsCollector,
	referencedTokenValues,
} from '../../src/core/search/params.ts';
import * as searchRelated from '../../src/core/search/search_related.ts';
import { readSection } from '../../src/core/section/read.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { assertItemLaneTargets } from '../../src/core/section/record/item_lanes.ts';
import type { AppliedRemove, SaveUnit } from '../../src/core/section/record/save_admission.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	applyDeltaLoop,
	type DeltaPorts,
	releasedByReplace,
} from '../../src/core/section/record/save_delta.ts';
import { cascadeAppliedRemoves } from '../../src/core/section/record/save_frames.ts';
import { prefetchRecords, recordLoaderCacheSize } from '../../src/core/section/record_loader.ts';
import { addedRelationLocators } from '../../src/core/security/added_relation_locators.ts';
import {
	currentFrontierRefusals,
	frontierRefusalsNoted,
} from '../../src/core/security/frontier_scope.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import * as recordScope from '../../src/core/security/record_scope.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { assertLinear, assertLinearAsync } from '../helpers/linear_timing.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = ACL_GRANTED_SECTION; // test3
const GRANTED = ACL_GRANTED_COMPONENT; // test92
/** test3's component_portal (configured targets of its own). */
const PORTAL = 'test80';
/** Where the RCZ-004 loops' OUTCOME is judged; their timing is assertLinearAsync's. */
const FIXED_SIZES = [2, 3, 5, 10, 25, 50, 100, 250, 500, 1000, 2000];
const listElement: RqoElement = { kind: 'section', tipo: SECTION, mode: 'list' };

let root: Principal;
let nonAdmin: Principal;
beforeAll(async () => {
	await installAclIdentityFixture();
	root = await resolvePrincipal(-1);
	nonAdmin = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
});
afterAll(async () => {
	await removeAclIdentityFixture();
});

const withLangs = <T>(fn: () => Promise<T>): Promise<T> =>
	runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, fn);

/** Stage 1's show map for a client map on `element` (as root). */
async function stageOneShow(
	ddoMap: unknown[],
	element: RqoElement = listElement,
): Promise<Record<string, unknown>[]> {
	const rqo = {
		source: { tipo: element.tipo, section_tipo: element.tipo, mode: element.mode },
		show: { ddo_map: ddoMap },
	};
	const items = await withLangs(() => buildRequestConfigFromRqo(rqo, element, root));
	return (items?.[0]?.show.ddo_map ?? []) as unknown as Record<string, unknown>[];
}

describe('RCZ-001/005 — one column per identity', () => {
	test('copies varying only in presentation, limit or junk are ONE column (was one per copy)', async () => {
		const built = await stageOneShow(
			Array.from({ length: 1000 }, (_, index) => ({
				tipo: GRANTED,
				parent: 'self',
				section_tipo: SECTION,
				view: `v${index}`,
				limit: 1 + index,
				[`junk${index}`]: index,
			})),
		);
		const columns = built.filter((ddo) => ddo.tipo === GRANTED);
		expect(columns).toHaveLength(1);
		// the FIRST copy's keys win
		expect(columns[0]?.view).toBe('v0');
	});

	test('section spellings and junk modes collapse after the build: one column, sections unioned', async () => {
		const built = await stageOneShow([
			{ tipo: GRANTED, parent: 'self', section_tipo: SECTION },
			{ tipo: GRANTED, parent: 'self', section_tipo: [SECTION] },
			{ tipo: GRANTED, parent: 'self', section_tipo: [SECTION, 'test65'] },
			{ tipo: GRANTED, parent: 'self', section_tipo: [SECTION, 'test1'] },
			...Array.from({ length: 50 }, (_, index) => ({
				tipo: GRANTED,
				parent: 'self',
				section_tipo: SECTION,
				mode: `junk${index}`, // judged 'list': the same column
			})),
		]);
		const columns = built.filter((ddo) => ddo.tipo === GRANTED);
		expect(columns).toHaveLength(1);
		expect(new Set([columns[0]?.section_tipo].flat())).toEqual(
			new Set([SECTION, 'test65', 'test1']),
		);
		expect(columns[0]?.mode).toBe('list');
	});

	test('control: distinct PARENTS stay distinct columns', async () => {
		const built = await stageOneShow([
			{ tipo: PORTAL, parent: 'self', section_tipo: SECTION },
			{ tipo: 'test62', parent: 'self', section_tipo: SECTION },
			{ tipo: GRANTED, parent: PORTAL, section_tipo: SECTION },
			{ tipo: GRANTED, parent: 'test62', section_tipo: 'test65' },
		]);
		expect(built.filter((ddo) => ddo.tipo === GRANTED)).toHaveLength(2);
	});
});

/** The test TLD's component tipos with their section (the suite's own fixture TLD). */
async function testComponents(): Promise<{ tipo: string; section: string }[]> {
	const rows = await sql<{ tipo: string; section: string }[]>`
		SELECT c.tipo, s.tipo AS section
		FROM dd_ontology c JOIN dd_ontology s ON s.tipo = c.parent
		WHERE c.tld = 'test' AND c.model LIKE 'component_%' AND s.model = 'section'
		ORDER BY c.tipo`;
	return [...rows];
}

describe('RCZ-003 — the ModeJudge walk is linear', () => {
	let components: { tipo: string; section: string }[] = [];
	beforeAll(async () => {
		components = await testComponents();
	});

	/** A linear parent chain of `n` distinct components, each asking for 'edit'. */
	const chain = (n: number) => {
		// a clamped chain would time N against N, not 4N: refuse it loudly
		if (n > components.length)
			throw new Error(`chain(${n}) exceeds ${components.length} components`);
		return components.slice(0, n).map((component, index) => ({
			tipo: component.tipo,
			parent: index === 0 ? 'self' : components[index - 1]?.tipo,
			section_tipo: component.section,
			mode: 'edit',
		}));
	};

	test('a deep chain of edit ddos costs O(N): t(4N) < 8 × t(N)', async () => {
		const size = Math.floor(components.length / 4);
		expect(size).toBeGreaterThanOrEqual(30);
		// the own-config builds are RCZ-006's (counted below): stubbed here so only the walk is timed
		const own = spyOn(ownConfig, 'resolveOwnRequestConfig').mockImplementation(async () => []);
		try {
			await assertLinearAsync(
				'ModeJudge chain',
				(n) => runWithRequestBudget(new RequestBudget(), () => stageOneShow(chain(n))),
				size,
				components.length, // the chain is bounded by the components that exist: 4N must fit
			);
		} finally {
			own.mockRestore();
		}
	});

	test('a ddo deeper than MAX_DDO_DEPTH is judged list without a walk (one within it keeps a declared edit)', async () => {
		// every owner DECLARES every chain tipo in 'edit': only the depth bound can say list
		const declaresAll = [
			{
				show: { ddo_map: components.map((component) => ({ tipo: component.tipo, mode: 'edit' })) },
			},
		];
		const own = spyOn(ownConfig, 'resolveOwnRequestConfig').mockImplementation(
			async () => declaresAll as never,
		);
		try {
			const built = await runWithRequestBudget(new RequestBudget(), () => stageOneShow(chain(30)));
			const modeOf = (index: number) =>
				built.find((ddo) => ddo.tipo === components[index]?.tipo)?.mode;
			expect(modeOf(5)).toBe('edit'); // control: within the bound, declared → kept
			expect(modeOf(29)).toBe('list');
			// owners asked: at most the ancestors within the depth bound of each ddo, each once
			const owners = new Set(
				own.mock.calls.map((call) => `${call[0].tipo}@${call[0].sectionTipo}`),
			);
			expect(own.mock.calls.length).toBe(owners.size);
		} finally {
			own.mockRestore();
		}
	});
});

describe('RCZ-006 — an owner’s declared modes are built once per request, charged', () => {
	const TARGETS = [SECTION, 'test65', 'test1', 'test2'];
	const map = [
		{ tipo: PORTAL, parent: 'self', section_tipo: SECTION },
		{ tipo: GRANTED, parent: PORTAL, section_tipo: SECTION, mode: 'edit' },
	];
	const perTarget = async () => {
		const scope = newStageOneTargetsScope();
		const rqo = {
			source: { tipo: 'test62', section_tipo: SECTION, mode: 'list' },
			sqo: { section_tipo: TARGETS },
			show: { ddo_map: map },
		};
		for (const target of TARGETS) {
			await withLangs(() =>
				buildTargetSectionShowMapFromRqo(
					rqo,
					{ kind: 'section', tipo: target, mode: 'list' },
					root,
					scope,
				),
			);
		}
	};

	test('T targets ask the parent owner ONCE (was once per target), charged REQUEST_CONFIG_BUILD_UNITS', async () => {
		const own = spyOn(ownConfig, 'resolveOwnRequestConfig');
		try {
			const budget = new RequestBudget();
			await runWithRequestBudget(budget, perTarget);
			// control: the read really judged the nested edit child at every target
			expect(own.mock.calls.length).toBeGreaterThan(TARGETS.length);
			const forPortal = own.mock.calls.filter((call) => call[0].tipo === PORTAL);
			expect(forPortal).toHaveLength(1);
			expect(budget.spent).toBeGreaterThanOrEqual(REQUEST_CONFIG_BUILD_UNITS);
		} finally {
			own.mockRestore();
		}
	});

	test('a budget under one owner build refuses typed BEFORE the build runs', async () => {
		const own = spyOn(ownConfig, 'resolveOwnRequestConfig');
		try {
			await expect(
				runWithRequestBudget(new RequestBudget(REQUEST_CONFIG_BUILD_UNITS - 1), perTarget),
			).rejects.toMatchObject({ code: 'request.budget_exceeded', details: { bound: 'work' } });
			expect(own.mock.calls.filter((call) => call[0].tipo === PORTAL)).toHaveLength(0);
		} finally {
			own.mockRestore();
		}
	});
});

describe('RCZ-020 — a many-row target section keeps no edit column', () => {
	const column = [{ tipo: GRANTED, parent: 'self', section_tipo: SECTION, mode: 'edit' }];
	const modeAt = async (element: RqoElement) =>
		(await stageOneShow(column, element)).find((ddo) => ddo.tipo === GRANTED)?.mode;

	test('one-row section edit read: the direct column keeps edit (control)', async () => {
		expect(await modeAt({ kind: 'section', tipo: SECTION, mode: 'edit' })).toBe('edit');
	});

	test('many-row (a component-sourced read asking > 1 row): list', async () => {
		expect(await modeAt({ kind: 'section', tipo: SECTION, mode: 'edit', manyRows: true })).toBe(
			'list',
		);
	});

	/** The modes test92's cells carry in a COMPONENT-sourced edit read of test3 asking `limit` rows. */
	const cellModes = async (limit: number | undefined) => {
		const rqo = {
			action: 'read',
			source: {
				action: 'search',
				model: 'component_portal',
				tipo: PORTAL,
				section_tipo: SECTION,
				mode: 'edit',
			},
			sqo: { section_tipo: [SECTION], ...(limit === undefined ? {} : { limit }) },
			show: { ddo_map: [{ tipo: GRANTED, parent: PORTAL, section_tipo: SECTION, mode: 'edit' }] },
		};
		const result = await withLangs(() => readSection(rqo as never, root));
		const cells = ((result.data ?? []) as { tipo?: string; mode?: string }[]).filter(
			(item) => item.tipo === GRANTED,
		);
		return [...new Set(cells.map((item) => item.mode))];
	};

	test('read.ts: a component-sourced edit read of 5 rows ships list cells; of 1 row, edit (control)', async () => {
		expect(await cellModes(5)).toEqual(['list']);
		expect(await cellModes(1)).toEqual(['edit']);
	});
});

describe('RCZ-007 — placeholder substitution is linear and capped', () => {
	/** One fragment carrying `n` tokens, as a relation leaf ORs its locators. */
	const fragment = (n: number) => {
		const tokenValues: Record<string, unknown> = {};
		const parts: string[] = [];
		for (let index = 1; index <= n; index += 1) {
			tokenValues[`_Qf${index}_`] = index;
			parts.push(`(r.target_section_id = _Qf${index}_::integer)`);
		}
		return { sentence: parts.join(' OR '), tokenValues };
	};

	test('one fragment of N tokens substitutes in O(sentence): t(4N) < 8 × t(N)', () => {
		assertLinear(
			'substitute',
			fragment,
			(input) => new ParamsCollector().substitute(input.sentence, input.tokenValues),
			500,
			MAX_STATEMENT_PARAMS / 4,
		);
	});

	test('the answer is the replaceAll rule’s: every occurrence of a token one $N, in map order', () => {
		const params = new ParamsCollector();
		const out = params.substitute('a=_Q1_ OR b=_Q2_ OR c=_Q1_ OR x_ab12_y', {
			_Q1_: 'one',
			_Q2_: 'two',
		});
		expect(out).toBe('a=$1 OR b=$2 OR c=$1 OR x_ab12_y');
		expect(params.toArray()).toEqual(['one', 'two']);
	});

	test('the NAMED collector is capped as the positional one is (it had no cap)', () => {
		const named = new NamedTokenCollector('RS1n');
		for (let index = 0; index < MAX_STATEMENT_PARAMS; index += 1) named.getPlaceholder(index);
		expect(() => named.getPlaceholder('one too many')).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	test('referencedTokenValues keeps exactly the referenced entries, in map order, linearly', () => {
		expect(
			referencedTokenValues('x = _RS1n2_ AND y = _RS1n10_', {
				_RS1n1_: 1,
				_RS1n2_: 2,
				_RS1n10_: 10,
			}),
		).toEqual({ _RS1n2_: 2, _RS1n10_: 10 });
		assertLinear(
			'referencedTokenValues',
			fragment,
			(input) => referencedTokenValues(input.sentence, input.tokenValues),
			500,
			MAX_STATEMENT_PARAMS / 4,
		);
	});

	test('a keyed relation leaf binds each section’s IN list ONCE, not once per locator', async () => {
		// a profile that hides one relation component of test3 and grants the rest
		const hidden = 'test88'; // one of test3's relation components
		const readable = spyOn(componentKey, 'searchComponentReadable').mockImplementation(
			async (_scope, _section, tipo) => tipo !== hidden,
		);
		const paramsFor = async (locators: number, repeat = 1) => {
			const sqo = {
				section_tipo: [SECTION],
				limit: 10,
				filter: {
					$and: [
						{
							format: 'relation',
							path: [{ section_tipo: SECTION, component_tipo: PORTAL }],
							q: Array.from({ length: locators * repeat }, (_, index) => ({
								section_tipo: 'test65',
								section_id: 1 + (index % locators),
							})),
						},
					],
				},
			};
			const built = await runWithRequestBudget(new RequestBudget(), () =>
				withLangs(() => buildSearchSql(sqo as never, { principal: nonAdmin })),
			);
			return built;
		};
		try {
			const ten = await paramsFor(10);
			const hundred = await paramsFor(100);
			// control: the key applies — the leaf carries the granted IN list
			expect(ten.sql).toContain('from_component_tipo IN (');
			// one token per locator field; the IN list's K tokens once: +90 locators → +180 params
			expect(hundred.params.length - ten.params.length).toBe(180);
			// RDA-136: and its TEXT once — it was written into every locator's condition,
			// so the statement grew by K names per locator with no bound parameter to count
			expect(hundred.sql.split('from_component_tipo IN (').length).toBe(2);
			// a locator sent four times is one condition
			const repeated = await paramsFor(100, 4);
			expect(repeated.sql).toBe(hundred.sql);
		} finally {
			readable.mockRestore();
		}
	});

	test('a referenced_by source section sent N times is authorized, keyed and written ONCE (RDA-200)', async () => {
		const readable = spyOn(componentKey, 'searchComponentReadable').mockResolvedValue(true);
		const build = async (sections: string[]) => {
			const budget = new RequestBudget();
			const leaf = { referenced_by: { section_tipo: sections } };
			const sqo = { section_tipo: [SECTION], limit: 10, filter: { $and: [leaf] } };
			const built = await runWithRequestBudget(budget, () =>
				withLangs(() => buildSearchSql(sqo as never, { principal: nonAdmin })),
			);
			return { ...built, spent: budget.spent };
		};
		try {
			const once = await build([SECTION]);
			expect(once.sql).toContain('from_component_tipo IN (');
			const many = await build(Array.from({ length: 1000 }, () => SECTION));
			expect(many.sql).toBe(once.sql);
			expect(many.params).toEqual(once.params);
			// the granted list is weighed, not the section alone
			expect(once.spent).toBeGreaterThan(5);
			expect(many.spent).toBe(once.spent);
		} finally {
			readable.mockRestore();
		}
	});

	test('sections sharing one component condition share ONE branch (RDA-200)', () => {
		let minted = 0;
		const sink = { tokenValues: {}, nextToken: () => `_Qf${++minted}_` };
		const shared = 'r.from_component_tipo IN (_K_::text)';
		const condition = combineSectionConditions(
			[
				['test3', shared],
				['test65', shared],
				['test2', ''],
				['test38', null],
			],
			sink,
		);
		expect(condition).toBe(
			`((r.section_tipo IN (_Qf1_::text, _Qf2_::text) AND ${shared}) OR (r.section_tipo = _Qf3_::text))`,
		);
		expect(sink.tokenValues).toEqual({ _Qf1_: 'test3', _Qf2_: 'test65', _Qf3_: 'test2' });
	});
});

describe('RCZ-004 — one relation set_data and one children change list are linear', () => {
	const locators = (n: number) =>
		Array.from({ length: n }, (_, index) => ({
			type: 'dd151',
			section_tipo: 'test65',
			section_id: index + 1,
			from_component_tipo: PORTAL,
		}));

	test('a set_data of N stored links (+ N duplicates) is judged in O(N): t(4N) < 8 × t(N)', async () => {
		const judge = async (n: number) => {
			const stored = locators(n);
			const { outcomes } = await validateRelationInserts([...stored, ...stored], {
				componentTipo: PORTAL,
				model: 'component_portal',
				hostSectionTipo: SECTION,
				hostSectionId: 1,
				translatable: false,
				lang: 'lg-nolan',
				existingItems: [],
				storedItems: stored,
				principal: root,
			});
			return outcomes;
		};
		// the outcome is the law's: every stored link accepted once, every repeat a duplicate
		// (judged at fixed sizes: how often the timed runs repeat is the machine's speed)
		for (const n of FIXED_SIZES) {
			const outcomes = await judge(n);
			expect(outcomes.filter((outcome) => outcome.status === 'accepted')).toHaveLength(n);
			expect(outcomes.filter((outcome) => outcome.code === 'duplicate')).toHaveLength(n);
		}
		await assertLinearAsync('validateRelationInserts', judge, 1000);
	});

	test('the item-language check of N named media items over N stored ones is O(N) (RDA-639)', () => {
		const law = { model: 'component_image', translatable: true, lane: 'lg-spa' };
		const at = { section_tipo: SECTION, section_id: 1, tipo: 'test26' };
		const make = (n: number) => {
			const items = Array.from({ length: n }, (_, index) => ({ id: index + 1, lang: 'lg-spa' }));
			return { items, changes: [{ action: 'set_data', value: items }] };
		};
		const { items, changes } = make(3);
		// the law still judges: another lane's item is refused
		expect(() =>
			assertItemLaneTargets(
				law,
				[...items, { id: 9, lang: 'lg-eng' }],
				[{ action: 'update', id: 9 }],
				at,
			),
		).toThrow(/lg-eng/);
		assertItemLaneTargets(law, items, changes, at);
		assertLinear(
			'assertItemLaneTargets',
			make,
			(input) => assertItemLaneTargets(law, input.items, input.changes, at),
			1000,
		);
	});

	test('adoptStoredLocatorIds pairs N id-less locators with their stored twins in O(N)', () => {
		const make = (n: number) => {
			const stored = locators(n).map((locator, index) => ({ ...locator, id: index + 1 }));
			// reversed: no same-position twin, every one is a "first unclaimed" lookup
			return { stored, incoming: locators(n).reverse() };
		};
		const adopted = adoptStoredLocatorIds(make(3).incoming, make(3).stored, {
			translatable: false,
		});
		expect(adopted.map((item) => item.id)).toEqual([3, 2, 1]);
		assertLinear(
			'adoptStoredLocatorIds',
			make,
			(input) => adoptStoredLocatorIds(input.incoming, input.stored, { translatable: false }),
			1000,
		);
	});

	// G1-R1-write-record-1 / G1-R9-relations-resolvers-1: the steps the SAME
	// save runs after (and around) the insert law. Each asked "is it in that
	// list?" by scanning the list per element, uncharged. Mutants (each red): a
	// scan back in any of the functions.
	const frames = (n: number, idKey = 1) =>
		locators(n).map((locator, index) => ({
			...locator,
			id: index + 1,
			type: 'dd490',
			from_component_tipo: 'test60',
			main_component_tipo: 'test52',
			id_key: idKey,
		}));
	const CALLER = { main_component_tipo: 'test52', id_key: 1 };

	test('mergeCallerEntries of N distinct frames (+ N repeats) is O(N), repeats collapse', () => {
		const siblings = frames(3, 2);
		const merged = mergeCallerEntries(
			[...siblings, ...frames(2)],
			[...frames(4), ...frames(4)],
			CALLER,
			'test60',
		);
		expect(merged).toEqual([...siblings, ...frames(4)]);
		assertLinear(
			'mergeCallerEntries',
			(n) => ({ stored: frames(n), incoming: [...frames(n), ...frames(n)] }),
			(input) => mergeCallerEntries(input.stored, input.incoming, CALLER, 'test60'),
			1000,
		);
	});

	test('a slot replace releases what the new list does not address, in O(N)', () => {
		const at = (ids: unknown[]) =>
			ids.map((section_id) => ({ section_tipo: 'test65', section_id }));
		expect(releasedByReplace(at([1, 2, 3]), at(['02', 4]), true, new Set())).toEqual([
			{ targetId: 'replace', removedEntries: at([1, 3]) },
		]);
		assertLinear(
			'releasedByReplace(slot)',
			(n) => ({ before: locators(n), after: locators(2 * n).slice(n) }),
			(input) => releasedByReplace(input.before, input.after, true, new Set()),
			1000,
		);
	});

	/** The real change loop over `items`, with inert lane ports. */
	const runLoop = async (changedData: unknown[], items: unknown[], model?: string) => {
		const unit = {
			request: { componentTipo: 'x', sectionTipo: SECTION, sectionId: 1 },
			model,
			changedData,
			lane: {},
			items,
			appliedRemoves: [] as AppliedRemove[],
			releasedIds: new Set<string>(),
		};
		await applyDeltaLoop(
			unit as unknown as SaveUnit,
			{
				assertItemLaneTargets: () => {},
				untaggedScope: () => ({
					begin: (_action: string, list: unknown[]) => list,
					end: (list: unknown[]) => list,
				}),
			} as unknown as DeltaPorts,
		);
		return unit;
	};

	test('a main batch releases each id once, and a change pays for its own items only (RDA-865)', async () => {
		const ids = (from: number, count: number) =>
			Array.from({ length: count }, (_, i) => ({ id: from + i }));
		const setData = (value: unknown[]) => ({ action: 'set_data', value });
		const clear = { action: 'clear' };
		const small = await runLoop(
			[setData(ids(2, 2)), { action: 'remove', id: 3 }, setData(ids(1, 3)), clear, clear],
			ids(1, 2),
			'component_number',
		);
		// 1 by the first set_data, 3 by the remove, 2 by the clear; none twice
		expect(small.appliedRemoves.map((release) => release.targetId)).toEqual([1, 3, 2]);
		const shapes: Record<string, (n: number) => unknown[]> = {
			// the cost of each clear was everything released before it, charged as 0
			'one set_data, then clears': (n) => [setData(ids(1, n)), ...Array(n).fill(clear)],
			'alternating set_data': (n) =>
				Array.from({ length: n }, (_, i) => setData(ids(1 + 10 * i, 10))),
		};
		for (const [name, changesOf] of Object.entries(shapes)) {
			const release = (n: number) => runLoop(changesOf(n), [], 'component_number');
			for (const n of FIXED_SIZES) {
				expect((await release(n)).appliedRemoves.length, `${name}, ${n}`).toBeGreaterThanOrEqual(n);
			}
			await assertLinearAsync(`main releases, ${name}`, release, 250, 32_000);
		}
	}, 60_000);

	test('a remove over N items is O(N) and hands on the entries it dropped', async () => {
		const run = async (n: number) => {
			const items = frames(n);
			return { items, unit: await runLoop([{ action: 'remove', id: 1 }], [...items]) };
		};
		for (const n of FIXED_SIZES) {
			const { items, unit } = await run(n);
			expect(unit.items.length).toBe(n - 1);
			expect(unit.appliedRemoves).toEqual([{ targetId: 1, removedEntries: [items[0]] }]);
		}
		await assertLinearAsync('remove', run, 1000);
	});

	test('the cycle door finds the links a parent write ADDS in O(N)', async () => {
		// Every link stored already: nothing added, so no ancestor walk — only the diff is timed.
		await assertLinearAsync(
			'assertParentLinksAcyclic',
			(n) =>
				withTransaction(() =>
					assertParentLinksAcyclic(
						{ section_tipo: SECTION, section_id: 987_654_321 },
						locators(n),
						locators(n).reverse(),
					),
				),
			1000,
		);
	});

	test('the added-locators rule (a bag restore) diffs in O(N)', () => {
		assertLinear(
			'addedRelationLocators',
			(n) => ({ before: locators(n), after: locators(2 * n).slice(n) }),
			(input) => addedRelationLocators(input.before, input.after),
			1000,
		);
	});

	test('a replace releasing N main items strips their frames in ONE cascade call', async () => {
		const calls: (readonly number[])[] = [];
		await cascadeAppliedRemoves(
			{
				model: 'component_iri',
				table: 'matrix_test',
				sectionTipo: SECTION,
				sectionId: 1,
				componentTipo: 'test140',
				userId: -1,
				removes: [1, '2', 3].map((targetId) => ({ targetId, removedEntries: [] })),
				bulkId: null,
			},
			{
				removeDataframeDataById: async (
					_t: string,
					_s: string,
					_i: number,
					_c: string,
					itemIds: readonly number[],
				) => {
					calls.push(itemIds);
				},
			} as unknown as Parameters<typeof cascadeAppliedRemoves>[1],
		);
		expect(calls).toEqual([[1, 2, 3]]);
	});

	test('a children change list (set_data N + N/10 removes) applies in O(N), first-wins dedup kept', async () => {
		const host = (changedData: unknown[]) =>
			({
				request: { changedData },
				componentTipo: 'x',
				sectionTipo: SECTION,
				sectionId: 1,
				parentTipo: 'y',
				table: 'matrix',
			}) as unknown as HostContext;
		const changes = (n: number) => [
			{ action: 'set_data', value: [...locators(n), ...locators(n)] },
			...Array.from({ length: Math.floor(n / 10) }, (_, index) => ({
				action: 'remove',
				value: { section_tipo: 'test65', section_id: index + 1 },
			})),
			{ action: 'insert', value: { section_tipo: 'test65', section_id: 1 } },
		];
		const small = await desiredChildren(host(changes(20)), [], []);
		expect(small.map((child: ChildRef) => child.section_id)).toEqual([
			...Array.from({ length: 18 }, (_, index) => index + 3),
			1,
		]);
		await assertLinearAsync(
			'desiredChildren',
			(n) => desiredChildren(host(changes(n)), [], []),
			5000,
		);
	});
});

/** Every ZodArray under `schema` with its declared maximum (rqo_scalar_bound_tripwire's walk). */
function collectArrays(
	schema: unknown,
	path: string,
	seen: Set<unknown>,
): { path: string; maximum: number | null }[] {
	if (schema === null || typeof schema !== 'object' || seen.has(schema)) return [];
	seen.add(schema);
	const def = (schema as { def?: Record<string, unknown> }).def;
	if (def === undefined) return [];
	const next = (child: unknown, suffix: string) => collectArrays(child, `${path}${suffix}`, seen);
	switch (def.type as string) {
		case 'array': {
			const checks =
				(def.checks as { _zod?: { def?: { check?: string; maximum?: number } } }[]) ?? [];
			const max = checks.map((check) => check._zod?.def).find((d) => d?.check === 'max_length');
			return [{ path, maximum: max?.maximum ?? null }, ...next(def.element, '[]')];
		}
		case 'object':
			return Object.entries(def.shape as Record<string, unknown>).flatMap(([key, child]) =>
				next(child, `.${key}`),
			);
		case 'union':
			return (def.options as unknown[]).flatMap((option, index) => next(option, `|${index}`));
		case 'record':
			return next(def.valueType, '.<value>');
		case 'optional':
		case 'nullable':
		case 'default':
		case 'catch':
		case 'readonly':
		case 'nonoptional':
			return next(def.innerType, '');
		case 'lazy':
			return next((def.getter as () => unknown)(), '');
		case 'pipe':
			return [...next(def.in, ''), ...next(def.out, '')];
		default:
			return [];
	}
}

describe('RCZ-024 — the MCP tool door bounds weight before any work', () => {
	test('census: every array of every tool input declares a maximum (and the walk sees the search tool’s)', () => {
		const all = TOOL_REGISTRY.flatMap((spec) =>
			Object.entries(spec.inputShape).flatMap(([key, child]) =>
				collectArrays(child, `${spec.name}.${key}`, new Set()),
			),
		);
		// control: the recursive filter's and/or and the order list are reached
		expect(all.map((node) => node.path)).toEqual(
			expect.arrayContaining(['dedalo_search_records.order', 'dedalo_search_records.filter|0.and']),
		);
		expect(all.filter((node) => node.maximum === null).map((node) => node.path)).toEqual([]);
	});

	const SEARCH = getToolSpec('dedalo_search_records');
	const superuser = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

	test('an order list past the SQO clause bound is refused typed, before the handler', async () => {
		const out = await runTool(SEARCH as never, superuser, {
			section_tipo: SECTION,
			order: Array.from({ length: 257 }, () => ({ field: 'x' })),
		});
		expect(out).toMatchObject({ ok: false, error: { code: 'request.invalid' } });
	});

	test('arguments heavier than the structural bounds are refused by the walk (stdio and HTTP alike)', async () => {
		const deep: Record<string, unknown> = {};
		let cursor = deep;
		for (let depth = 0; depth < 200; depth += 1) {
			const child: Record<string, unknown> = {};
			cursor.and = [child];
			cursor = child;
		}
		const out = await runTool(SEARCH as never, superuser, { section_tipo: SECTION, filter: deep });
		expect(out).toMatchObject({ ok: false, error: { code: 'request.budget_exceeded' } });
	});

	test('256 clauses naming ONE label resolve it once — charged once, at the section’s field count', async () => {
		// a REAL label of the section, so every clause resolves (a miss throws at the first)
		const nodes = (await getOrderedSubtree(SECTION)).filter((node) =>
			node.model?.startsWith('component_'),
		);
		const label = nodes
			.flatMap((node) => Object.values(node.term ?? {}))
			.find((term) => pickUnambiguous(resolveFieldCandidates(term, nodes as never)) !== null);
		expect(label).toBeDefined();
		const charged = async (clauses: number) => {
			const budget = new RequestBudget();
			await runWithRequestBudget(budget, () =>
				withLangs(() =>
					runTool(SEARCH as never, superuser, {
						section_tipo: SECTION,
						order: Array.from({ length: clauses }, () => ({ field: label })),
					}),
				),
			);
			return budget.spent;
		};
		const one = await charged(1);
		expect(one).toBeGreaterThan(1); // control: the resolution is charged at its weight
		expect(await charged(256)).toBe(one);
	});
});

describe('RCZ-099 / RCZ-109 — an ORDER of several entries is one valid statement', () => {
	/** Run exactly the assembler's statement; every bound param must be referenced. */
	async function runs(sqo: Record<string, unknown>, principal?: Principal) {
		const built = await withLangs(() =>
			buildSearchSql(sqo as never, principal === undefined ? {} : { principal }),
		);
		const referenced = new Set(
			[...built.sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
		);
		expect(built.params.map((_, index) => index + 1).filter((n) => !referenced.has(n))).toEqual([]);
		return (await sql.unsafe(built.sql, built.params as never)) as unknown[];
	}
	const TEXT = 'test52'; // test3's translatable input_text (test80 shows it)
	const OTHER_TEXT = 'test162';
	const main = (tipo: string) => ({ section_tipo: SECTION, component_tipo: tipo });

	test('RCZ-099: one tipo in two langs, and as a main step beside a hop, sorts without 42702', async () => {
		await runs({
			section_tipo: [SECTION],
			limit: 5,
			order: [
				{ lang: 'lg-spa', path: [main(TEXT)] },
				{ lang: 'lg-eng', path: [main(TEXT)] },
			],
		});
		await runs({
			section_tipo: [SECTION],
			limit: 5,
			order: [{ path: [main(TEXT)] }, { path: [main(PORTAL), main(TEXT)] }],
		});
		// a verbatim repeat reuses its alias (one select expression)
		const built = await withLangs(() =>
			buildSearchSql(
				{
					section_tipo: [SECTION],
					limit: 5,
					order: [{ path: [main(TEXT)] }, { path: [main(TEXT)] }],
				} as never,
				{},
			),
		);
		expect(built.sql.split(`AS ${TEXT}_order`).length - 1).toBe(1);
	});

	test('RCZ-109: a non-admin’s two order chains through one portal bind each hop ACL once — the list runs', async () => {
		const sqo = {
			section_tipo: [SECTION],
			limit: 5,
			order: [
				{ path: [main(PORTAL), main(TEXT)] },
				{ path: [main(PORTAL), main(OTHER_TEXT)] },
				// a 3-step chain (refused or joined, it must leave no orphan bind)
				{ path: [main(PORTAL), main(PORTAL), main(TEXT)] },
			],
		};
		// every component readable, so the chains JOIN (the record ACL stays the caller's)
		const readable = spyOn(componentKey, 'searchComponentReadable').mockImplementation(
			async () => true,
		);
		try {
			await runs(sqo, nonAdmin);
			// control: the chains joined and the hop ACL bound for this caller
			const built = await withLangs(() => buildSearchSql(sqo as never, { principal: nonAdmin }));
			expect(built.sql).toContain('LEFT JOIN');
			expect(built.sql).toMatch(/_order/);
		} finally {
			readable.mockRestore();
		}
	});
});

describe('RCZ-100 — picker text that is no date drops the date clause', () => {
	const DATE = 'test145'; // test3's component_date

	test('a non-comparison prefix is not date-shaped; a minus before the digits is the sign', () => {
		for (const text of ['#12', "'98", '(1936', '€5', '--200']) {
			expect(normalizeDateQ(text)).toBeNull();
		}
		expect(normalizeDateQ('-200')).toMatchObject({ op: '', year: -200 });
		expect(normalizeDateQ('<-200')).toMatchObject({ op: '<', year: -200 });
		expect(normalizeDateQ('>=1936')).toMatchObject({ op: '>=', year: 1936 }); // control
	});

	test('the picker’s $or over [text, date] with "#12" runs — the date field contributes nothing', async () => {
		const leaf = (tipo: string) => ({
			q: '#12',
			path: [{ section_tipo: SECTION, component_tipo: tipo }],
		});
		const built = await withLangs(() =>
			buildSearchSql(
				{
					section_tipo: [SECTION],
					limit: 5,
					filter: { $or: [leaf('test52'), leaf(DATE)] },
				} as never,
				{},
			),
		);
		expect(built.sql).not.toContain(DATE); // dropped, not refused
		// control: the sibling text leaf still renders (the group is not dropped whole)
		expect(built.sql).toContain('test52');
		expect(JSON.stringify(built.params)).toContain('#12');
		await sql.unsafe(built.sql, built.params as never);
	});

	test('the picker’s wildcard "*casa" searches the text field; a date and a record id do not refuse it', async () => {
		const leaf = (tipo: string) => ({
			q: '*casa',
			path: [{ section_tipo: SECTION, component_tipo: tipo }],
		});
		for (const group of ['$or', '$and']) {
			const filter = { [group]: [leaf('test52'), leaf(DATE), leaf('section_id')] };
			const built = await withLangs(() =>
				buildSearchSql({ section_tipo: [SECTION], limit: 5, filter } as never, {}),
			);
			expect(built.sql).toContain('test52');
			expect(built.sql).not.toContain(DATE);
			await sql.unsafe(built.sql, built.params as never);
		}
	});

	test('under $and the dropped date clause WIDENS — the group keeps only its text leaf (WC addendum 2026-12-17)', async () => {
		const leaf = (tipo: string) => ({
			q: '#12',
			path: [{ section_tipo: SECTION, component_tipo: tipo }],
		});
		const built = await withLangs(() =>
			buildSearchSql(
				{
					section_tipo: [SECTION],
					limit: 5,
					filter: { $and: [leaf('test52'), leaf(DATE)] },
				} as never,
				{},
			),
		);
		expect(built.sql).not.toContain(DATE); // no 503, no "match nothing"
		expect(built.sql).toContain('test52');
		await sql.unsafe(built.sql, built.params as never);
	});
});

describe('RCZ-101 — a relation_index leaf needs no declared section', () => {
	const INDEX = 'test25'; // test3's component_relation_index

	for (const [operator, shape] of [
		['!*', 'NOT EXISTS (SELECT 1 FROM matrix_relation_index'],
		['*', 'EXISTS (SELECT 1 FROM matrix_relation_index'],
	] as const) {
		test(`'${operator}' without section_tipo renders its row-keyed predicate (never dropped)`, async () => {
			for (const step of [
				{ component_tipo: INDEX },
				{ section_tipo: SECTION, component_tipo: INDEX },
			]) {
				const built = await withLangs(() =>
					buildSearchSql(
						{
							section_tipo: [SECTION],
							limit: 5,
							filter: { $and: [{ q_operator: operator, path: [step] }] },
						} as never,
						{},
					),
				);
				expect(built.sql).toContain(shape);
				await sql.unsafe(built.sql, built.params as never);
			}
		});
	}
});

describe('RCZ-091 — a repeated refusal is noted once; a hop’s targets are built once, charged', () => {
	const HIDDEN = 'test52';
	/** An index component that declares where its pointers come from. */
	const CONFIGURED_INDEX = situation({
		name: 'configured index in a filter',
		tld: 'zzrifc',
		nodes: [
			{
				tipo: 'zzrifc1',
				parent: 'test45',
				model: 'component_relation_index',
				order_number: 991,
				properties: {
					source: {
						request_config: [
							{
								sqo: { section_tipo: [{ value: [SECTION], source: 'section' }] },
								show: { ddo_map: [] },
							},
						],
					},
				},
			},
		],
	});
	const leaves = (count: number, path: (index: number) => unknown[]) => ({
		section_tipo: [SECTION],
		limit: 5,
		filter: {
			$and: Array.from({ length: count }, (_, index) => ({ q: `a${index}`, path: path(index) })),
		},
	});
	/** The statement for `sqo` as nonAdmin in ONE request; refusals + warn lines + budget. */
	async function inOneRequest(sqo: Record<string, unknown>) {
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		const readable = spyOn(componentKey, 'searchComponentReadable').mockImplementation(
			async (_scope, _section, tipo) => tipo !== HIDDEN,
		);
		const targets = spyOn(build, 'getElementTargetSectionTipos');
		const budget = new RequestBudget();
		try {
			const { stored: refusals, noted } = await runWithRequestContext(
				{ principal: nonAdmin, session: null, requestId: 'rcz091', clientIp: '127.0.0.1' } as never,
				() =>
					runWithRequestBudget(budget, () =>
						withLangs(async () => {
							await buildSearchSql(sqo as never, { principal: nonAdmin });
							return { stored: currentFrontierRefusals().length, noted: frontierRefusalsNoted() };
						}),
					),
			);
			const lines = warn.mock.calls.filter((call) =>
				String(call[0]).startsWith('[frontier] REFUSED'),
			);
			return {
				refusals,
				noted,
				lines: lines.length,
				targetBuilds: targets.mock.calls.length,
				spent: budget.spent,
			};
		} finally {
			warn.mockRestore();
			readable.mockRestore();
			targets.mockRestore();
		}
	}

	test('200 leaves on one hidden component: ONE refusal, ONE log line', async () => {
		const out = await inOneRequest(
			leaves(200, () => [{ section_tipo: SECTION, component_tipo: HIDDEN }]),
		);
		expect(out.refusals).toBe(1);
		// every repeat is still NOTED (the before/after probe emit.ts reads), only stored once
		expect(out.noted).toBeGreaterThanOrEqual(200);
		expect(out.lines).toBe(1);
	});

	test('200 leaves through one hop onto a hidden step component: one target build, refusals per distinct section', async () => {
		const out = await inOneRequest(
			leaves(200, () => [
				{ section_tipo: SECTION, component_tipo: PORTAL },
				{ section_tipo: SECTION, component_tipo: HIDDEN },
			]),
		);
		expect(out.targetBuilds).toBe(1); // the hop's configured targets at test3, once
		expect(out.lines).toBe(out.refusals);
		expect(out.refusals).toBeGreaterThanOrEqual(1); // control: the hop did refuse
		expect(out.refusals).toBeLessThanOrEqual(2); // the leaf's own key + the hop target
		expect(out.spent).toBeGreaterThanOrEqual(1000); // the build is charged at its weight
	});

	test('200 leaves on an index component with its own request_config: one target build (RDA-1786)', async () => {
		await ensureSituation(CONFIGURED_INDEX);
		try {
			const out = await inOneRequest({
				section_tipo: [SECTION],
				limit: 5,
				filter: {
					$and: Array.from({ length: 200 }, () => ({
						q: null,
						q_operator: '*',
						path: [{ section_tipo: SECTION, component_tipo: 'zzrifc1' }],
					})),
				},
			});
			expect(out.targetBuilds).toBe(1);
			expect(out.spent).toBeGreaterThanOrEqual(REQUEST_CONFIG_BUILD_UNITS);
		} finally {
			expect(await dropSituation(CONFIGURED_INDEX)).toBe(0);
		}
	});
});

describe('RCZ-090 — a references leaf judges its targets in one batched pass', () => {
	test('400 targets: no per-target probe, one batched door call; an out-of-scope target still refuses', async () => {
		const single = spyOn(recordScope, 'assertHostRecordReadable');
		const batched = spyOn(recordScope, 'assertHostRecordsReadable');
		const locators = Array.from({ length: 400 }, (_, index) => ({
			section_tipo: SECTION,
			section_id: String(index + 1),
		}));
		try {
			const outcome = await withLangs(() =>
				buildSearchSql(
					{
						section_tipo: [SECTION],
						limit: 5,
						filter: { $and: [{ references: { locators } }] },
					} as never,
					{ principal: nonAdmin },
				),
			).then(
				() => 'built',
				(error: { code?: string }) => error.code,
			);
			expect(single).not.toHaveBeenCalled();
			expect(batched).toHaveBeenCalledTimes(1);
			// the playground's test3 records are outside the fixture user's project scope
			expect(outcome).toBe('perm.denied');
		} finally {
			single.mockRestore();
			batched.mockRestore();
		}
	});
});

describe('RCZ-001/005 — every emitted item is charged by its weight', () => {
	const TEXTS = ['test17', 'test84', 'test97', 'test98']; // test3's text_areas: distinct heavy columns
	const HEAVY = 'x'.repeat(256 * 1024); // 256 KB per field
	let scratch = 0;
	beforeAll(async () => {
		scratch = await createSectionRecord(SECTION, -1);
		for (const tipo of TEXTS) {
			const saved = await saveComponentData({
				componentTipo: tipo,
				sectionTipo: SECTION,
				sectionId: scratch,
				lang: 'lg-eng',
				changedData: [{ action: 'insert', id: null, value: { value: HEAVY } }],
				userId: -1,
			} as never);
			if (saved.ok !== true) throw new Error(`heavy seed failed: ${saved.message}`);
		}
	}, 60000);
	afterAll(async () => {
		if (scratch <= 0) return;
		await cleanScratchRecord(SECTION, scratch);
		const residue = (await sql`
			SELECT (SELECT count(*)::int FROM matrix_test WHERE section_tipo = ${SECTION} AND section_id = ${scratch})
			     + (SELECT count(*)::int FROM matrix_time_machine WHERE section_tipo = ${SECTION} AND section_id = ${scratch}) AS n
		`) as { n: number }[];
		expect(residue[0]?.n).toBe(0);
	});

	const editRead = (copies: number) => ({
		action: 'read',
		source: { tipo: SECTION, section_tipo: SECTION, mode: 'edit', model: 'section' },
		sqo: {
			section_tipo: [SECTION],
			limit: 1,
			filter_by_locators: [{ section_tipo: SECTION, section_id: String(scratch) }],
		},
		show: {
			ddo_map: TEXTS.slice(0, copies).map((tipo) => ({
				tipo,
				section_tipo: SECTION,
				parent: SECTION,
				mode: 'edit',
			})),
		},
	});
	/** The same record through ONE light column: what it costs is the record's load. */
	const lightRead = () => {
		const rqo = editRead(1);
		for (const ddo of rqo.show.ddo_map) ddo.tipo = 'test162';
		return rqo;
	};
	const read = async (rqo: unknown, units?: number) => {
		const budget = units === undefined ? new RequestBudget() : new RequestBudget(units);
		const outcome = await runWithRequestBudget(budget, () =>
			withLangs(() => readSection(rqo as never, root)),
		).then(
			(result) => ({
				code: 'ok',
				message: undefined as string | undefined,
				items: ((result as { data?: unknown[] }).data ?? []).length,
			}),
			(error: { code?: string; message?: string }) => ({
				code: error.code,
				message: error.message,
			}),
		);
		return { ...outcome, spent: budget.spent };
	};

	test('the SQO console charges the stored rows it hands out, before it loads them (RDA-652)', async () => {
		const run = (units: number) => {
			const budget = new RequestBudget(units);
			const handler = utilsApiActions.convert_search_object_to_sql_query;
			if (handler === undefined) throw new Error('the console door is gone');
			return runWithRequestBudget(budget, () =>
				handler(
					{ options: { section_tipo: ['test3'], limit: 5 } } as never,
					{
						requestId: 'zz-console',
						clientIp: '127.0.0.1',
						session: null,
						principal: root,
					} as never,
				).then(
					(answer) => ({
						rows:
							((answer.body as { data: { db_data: unknown[] } }).data.db_data as unknown[]) ?? [],
						spent: budget.spent,
						site: null as unknown,
					}),
					(error: Error) => ({ rows: [], spent: budget.spent, site: error.message }),
				),
			);
		};
		const served = await run(10_000_000);
		expect(served.rows.length).toBeGreaterThan(0);
		const weight = estimatedJsonBytes(served.rows) / emissionBytesPerUnit();
		// loaded AND emitted
		expect(served.spent).toBeGreaterThanOrEqual(Math.floor(weight * 1.5));
		const refused = await run(1);
		expect(refused.rows).toEqual([]);
		expect(refused.site).toContain('at hydration.weight');
	});

	test('the estimate is the JSON size of an ASCII item (within 2%)', () => {
		const item = {
			tipo: 'test17',
			section_id: 12,
			entries: [
				{ id: 1, lang: 'lg-eng', value: HEAVY.slice(0, 5000) },
				{ id: 2, value: null },
			],
			nested: [[1, 2.5, true], { a: 'b' }],
		};
		const exact = JSON.stringify(item).length;
		expect(Math.abs(estimatedJsonBytes(item) - exact) / exact).toBeLessThan(0.02);
	});

	test('a read is charged its emitted bytes: 4 heavy columns cost ≥ 4 × 256 KB / bytes-per-unit', async () => {
		const out = await read(editRead(4));
		expect(out.code).toBe('ok');
		expect(out.spent).toBeGreaterThanOrEqual((4 * HEAVY.length) / emissionBytesPerUnit());
		// control: past the record's own load (the same for both), one heavy column
		// costs about a quarter of that
		const load = (await read(lightRead())).spent;
		const one = await read(editRead(1));
		expect(one.spent - load).toBeLessThan((out.spent - load) / 2);
	});

	test('a budget the heavy columns pass is refused DURING emission, at the weight site', async () => {
		const full = await read(editRead(4));
		// room for the record's load and the first two heavy columns, not the four
		const load = (await read(lightRead())).spent;
		const half = load + Math.floor((full.spent - load) / 2);
		const refused = await read(editRead(4), half);
		expect(refused.code).toBe('request.budget_exceeded');
		expect(refused.message).toContain('emission.weight');
		// refused AS the items enter: the third heavy column crosses the half budget, so at most
		// three of four were weighed — a weigh after the build would have charged all four
		expect(refused.spent).toBeLessThan(full.spent * 0.9);
		expect((await read(editRead(1), half)).code).toBe('ok'); // control
	});

	test('RDA-042: a page is charged the bytes it LOADS, before they load, however light its column', async () => {
		const loadedUnits = (TEXTS.length * HEAVY.length) / emissionBytesPerUnit();
		const batch = spyOn(matrixModule, 'readMatrixRecordBatchWithin');
		try {
			const served = await read(lightRead());
			expect(served.code).toBe('ok');
			expect(served.spent).toBeGreaterThanOrEqual(loadedUnits);
			batch.mockClear();
			const refused = await read(lightRead(), Math.floor(loadedUnits / 2));
			expect(refused.code).toBe('request.budget_exceeded');
			expect(refused.message).toContain('hydration.weight');
			// weighed in the database: not one record of the page was brought over
			const answers = await Promise.all(batch.mock.results.map((call) => call.value));
			expect(answers.length).toBeGreaterThan(0);
			expect(
				answers.map((answer) => (answer as { records: Map<number, unknown> }).records.size),
			).toEqual(answers.map(() => 0));
		} finally {
			batch.mockRestore();
		}
	});

	test('RDA-042: a record read alone and kept for the read is charged the same', async () => {
		const budget = new RequestBudget();
		const record = await runWithRequestBudget(budget, () =>
			runWithRecordMemo(async () => {
				await memoizedReadMatrixRecord('matrix_test', SECTION, scratch);
				return memoizedReadMatrixRecord('matrix_test', SECTION, scratch);
			}),
		);
		expect(JSON.stringify(record?.columns)).toContain(HEAVY.slice(0, 100));
		const once = (TEXTS.length * HEAVY.length) / emissionBytesPerUnit();
		expect(budget.spent).toBeGreaterThanOrEqual(once);
		expect(budget.spent).toBeLessThan(once * 1.5); // read and charged once
	});

	test('RDA-042: a prefetch the budget cannot buy is skipped, never the reason of a refusal', async () => {
		const budget = new RequestBudget(100);
		const emission = new EmissionContext([]);
		await runWithRequestBudget(budget, () =>
			prefetchRecords(emission, [{ section_tipo: SECTION, section_id: scratch }]),
		);
		expect(budget.spent).toBe(0);
		expect(recordLoaderCacheSize(emission)).toBe(0);
		const rich = new RequestBudget();
		await runWithRequestBudget(rich, () =>
			prefetchRecords(emission, [{ section_tipo: SECTION, section_id: scratch }]),
		);
		expect(recordLoaderCacheSize(emission)).toBe(1); // control
	});

	describe('RDA-579: the doors that read no section page charge what they load too', () => {
		const PORTAL = 'test80'; // component_portal → test3
		const loadedUnits = (TEXTS.length * HEAVY.length) / emissionBytesPerUnit();
		let host = 0;
		const linkTo = (sectionId: number) => ({
			type: 'dd151',
			section_tipo: SECTION,
			section_id: sectionId,
			from_component_tipo: PORTAL,
		});
		beforeAll(async () => {
			host = await createSectionRecord(SECTION, -1);
			// host → the heavy record (get_data), and the heavy record → host (related_search)
			for (const [from, to] of [
				[host, scratch],
				[scratch, host],
			] as const) {
				const saved = await saveComponentData({
					componentTipo: PORTAL,
					sectionTipo: SECTION,
					sectionId: from,
					lang: 'lg-nolan',
					changedData: [{ action: 'insert', id: null, value: linkTo(to) }],
					userId: -1,
				} as never);
				if (saved.ok !== true) throw new Error(`link seed failed: ${saved.message}`);
			}
		}, 60000);
		afterAll(async () => {
			if (host > 0) await cleanScratchRecord(SECTION, host);
		});

		const portalSource = { tipo: PORTAL, section_tipo: SECTION, model: 'component_portal' };
		const doors = {
			get_data: () => ({
				source: { ...portalSource, action: 'get_data', section_id: host, mode: 'edit' },
				sqo: { section_tipo: [SECTION], limit: 1000, offset: 0 },
			}),
			resolve_data: () => ({
				source: {
					...portalSource,
					action: 'resolve_data',
					mode: 'search',
					value: [linkTo(scratch)],
				},
			}),
			related_search: () => ({
				source: { tipo: SECTION, section_tipo: SECTION, action: 'related_search' },
				sqo: {
					section_tipo: [SECTION],
					mode: 'related',
					limit: 1000,
					offset: 0,
					filter_by_locators: [{ section_tipo: SECTION, section_id: host }],
				},
			}),
		};
		/** What one request charged at the hydration site, in units. */
		class LoadBudget extends RequestBudget {
			loaded = 0;
			override charge(units: number, site: string): void {
				if (site === 'hydration.weight') this.loaded += units;
				super.charge(units, site);
			}
		}
		const ask = async (door: keyof typeof doors, units?: number) => {
			const budget = new LoadBudget(units);
			const message = await runWithRequestBudget(budget, () =>
				withLangs(() => routeSectionRead(doors[door]() as never, root)),
			).then(
				() => 'served',
				(error: { message: string }) => error.message,
			);
			return { message, loaded: budget.loaded };
		};

		for (const door of Object.keys(doors) as (keyof typeof doors)[]) {
			test(`${door}: the heavy record is charged, once; past the budget the read is refused`, async () => {
				const served = await ask(door);
				expect(served.message).toBe('served');
				expect(served.loaded).toBeGreaterThanOrEqual(loadedUnits);
				expect(served.loaded).toBeLessThan(loadedUnits * 1.5);
				expect((await ask(door, Math.floor(loadedUnits / 2))).message).toContain(
					'hydration.weight',
				);
			});
		}
	});

	test('RDA-044: read_raw charges every row it answers, whatever its type', async () => {
		const raw = async (options: { tipo: string; type: string }, units?: number) => {
			const budget = units === undefined ? new RequestBudget() : new RequestBudget(units);
			const outcome = await runWithRequestBudget(budget, () =>
				readRaw({ sectionTipo: SECTION, ...options, sqo: editRead(1).sqo as never }, root),
			).then(
				(answer) => ({ code: 'ok', rows: answer.result.length }),
				(error: { code?: string }) => ({ code: error.code, rows: 0 }),
			);
			return { ...outcome, spent: budget.spent };
		};
		const oneText = HEAVY.length / emissionBytesPerUnit();
		const component = { tipo: TEXTS[0] as string, type: 'component' };
		expect((await raw(component)).spent).toBeGreaterThanOrEqual(oneText);
		expect((await raw(component, oneText / 2)).code).toBe('request.budget_exceeded');
		const section = { tipo: SECTION, type: 'section' };
		expect((await raw(section)).spent).toBeGreaterThanOrEqual(oneText * TEXTS.length);
		expect((await raw(section, oneText * 2)).code).toBe('request.budget_exceeded');
		expect((await raw(component, oneText * 2)).code).toBe('ok'); // control
		// the harvest: the record's own audit locators (created by → the Users section)
		const harvest = await raw({ tipo: 'dd128', type: 'target_section' });
		expect(harvest.rows).toBeGreaterThan(0);
		expect(harvest.spent).toBeGreaterThanOrEqual(harvest.rows);
	});

	test('a backlink scan is charged BEFORE it runs', async () => {
		const scan = spyOn(searchRelated, 'findInverseReferenceLocatorsBounded');
		try {
			const tooSmall = new RequestBudget(INVERSE_SCAN_UNITS - 1);
			const refused = await runWithRequestBudget(tooSmall, () =>
				boundedInverseEntries(SECTION, scratch),
			).then(
				() => 'ok',
				(error: { code?: string }) => error.code,
			);
			expect(refused).toBe('request.budget_exceeded');
			expect(scan).not.toHaveBeenCalled();
			const enough = new RequestBudget(INVERSE_SCAN_UNITS);
			await runWithRequestBudget(enough, () => boundedInverseEntries(SECTION, scratch));
			expect(scan).toHaveBeenCalledTimes(1); // control
		} finally {
			scan.mockRestore();
		}
	});
});
