/**
 * A FORWARD RELATION CELL IS WINDOWED AND WEIGHED (RC deep audit RCZ-018).
 *
 * The flat reader (relation_list.ts resolveCellValue → expandRelationTargets —
 * the relation_list panel, Referencias, related labels, term labels) walked
 * EVERY stored locator of a relation cell, at every depth, and joined them into
 * one string, while the request budget charged a flat 10 units per top-level
 * cell. One stored portal of ~90k locators made every reader of a host it
 * pointed at do ~90k record reads per referencing record. The inverse sibling
 * was windowed by RCY-158; the forward family now follows the same rule:
 *
 *  1. a cell resolves at most INVERSE_EMIT_CEILING targets and closes with
 *     `… (N)` — never a silent cut;
 *  2. every target it resolves is charged RELATED_CELL_UNITS BEFORE it is read:
 *     one unit short → request.budget_exceeded;
 *  3. a reader that never opted in (a diffusion term label, any other caller)
 *     resolves every target — the DEFAULT is the data, never a display cut
 *     (review-diff S2 2026-12-17: the window was the default and cut published
 *     term labels); the interactive readers OPT IN (INTERACTIVE_TARGET_CEILING);
 *  4. the relation_list PANEL (buildRelationList) opts in: its cell shows the window;
 *     4b. Referencias (buildRelatedSections, T/1's referencing S/1) opts in too;
 *     4c. a related label (getCalculatedReferences → labelOfReference: S/2's
 *         bidirectional RR is pointed at by S/1, labelled by P) opts in too
 *     (review-diff 2026-12-17 #2/#4: the default flipped, so each opt-in is gated);
 *  5. the EXPORT walk (compileExportPlan + resolveValueCell, the tool_export
 *     door) writes every target — its cell IS the data. An OUTCOME control: a
 *     portal with a show map is walked per target by the export (not through
 *     the cell ceiling), and since the default is every target, the export's
 *     own `targetCeiling: false` (atoms.ts) is a belt — no mutant reaches it.
 *  6. a COMPUTED relation_index cell (review-diff 2026-12-17 #17): S/1 is
 *     pointed at by every T record (CEILING + 5 pointers); the interactive cell
 *     reads a page of ceiling + 1 pointers (never the whole set) and closes with
 *     `… (CEILING+1+)` — a lower bound, said so.
 *
 *  7. the frames of ONE main item, and 8. the items of an iri (each may read a label
 *     record) are targets too: windowed, charged, uncut for an export (RDA-223).
 *
 * Situation (`zzrfc`, built and torn down here): S/1 holds a portal P of
 * CEILING + 5 locators to T records, P's config showing T's text TN; S's
 * relation_list RL shows P (the panel column of a T record's backlinks).
 *
 * Mutants (each red, then reverted): the window removed (shown = count) → 1, 4;
 * the per-target charge removed → 2; the default back to the window → 3;
 * the panel's opt-in dropped → 4.
 */

import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import * as budget from '../../src/core/api/request_budget.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { INVERSE_EMIT_CEILING } from '../../src/core/components/component_inverse/emit.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { computedIndexLocators } from '../../src/core/relations/locator_source.ts';
import { getCalculatedReferences } from '../../src/core/relations/related.ts';
import { emissionBytesPerUnit } from '../../src/core/resolve/emission_budget.ts';
import { buildRelatedSections } from '../../src/core/resolve/related_sections.ts';
import {
	buildRelationList,
	INTERACTIVE_TARGET_CEILING,
	RELATED_CELL_UNITS,
	resolveCellValue,
	resolveDataframeFlatValue,
} from '../../src/core/resolve/relation_list.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { createExportRun, resolveValueCell } from '../../src/diffusion/export/atoms.ts';
import { compileExportPlan } from '../../src/diffusion/export/compile_columns.ts';

// TLD OWNED BY THIS FILE ALONE (scratch_tld_uniqueness_tripwire).
const TLD = 'zzrfc';
const S = `${TLD}1`;
const P = `${TLD}2`;
const T = `${TLD}3`;
const TN = `${TLD}4`;
const RL = `${TLD}5`;
/** A literal main with a dataframe slot on S, and an IRI (RDA-223). */
const MAIN = `${TLD}9`;
const FRAME = `${TLD}10`;
const IRI = `${TLD}11`;
/** component_relation_related on S, BIDIRECTIONAL (dd467): S/1 → S/2. */
const RR = `${TLD}8`;
/** component_relation_index on S (config_relation dd151). */
const IX = `${TLD}6`;
/** component_portal on T: every T record points back at S/1. */
const TP = `${TLD}7`;
const LANG = 'lg-nolan';
const SEPARATOR = '\u0001';

const COUNT = INVERSE_EMIT_CEILING + 5;
const TARGETS = Array.from({ length: COUNT }, (_, i) => i + 1);

const SECTION_NODE = { model: 'section', parent: 'test1', relations: [{ tipo: 'test24' }] };

const SITUATION = situation({
	name: 'forward relation cell bounded',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
		{
			tipo: P,
			parent: S,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [T], source: 'section' }] },
							show: { ddo_map: [{ tipo: TN, parent: 'self', section_tipo: T }] },
						},
					],
				},
			},
		},
		{ tipo: RL, parent: S, model: 'relation_list', relations: [{ tipo: P }] },
		{
			tipo: IX,
			parent: S,
			model: 'component_relation_index',
			properties: { config_relation: { relation_type: 'dd151' } },
		},
		{ tipo: TP, parent: T, model: 'component_portal' },
		{
			tipo: RR,
			parent: S,
			model: 'component_relation_related',
			properties: {
				config_relation: { relation_type_rel: 'dd467' },
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [S], source: 'section' }] } }],
				},
			},
		},
		{ tipo: T, ...SECTION_NODE },
		{ tipo: MAIN, parent: S, model: 'component_input_text', properties: { has_dataframe: true } },
		{
			tipo: FRAME,
			parent: MAIN,
			model: 'component_dataframe',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [T], source: 'section' }] },
							show: { ddo_map: [{ tipo: TN, parent: 'self', section_tipo: T }] },
						},
					],
				},
			},
		},
		{ tipo: IRI, parent: S, model: 'component_iri' },
		{ tipo: TN, parent: T, model: 'component_input_text' },
	],
	records: [
		{
			section_tipo: S,
			section_id: 1,
			columns: {
				string: { [MAIN]: [{ id: 1, lang: LANG, value: 'main' }] },
				iri: {
					[IRI]: TARGETS.map((id) => ({
						id,
						lang: LANG,
						iri: `https://example.org/${id}`,
						title: `site ${id}`,
					})),
				},
				relation: {
					[FRAME]: TARGETS.map((id, index) => ({
						id: index + 1,
						type: 'dd490',
						section_tipo: T,
						section_id: id,
						from_component_tipo: FRAME,
						main_component_tipo: MAIN,
						id_key: 1,
					})),
					[RR]: [{ id: 1, type: 'dd151', section_tipo: S, section_id: 2, from_component_tipo: RR }],
					[P]: TARGETS.map((id, index) => ({
						id: index + 1,
						type: 'dd151',
						section_tipo: T,
						section_id: id,
						from_component_tipo: P,
					})),
				},
			},
		},
		{ section_tipo: S, section_id: 2, columns: {} },
		...TARGETS.map((id) => ({
			section_tipo: T,
			section_id: id,
			columns: {
				string: { [TN]: [{ id: 1, lang: LANG, value: `target ${id}` }] },
				relation: {
					[TP]: [{ id: 1, type: 'dd151', section_tipo: S, section_id: 1, from_component_tipo: TP }],
				},
			},
		})),
	],
});

beforeAll(async () => {
	await ensureSituation(SITUATION);
}, 120000);

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
}, 120000);

/** The cell's parts: the interactive window by default here, `'default'` = no opt-in. */
async function cellParts(
	targetCeiling: number | false | 'default' = INTERACTIVE_TARGET_CEILING,
): Promise<string[]> {
	const value = await resolveCellValue(
		S,
		1,
		P,
		LANG,
		[],
		SEPARATOR,
		targetCeiling === 'default' ? undefined : { targetCeiling },
	);
	return (value ?? '').split(SEPARATOR);
}

/** Run as root in the suite langs (the panel and the export walk read the request). */
async function asRoot<T>(work: () => Promise<T>): Promise<T> {
	const principal = await resolvePrincipal(-1);
	return runWithRequestContext(
		{ principal, session: null, requestId: 'rcz018-review', clientIp: '' },
		() => runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: LANG }, work),
	);
}

test('1. the interactive cell resolves the first CEILING targets and closes with "… (N)"', async () => {
	const parts = await cellParts();
	expect(parts.length).toBe(INVERSE_EMIT_CEILING + 1);
	expect(parts[0]).toBe('target 1');
	expect(parts[INVERSE_EMIT_CEILING - 1]).toBe(`target ${INVERSE_EMIT_CEILING}`);
	expect(parts[INVERSE_EMIT_CEILING]).toBe(`… (${COUNT})`);
});

async function outcomeUnder(units: number): Promise<string> {
	try {
		await runWithRequestBudget(new RequestBudget(units), () => cellParts());
		return 'served';
	} catch (error) {
		if (error instanceof DedaloError) return error.code;
		throw error;
	}
}

test('2. every resolved target is charged before it is read: one unit short → refused', async () => {
	const weight = INVERSE_EMIT_CEILING * RELATED_CELL_UNITS;
	expect(await outcomeUnder(weight - 1)).toBe('request.budget_exceeded');
	expect(await outcomeUnder(weight)).toBe('served');
});

test('3. a reader that never opted in resolves every target, no closing part', async () => {
	for (const parts of [await cellParts('default'), await cellParts(false)]) {
		expect(parts.length).toBe(COUNT);
		expect(parts.at(-1)).toBe(`target ${COUNT}`);
	}
});

test('4. the relation_list panel (buildRelationList) shows the window', async () => {
	const grid = await asRoot(() => buildRelationList(T, 1, { limit: 10, lang: LANG }));
	const cell = grid.data.find(
		(entry) => (entry as { component_tipo?: string }).component_tipo === P,
	) as { value?: string } | undefined;
	expect(cell?.value, 'the panel row carries the P cell').toBeDefined(); // FLOOR
	const parts = String(cell?.value).split(' | ');
	expect(parts.length).toBe(INVERSE_EMIT_CEILING + 1);
	expect(parts.at(-1)).toBe(`… (${COUNT})`);
});

test('4b. Referencias (buildRelatedSections) shows the window', async () => {
	const related = await asRoot(() =>
		buildRelatedSections([{ section_tipo: T, section_id: 1 }], { callerTipo: T, limit: 10 }),
	);
	const cell = related.data.find((entry) => (entry as { tipo?: string }).tipo === P) as
		| { value?: string[] }
		| undefined;
	expect(cell?.value?.length, 'the Referencias row carries the P cell').toBe(1); // FLOOR
	const parts = String(cell?.value?.[0]).split(' | ');
	expect(parts.length).toBe(INVERSE_EMIT_CEILING + 1);
	expect(parts.at(-1)).toBe(`… (${COUNT})`);
});

test('4c. a related label (labelOfReference) shows the window', async () => {
	const labelled = (await asRoot(() =>
		getCalculatedReferences(RR, S, 2, LANG, { showDdoTipos: [P], fieldsSeparator: ' || ' }),
	)) as { value: { section_id: unknown }; label: string | null }[];
	expect(labelled.map((entry) => Number(entry.value.section_id))).toEqual([1]); // FLOOR
	const parts = String(labelled[0]?.label).split(' | ');
	expect(parts.length).toBe(INVERSE_EMIT_CEILING + 1);
	expect(parts.at(-1)).toBe(`… (${COUNT})`);
});

test('5. the export walk (tool_export door) writes every target', async () => {
	const value = await asRoot(async () => {
		const plan = await compileExportPlan(
			[{ path: [{ section_tipo: S, component_tipo: P, name: P }] }] as never,
			S,
		);
		const field = plan.sections[0]?.fields[0];
		if (field === undefined) throw new Error('no export field compiled for P');
		return resolveValueCell(createExportRun(), field, S, 1, LANG, []);
	});
	expect(value, 'the export cell resolved').not.toBeNull(); // FLOOR
	expect(String(value)).toContain(`target ${COUNT}`);
	expect(String(value)).not.toContain('… (');
});

test('6. a relation_index cell reads ceiling + 1 pointers and closes with "… (N+)"', async () => {
	// FLOOR: the situation holds more pointers than the ceiling
	expect((await computedIndexLocators(S, 1, IX)).length).toBe(COUNT);
	const { result, report } = await runWithQueryTap('rcz018-index-cell', () =>
		resolveCellValue(S, 1, IX, LANG, [], SEPARATOR, {
			targetCeiling: INTERACTIVE_TARGET_CEILING,
		}),
	);
	// T carries no term, so each pointer's label is empty; the closing part names the cut
	expect((result ?? '').split(SEPARATOR).at(-1)).toBe(`… (${INVERSE_EMIT_CEILING + 1}+)`);
	// The breakdown's owner probe (breakdownQuery) carries up to its owner cap by
	// design — bounded there, not here; every OTHER statement — the pointer page
	// itself — carries at most ceiling + 1 rows.
	expect(report.count).toBeGreaterThan(0); // FLOOR: the tap saw the statements
	const page = report.callers.filter(
		(caller) => !caller.frames.startsWith('at async breakdownQuery'),
	);
	expect(page.length).toBeGreaterThan(0); // FLOOR: the page statement was seen
	const widest = page.filter((caller) => caller.maxRows > INVERSE_EMIT_CEILING + 1);
	expect(widest.map((caller) => `${caller.maxRows} ${caller.frames}`)).toEqual([]);
	// CONTROL: a reader that never opted in reads every pointer — nothing is cut
	expect((await resolveCellValue(S, 1, IX, LANG, [], SEPARATOR)) ?? '').not.toContain('…');
});

/** One main item's frames as the flat reader joins them. */
async function frameParts(targetCeiling: number | false): Promise<string[]> {
	const table = await getMatrixTableFromTipo(S);
	const record = await readMatrixRecord(String(table), S, 1);
	const value = await resolveDataframeFlatValue(
		{ columns: record?.columns ?? {}, sectionTipo: S, sectionId: 1 },
		FRAME,
		MAIN,
		1,
		LANG,
		[],
		{ targetCeiling },
	);
	return (value ?? '').split('target ').slice(1);
}

/** The units `work` charges at the cell-target site. */
async function targetUnits(work: () => Promise<unknown>): Promise<number> {
	const charged = spyOn(budget, 'chargeRequestBudget');
	try {
		await work();
		return charged.mock.calls
			.filter((call) => call[1] === 'relation_list.targets')
			.reduce((sum, call) => sum + call[0], 0);
	} finally {
		charged.mockRestore();
	}
}

test('7. the frames of one item are windowed and charged; an uncut reader gets them all (RDA-223)', async () => {
	const shown = await frameParts(INTERACTIVE_TARGET_CEILING);
	expect(shown).toHaveLength(INVERSE_EMIT_CEILING);
	expect(shown.at(-1)).toContain(`… (${COUNT})`);
	expect(await targetUnits(() => frameParts(INTERACTIVE_TARGET_CEILING))).toBe(
		INVERSE_EMIT_CEILING * RELATED_CELL_UNITS,
	);
	const every = await frameParts(false);
	expect(every).toHaveLength(COUNT);
	expect(every.at(-1)).not.toContain('…');
});

test('8. so are the items of an iri, each of which may read one label record (RDA-223)', async () => {
	const iriParts = async (targetCeiling: number | false) =>
		((await resolveCellValue(S, 1, IRI, LANG, [], SEPARATOR, { targetCeiling })) ?? '').split(
			SEPARATOR,
		);
	const shown = await iriParts(INTERACTIVE_TARGET_CEILING);
	expect(shown).toHaveLength(INVERSE_EMIT_CEILING + 1);
	expect(shown.at(-1)).toBe(`… (${COUNT})`);
	expect(await targetUnits(() => iriParts(INTERACTIVE_TARGET_CEILING))).toBe(
		INVERSE_EMIT_CEILING * RELATED_CELL_UNITS,
	);
	expect(await iriParts(false)).toHaveLength(COUNT);
});

test('9. a grid cell is charged its own weight, not only its place in the grid (RDA-189)', async () => {
	const weighed = async (work: () => Promise<unknown>) => {
		const charged = spyOn(budget, 'chargeRequestBudget');
		try {
			// inside a request budget, as the parse door opens one: outside it nothing is weighed
			await runWithRequestBudget(new RequestBudget(1_000_000), () => asRoot(work));
			return charged.mock.calls
				.filter((call) => call[1] === 'emission.weight')
				.reduce((sum, call) => sum + call[0], 0);
		} finally {
			charged.mockRestore();
		}
	};
	const cell = (await cellParts()).join(' | ');
	const itsUnits = Math.floor(cell.length / emissionBytesPerUnit());
	expect(itsUnits).toBeGreaterThan(1); // FLOOR
	expect(
		await weighed(() => buildRelationList(T, 1, { limit: 10, lang: LANG })),
	).toBeGreaterThanOrEqual(itsUnits);
	expect(
		await weighed(() =>
			buildRelatedSections([{ section_tipo: T, section_id: 1 }], { callerTipo: T, limit: 10 }),
		),
	).toBeGreaterThanOrEqual(itsUnits);
});
