/**
 * EXPORT SEPARATOR BOUND — a caller's ddo separator cannot multiply a cell
 * (RCX-005, the G2 class; WC-2026-12-05-export-separator-bound).
 *
 * The fold repeats the glue once per joined value: a 1 MiB records_separator
 * over 600 targets built a 628M-char cell in one request (measured). Driven
 * through the real door, tool_export.get_export_grid:
 *  - a caller separator longer than MAX_CALLER_SEPARATOR_CHARS is refused
 *    (request.invalid_options) — never truncated; at the bound it exports;
 *  - an EMPTY glue never splits the WC-049 mirror into one chain per character.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { restoreCanonicalTest3 } from '../../src/core/test_data/seed.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import type { ExportSegment, GridAtom } from '../../src/diffusion/export/atoms.ts';
import { MAX_CALLER_SEPARATOR_CHARS } from '../../src/diffusion/export/atoms.ts';
import { joinExportAtomsMirrored, mirrorPieces } from '../../src/diffusion/export/join_atoms.ts';
import { toolExportGetExportGrid } from '../../tools/tool_export/server/tool_export.ts';
import { assertLinear } from '../helpers/linear_timing.ts';
import { refusalOf } from '../helpers/refusal.ts';

const SECTION = 'test3';
const PORTAL = 'test80';

let principal!: Principal;

beforeAll(async () => {
	await restoreCanonicalTest3();
	principal = await resolvePrincipal(-1);
});

const exportWith = (separator: string) =>
	toolExportGetExportGrid({
		principal,
		userId: -1,
		background: false,
		options: {
			section_tipo: SECTION,
			model: 'section',
			data_format: 'value',
			breakdown: 'default',
			ar_ddo_to_export: [
				{
					path: [
						{
							section_tipo: SECTION,
							component_tipo: PORTAL,
							name: PORTAL,
							records_separator: separator,
						},
					],
				},
			],
			sqo: {
				section_tipo: [SECTION],
				limit: 0,
				offset: 0,
				filter_by_locators: [{ section_tipo: SECTION, section_id: '1' }],
			},
		},
	} as ToolActionContext);

describe('caller separator bound', () => {
	test(`a records_separator of ${MAX_CALLER_SEPARATOR_CHARS} characters exports`, async () => {
		const response = await exportWith('x'.repeat(MAX_CALLER_SEPARATOR_CHARS));
		expect(Array.isArray((response.data as { columns?: unknown }).columns)).toBe(true);
	});

	test('one character more is request.invalid_options, before any cell is built', async () => {
		const refusal = await refusalOf(exportWith('x'.repeat(MAX_CALLER_SEPARATOR_CHARS + 1)));
		expect(refusal.code).toBe('request.invalid_options');
	});
});

describe('WC-049 mirror with an empty glue', () => {
	test("'' is one piece — never one chain per character", () => {
		expect(mirrorPieces('a'.repeat(20_000), '', 'CHAIN', { chars: 0, record: 1 })).toBe('CHAIN');
		expect(mirrorPieces('a | b', ' | ', 'C', { chars: 0, record: 1 })).toBe('C | C');
	});

	/** One portal record (item 0) whose leaf term is `term`, its parents chain `chain`,
	 * the portal's records_separator `glue` — the fold's mirror depth is the leaf level. */
	const mirroredCell = (term: string, glue: string, chain: string) => {
		const portal = {
			section_tipo: SECTION,
			component_tipo: PORTAL,
			model: 'component_portal',
			item_index: null,
			section_id: 1,
			records_separator: glue,
		} as ExportSegment;
		const leaf = (subId?: string) =>
			({
				section_tipo: 'test2',
				component_tipo: 'test52',
				model: 'component_input_text',
				item_index: 0,
				section_id: 1,
				...(subId === undefined ? {} : { sub_id: subId }),
			}) as ExportSegment;
		const atom = (value: string, segments: ExportSegment[]): GridAtom => ({
			value,
			cellType: 'text',
			model: 'component_input_text',
			segments,
		});
		return joinExportAtomsMirrored(
			[atom(term, [portal, leaf()])],
			[atom(chain, [portal, leaf('parents')])],
			1,
			1,
		);
	};

	test('through the fold: an empty records_separator mirrors a record ONCE, linearly in its text', () => {
		const cell = mirroredCell('a'.repeat(20_000), '', 'CHAIN');
		expect(cell.text).toBe('a'.repeat(20_000));
		expect(cell.mirror).toBe('CHAIN');
		expect(cell.hasChain).toBe(true);
		// a real glue still mirrors one chain per piece
		expect(mirroredCell('a | b', ' | ', 'C').mirror).toBe('C | C');
		assertLinear(
			'mirror fold, empty glue',
			(n) => 'a'.repeat(n),
			(term) => mirroredCell(term, '', 'CHAIN'),
			2000,
		);
	});
});
