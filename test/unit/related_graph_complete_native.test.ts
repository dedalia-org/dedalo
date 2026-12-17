/**
 * THE RELATED-GRAPH HOP IS COMPLETE; ITS LABELS ARE WEIGHED (RC deep audit
 * RCZ-013, RCZ-014).
 *
 * RCZ-013. The RCY-130 review capped getReferences at RELATED_REFERENCES_PAGE
 * for the tree icon — but getReferences was also the DEFAULT graph IO, so every
 * related-graph walk lost the holders past 100 with nothing red: the observer
 * seed (getStoredWithReferences), the export column (getCalculatedReferences)
 * and the dd621 closure total (closurePage). The tree probe keeps its page; the
 * walk reads the whole hop.
 *
 * RCZ-014. The references of every emitted item (list cells included) resolve a
 * page of labels × show columns; none of it was on the request weight budget.
 * Now the unresolved label cells are charged (RELATED_CELL_UNITS each) BEFORE
 * the first label is read.
 *
 * Legs (DB, `zzrhc` scratch TLD built and dropped here):
 *  1. a dd467 hub with HOLDERS = RELATED_REFERENCES_PAGE + 21 same-section
 *     holders: getStoredWithReferences and getCalculatedReferences return them
 *     all; the tree probe (getReferences) still returns one page.
 *  2. a dd621 hub (the same holder count): closurePage's total counts them all.
 *  3. the references page of the dd467 hub under a budget ONE UNIT SHORT of
 *     its weight → request.budget_exceeded with ZERO labels resolved; exactly
 *     the weight → served, labels resolved.
 *
 * Mutants (each red, then reverted):
 *  - DB_GRAPH_IO.getInverse = getReferences (the capped probe) → 1, 2 red.
 *  - chargeLabelWork removed → 3 red (served under the short budget).
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	closurePage,
	getCalculatedReferences,
	getCalculatedReferencesPage,
	getReferences,
	getStoredWithReferences,
	RELATED_HOP_UNITS,
	RELATED_REFERENCES_PAGE,
} from '../../src/core/relations/related.ts';
import { RELATED_CELL_UNITS } from '../../src/core/resolve/relation_list.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

// TLD OWNED BY THIS FILE ALONE (scratch_tld_uniqueness_tripwire).
const SECTION = 'zzrhc1';
const TERM = 'zzrhc2';
const BI = 'zzrhc3'; // dd467 bidirectional
const EQ = 'zzrhc4'; // dd621 multidirectional
const LANG = 'lg-nolan';

const HUB = 1;
const HOLDERS = Array.from({ length: RELATED_REFERENCES_PAGE + 21 }, (_, i) => 100 + i);

const related = (tipo: string, typeRel: string) => ({
	tipo,
	parent: SECTION,
	model: 'component_relation_related',
	properties: { config_relation: { relation_type: 'dd47', relation_type_rel: typeRel } },
});

const link = (tipo: string, sectionId: number) => ({
	type: 'dd47',
	section_tipo: SECTION,
	section_id: sectionId,
	from_component_tipo: tipo,
});

const S = situation({
	name: 'related graph complete',
	tld: 'zzrhc',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: TERM, parent: SECTION, model: 'component_input_text' },
		related(BI, 'dd467'),
		related(EQ, 'dd621'),
	],
	records: [
		{
			section_tipo: SECTION,
			section_id: HUB,
			columns: { string: { [TERM]: [{ id: 1, lang: LANG, value: 'hub' }] } },
		},
		...HOLDERS.map((id) => ({
			section_tipo: SECTION,
			section_id: id,
			columns: {
				string: { [TERM]: [{ id: 1, lang: LANG, value: `holder ${id}` }] },
				relation: { [BI]: [link(BI, HUB)], [EQ]: [link(EQ, HUB)] },
			},
		})),
	],
});

beforeAll(async () => {
	await ensureSituation(S);
}, 120000);

afterAll(async () => {
	expect(await dropSituation(S)).toBe(0);
}, 120000);

const ids = (list: readonly { section_id: unknown }[]) =>
	list.map((entry) => Number(entry.section_id)).sort((a, b) => a - b);

test('1. a dd467 hub past one page: the seed and the export read EVERY holder; the tree probe one page', async () => {
	const seed = await getStoredWithReferences(
		BI,
		SECTION,
		HUB,
		{ config_relation: { relation_type_rel: 'dd467' } },
		'component_relation_related',
	);
	expect(ids(seed)).toEqual(HOLDERS);
	const exported = await getCalculatedReferences(BI, SECTION, HUB, LANG, { onlyData: true });
	expect(ids(exported as { section_id: unknown }[])).toEqual(HOLDERS);
	const probe = await getReferences(BI, SECTION, HUB);
	expect(ids(probe)).toEqual(HOLDERS.slice(0, RELATED_REFERENCES_PAGE));
});

test('2. a dd621 hub past one page: the closure total counts every holder', async () => {
	const { page, total } = await closurePage(
		EQ,
		{ section_tipo: SECTION, section_id: HUB, from_component_tipo: EQ },
		LANG,
	);
	expect(total).toBe(HOLDERS.length);
	expect(page.length).toBe(RELATED_REFERENCES_PAGE);
});

async function referencesUnder(
	units: number,
): Promise<{ outcome: string; labels: Map<string, string | null> }> {
	const labels = new Map<string, string | null>();
	const call = () =>
		getCalculatedReferencesPage(BI, SECTION, HUB, LANG, {
			showDdoTipos: [TERM],
			fieldsSeparator: ' | ',
			labels,
		});
	try {
		await runWithRequestBudget(new RequestBudget(units), call);
		return { outcome: 'served', labels };
	} catch (error) {
		if (error instanceof DedaloError) return { outcome: error.code, labels };
		throw error;
	}
}

test('3. the references page is charged its label weight BEFORE any label resolves (RCZ-014)', async () => {
	// The page query + the count (a full page) + one cell per label × one column.
	const weight = 2 * RELATED_HOP_UNITS + RELATED_REFERENCES_PAGE * RELATED_CELL_UNITS;
	const short = await referencesUnder(weight - 1);
	expect(short.outcome).toBe('request.budget_exceeded');
	expect(short.labels.size).toBe(0);
	const exact = await referencesUnder(weight);
	expect(exact.outcome).toBe('served');
	expect(exact.labels.size).toBe(RELATED_REFERENCES_PAGE);
	expect([...exact.labels.values()].every((label) => label?.startsWith('holder '))).toBe(true);
});
