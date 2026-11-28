/**
 * RCD-51 — the grid tabulator's column DISPLAY ORDER when a column ARRIVES
 * after columns it must sort before (grid.ts registerColumn → column_order.ts).
 *
 * Every grid in tool_export_breakdown_native mints its columns in display
 * order, so the ordered insert, the `after` hint and the 'end' line's
 * authoritative order were never exercised against arrival order. This gate
 * builds the case (the zzbib chain, test/helpers/zzbib_export_chain.ts):
 * export the PUBLICATIONS section, ddos [authorship (fans out into surname +
 * name), title], breakdown 'columns', records in the order
 *   pub 2 (ONE author)  → mints surname, name, title   (ordinals 0, 1, 2)
 *   pub 1 (TWO authors) → mints surname|1, name|1      (ordinals 3, 4)
 * The second-author columns sort BEFORE title (ddo-major sort key), so they
 * are inserted mid-order: col 3 after 1, col 4 after 3, end [0, 1, 3, 4, 2].
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Principal } from '../../src/core/security/permissions.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { dropSituation, ensureSituation } from '../../src/core/test_data/situations/situation.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { toolExportGetExportGrid } from '../../tools/tool_export/server/tool_export.ts';
import {
	ZZBIB_AUTHORSHIP,
	ZZBIB_PUB_SECTION,
	ZZBIB_SITUATION,
	ZZBIB_TITLE,
} from '../helpers/zzbib_export_chain.ts';

/** zzbib_export_chain.ts PUB_IDS[0] (authors A, B) and PUB_IDS[1] (author C). */
const PUB_TWO_AUTHORS = 960201;
const PUB_ONE_AUTHOR = 960202;

let principal!: Principal;

beforeAll(async () => {
	await ensureSituation(ZZBIB_SITUATION);
	principal = await resolvePrincipal(-1);
});

afterAll(async () => {
	expect(await dropSituation(ZZBIB_SITUATION)).toBe(0);
});

type Grid = {
	columns?: Record<string, unknown>[];
	rows?: Record<string, unknown>[];
	end?: Record<string, unknown> | null;
};

async function exportPublications(ids: number[]): Promise<Grid> {
	const step = (component_tipo: string, model: string, name: string) => ({
		section_tipo: ZZBIB_PUB_SECTION,
		component_tipo,
		model,
		name,
	});
	const options = {
		section_tipo: ZZBIB_PUB_SECTION,
		model: 'section',
		data_format: 'grid_value',
		breakdown: 'columns',
		fill_the_gaps: false,
		ar_ddo_to_export: [
			{ path: [step(ZZBIB_AUTHORSHIP, 'component_autocomplete', 'Authorship')] },
			{ path: [step(ZZBIB_TITLE, 'component_input_text', 'Title')] },
		],
		sqo: {
			section_tipo: [ZZBIB_PUB_SECTION],
			limit: 0,
			offset: 0,
			// the selection orders by section_id unless told: DESC puts pub 2 first
			order: [{ direction: 'DESC', path: [{ component_tipo: 'section_id' }] }],
			filter_by_locators: ids.map((id) => ({
				section_tipo: ZZBIB_PUB_SECTION,
				section_id: String(id),
			})),
		},
	};
	const response: ToolResponse = await toolExportGetExportGrid({
		principal,
		userId: -1,
		options,
		background: false,
	} as ToolActionContext);
	return (response.data ?? {}) as Grid;
}

const SURNAME = `${ZZBIB_PUB_SECTION}_${ZZBIB_AUTHORSHIP}.zzbib30_zzbib31`;
const NAME = `${ZZBIB_PUB_SECTION}_${ZZBIB_AUTHORSHIP}.zzbib30_zzbib32`;
const TITLE = `${ZZBIB_PUB_SECTION}_${ZZBIB_TITLE}`;

describe('RCD-51 grid column order: a late column is inserted mid-order', () => {
	test("breakdown 'columns': second-author columns land before title; after + end agree", async () => {
		const grid = await exportPublications([PUB_ONE_AUTHOR, PUB_TWO_AUTHORS]);
		const columns = (grid.columns ?? []).map((column) => ({
			i: column.i,
			key: column.key,
			after: column.after,
		}));
		expect(columns).toEqual([
			{ i: 0, key: SURNAME, after: null },
			{ i: 1, key: NAME, after: 0 },
			{ i: 2, key: TITLE, after: 1 },
			{ i: 3, key: `${SURNAME}|1`, after: 1 },
			{ i: 4, key: `${NAME}|1`, after: 3 },
		]);
		expect(grid.end?.columns).toEqual([0, 1, 3, 4, 2]);
		// anti-vacuity: both records were walked and placed
		expect((grid.rows ?? []).map((row) => row.c)).toEqual([
			{ 0: 'zzbib surname C', 1: 'zzbib name C', 2: 'zzbib title two' },
			{
				0: 'zzbib surname A',
				1: 'zzbib name A',
				2: 'zzbib title one',
				3: 'zzbib surname B',
				4: 'zzbib name B',
			},
		]);
	}, 60000);
});
