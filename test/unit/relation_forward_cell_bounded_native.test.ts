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
 *  5. the EXPORT walk (compileExportPlan + resolveValueCell, the tool_export
 *     door) writes every target — its cell IS the data. An OUTCOME control: a
 *     portal with a show map is walked per target by the export (not through
 *     the cell ceiling), and since the default is every target, the export's
 *     own `targetCeiling: false` (atoms.ts) is a belt — no mutant reaches it.
 *
 * Situation (`zzrfc`, built and torn down here): S/1 holds a portal P of
 * CEILING + 5 locators to T records, P's config showing T's text TN; S's
 * relation_list RL shows P (the panel column of a T record's backlinks).
 *
 * Mutants (each red, then reverted): the window removed (shown = count) → 1, 4;
 * the per-target charge removed → 2; the default back to the window → 3;
 * the panel's opt-in dropped → 4.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { INVERSE_EMIT_CEILING } from '../../src/core/components/component_inverse/emit.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	buildRelationList,
	INTERACTIVE_TARGET_CEILING,
	RELATED_CELL_UNITS,
	resolveCellValue,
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
		{ tipo: T, ...SECTION_NODE },
		{ tipo: TN, parent: T, model: 'component_input_text' },
	],
	records: [
		{
			section_tipo: S,
			section_id: 1,
			columns: {
				relation: {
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
		...TARGETS.map((id) => ({
			section_tipo: T,
			section_id: id,
			columns: { string: { [TN]: [{ id: 1, lang: LANG, value: `target ${id}` }] } },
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
