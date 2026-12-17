/**
 * EXPORT DECLARED-PATH BOUND (RCZ-042, the G2 class) — a caller's declared column path
 * cannot multiply the walk.
 *
 * resolveRecordAtoms copies its hop owners and index vector once per node, as long as
 * the declared path; only the 512 KiB options bag bounded that path (~11k steps), so
 * one self-looping record walked 11k deep pinned GBs before one atom was charged. The
 * path is now bounded AT OPEN by the one existing component-path bound,
 * SCALAR_BOUNDS.pathSteps (the SQO path's), with the other caller checks — before
 * Gate B, before the plan compiles, before any record is read. Driven through the real
 * door, tool_export.get_export_grid:
 *  - a path of SCALAR_BOUNDS.pathSteps steps exports;
 *  - one step more is request.invalid_options naming the caller's ddo index — never cut;
 *  - the refusal comes before Gate B and the compiler (steps naming no ontology node
 *    are refused by the bound, not by either).
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { restoreCanonicalTest3 } from '../../src/core/test_data/seed.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import { toolExportGetExportGrid } from '../../tools/tool_export/server/tool_export.ts';
import { refusalOf } from '../helpers/refusal.ts';

const SECTION = 'test3';
const PORTAL = 'test80'; // test3 → test3: a path of any depth is a real walk
const TEXT = 'test52';

let principal!: Principal;

beforeAll(async () => {
	await restoreCanonicalTest3();
	principal = await resolvePrincipal(-1);
});

/** A declared path of `hops` portal steps then one text leaf (`hops + 1` steps). */
const pathOf = (hops: number, sectionTipo = SECTION) => [
	...Array.from({ length: hops }, () => ({
		section_tipo: sectionTipo,
		component_tipo: PORTAL,
	})),
	{ section_tipo: sectionTipo, component_tipo: TEXT },
];

const exportWith = (ar_ddo_to_export: unknown[]) =>
	toolExportGetExportGrid({
		principal,
		userId: -1,
		background: false,
		options: {
			section_tipo: SECTION,
			model: 'section',
			data_format: 'value',
			breakdown: 'default',
			ar_ddo_to_export,
			sqo: {
				section_tipo: [SECTION],
				limit: 0,
				offset: 0,
				filter_by_locators: [{ section_tipo: SECTION, section_id: '1' }],
			},
		},
	} as ToolActionContext);

describe('the declared export path is bounded at open (SCALAR_BOUNDS.pathSteps)', () => {
	test(`a path of ${SCALAR_BOUNDS.pathSteps} steps exports`, async () => {
		const path = pathOf(SCALAR_BOUNDS.pathSteps - 1);
		expect(path).toHaveLength(SCALAR_BOUNDS.pathSteps);
		const response = await exportWith([{ path }]);
		expect(Array.isArray((response.data as { columns?: unknown }).columns)).toBe(true);
	});

	test("one step more is request.invalid_options naming the caller's ddo — the export never starts", async () => {
		const path = pathOf(SCALAR_BOUNDS.pathSteps);
		expect(path).toHaveLength(SCALAR_BOUNDS.pathSteps + 1);
		// the caller's index survives a removed duplicate before it (ordinal law)
		const refusal = await refusalOf(
			exportWith([{ path: pathOf(0) }, { path: pathOf(0) }, { path }]),
		);
		expect(refusal.code).toBe('request.invalid_options');
		expect(refusal.publicMessage).toBe(
			`ar_ddo_to_export[2].path has ${SCALAR_BOUNDS.pathSteps + 1} steps; at most ${SCALAR_BOUNDS.pathSteps}`,
		);
	});

	test('the bound refuses before Gate B and the compiler: an ~11k-step path of no ontology node', async () => {
		const path = pathOf(11_000, 'zz_no_such_section');
		const started = performance.now();
		const refusal = await refusalOf(exportWith([{ path }]));
		expect(refusal.code).toBe('request.invalid_options');
		expect(refusal.publicMessage).toBe(
			`ar_ddo_to_export[0].path has 11001 steps; at most ${SCALAR_BOUNDS.pathSteps}`,
		);
		expect(performance.now() - started).toBeLessThan(2000); // no walk, no compile
	});
});
