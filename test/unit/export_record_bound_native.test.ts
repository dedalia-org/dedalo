/**
 * THE RECORD OUTPUT BOUND (RCX-074 / RCX-075, RC deep audit 2026-11-29;
 * src/diffusion/export/record_bound.ts, DEDALO_EXPORT_RECORD_MAX_CHARS).
 *
 * A record's export output was built whole in memory before any quota saw it:
 * grid_value + fill_the_gaps copies record-level values onto every row of the
 * record (rows × text), the WC-049 parents mirror repeats the ancestor chain
 * once per piece of the term (pieces × chain). Both sizes are now computed from
 * the inputs and refused (`export.format_limit`, format `export_record`) BEFORE
 * the output is built.
 *
 * Legs:
 *  1. the bound itself: exactly the limit passes, one more is refused (record
 *     id + limit stated), the default is the config key;
 *  2. RCX-075: a mirror past the bound is refused from its piece count — no
 *     43M-char string is built (timed) — and a small mirror is unchanged;
 *  3. RCX-074 through the real grid (the zzbib chain, record 960001, 4 rows):
 *     the smallest passing bound is LARGER with fill_the_gaps (the filled
 *     copies are counted), a bound between the two refuses the filled export
 *     only, and a refused export names the record.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { dropSituation, ensureSituation } from '../../src/core/test_data/situations/situation.ts';
import { openExportGrid } from '../../src/diffusion/export/grid.ts';
import { mirrorPieces } from '../../src/diffusion/export/join_atoms.ts';
import { assertRecordOutputBound } from '../../src/diffusion/export/record_bound.ts';
import {
	ZZBIB_AUTHORSHIP,
	ZZBIB_DATE,
	ZZBIB_MAIN_ID,
	ZZBIB_MAIN_SECTION,
	ZZBIB_PORTAL,
	ZZBIB_PUB,
	ZZBIB_PUB_SECTION,
	ZZBIB_REF_SECTION,
	ZZBIB_SITUATION,
	ZZBIB_TITLE,
} from '../helpers/zzbib_export_chain.ts';

function refusalOf(run: () => unknown): Record<string, unknown> | null {
	try {
		run();
		return null;
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		return { code: error.code, details: error.details, coordinates: error.coordinates };
	}
}

describe('1. the bound', () => {
	test('exactly the limit passes, one more is refused naming the record; the default is DEDALO_EXPORT_RECORD_MAX_CHARS', () => {
		expect(
			refusalOf(() => assertRecordOutputBound({ what: 'record rows', chars: 100, record: 7 }, 100)),
		).toBeNull();
		expect(
			refusalOf(() => assertRecordOutputBound({ what: 'record rows', chars: 101, record: 7 }, 100)),
		).toEqual({
			code: 'export.format_limit',
			details: { format: 'export_record', limit: 100 },
			coordinates: { value: 101, record: 7 },
		});
		const limit = config.ops.exportRecordMaxChars;
		expect(limit).toBeGreaterThanOrEqual(1_048_576);
		expect(
			refusalOf(() => assertRecordOutputBound({ what: 'parents mirror', chars: limit })),
		).toBeNull();
		expect(
			refusalOf(() => assertRecordOutputBound({ what: 'parents mirror', chars: limit + 1 }))?.code,
		).toBe('export.format_limit');
	});
});

describe('2. RCX-075: the parents mirror is sized before it is built', () => {
	test('a mirror past the bound is refused from its piece count; a small one is unchanged', () => {
		const glue = ' | ';
		const chain = 'c'.repeat(40);
		const pieces = Math.ceil(config.ops.exportRecordMaxChars / 40) + 1;
		const text = Array.from({ length: pieces }, () => 'a').join(glue);
		const started = performance.now();
		const refused = refusalOf(() => mirrorPieces(text, glue, chain));
		const elapsed = performance.now() - started;
		expect(refused?.code).toBe('export.format_limit');
		expect(refused?.details).toEqual({
			format: 'export_record',
			limit: config.ops.exportRecordMaxChars,
		});
		expect(refused?.coordinates).toEqual({ value: pieces * 40 + (pieces - 1) * glue.length });
		// counted, not built: the refused output would be > 32 Mi chars
		expect(elapsed).toBeLessThan(2_000);
		// control: the mirror of a small term is one chain per piece
		expect(mirrorPieces('x | y | z', glue, 'A > B')).toBe('A > B | A > B | A > B');
		expect(mirrorPieces('xyz', '', 'A > B')).toBe('A > B');
	});
});

describe('3. RCX-074: grid_value rows are sized before they are built', () => {
	let principal!: Principal;

	beforeAll(async () => {
		await ensureSituation(ZZBIB_SITUATION);
		principal = await resolvePrincipal(-1);
	});

	afterAll(async () => {
		expect(await dropSituation(ZZBIB_SITUATION)).toBe(0);
	});

	const step = (section_tipo: string, component_tipo: string, model: string) => ({
		section_tipo,
		component_tipo,
		model,
		name: component_tipo,
	});
	const PORTAL = step(ZZBIB_MAIN_SECTION, ZZBIB_PORTAL, 'component_portal');
	const PUB = step(ZZBIB_REF_SECTION, ZZBIB_PUB, 'component_autocomplete');
	const options = (fill: boolean): Record<string, unknown> => ({
		section_tipo: ZZBIB_MAIN_SECTION,
		model: 'section',
		data_format: 'grid_value',
		breakdown: 'rows',
		fill_the_gaps: fill,
		ar_ddo_to_export: [
			{ path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_TITLE, 'component_input_text')] },
			{ path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_DATE, 'component_date')] },
			{ path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_AUTHORSHIP, 'component_autocomplete')] },
		],
		sqo: {
			section_tipo: [ZZBIB_MAIN_SECTION],
			limit: 0,
			offset: 0,
			filter_by_locators: [{ section_tipo: ZZBIB_MAIN_SECTION, section_id: String(ZZBIB_MAIN_ID) }],
		},
	});

	/** 'ok:<rows>' or the refusal code + coordinates. */
	async function exportWith(fill: boolean, recordMaxChars: number): Promise<string> {
		const grid = await openExportGrid(
			{ principal, options: options(fill), applicationLang: config.menu.applicationLang },
			{ recordMaxChars },
		);
		let rows = 0;
		try {
			for await (const line of grid.lines) if (line.t === 'row') rows++;
			return `ok:${rows}`;
		} catch (error) {
			if (!isDedaloError(error)) throw error;
			return `${error.code}:${JSON.stringify(error.coordinates?.record)}`;
		}
	}

	/** The smallest bound the export passes (bisection; the refusal is monotone in the bound). */
	async function smallestPassing(fill: boolean): Promise<number> {
		let low = 1;
		let high = 100_000;
		expect(await exportWith(fill, high)).toBe('ok:4');
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if ((await exportWith(fill, mid)).startsWith('ok:')) high = mid;
			else low = mid + 1;
		}
		return low;
	}

	test('the filled copies are counted: a bound between the two thresholds refuses the filled export only, naming the record', async () => {
		const nofill = await smallestPassing(false);
		const fill = await smallestPassing(true);
		expect(nofill).toBeGreaterThan(1);
		expect(fill).toBeGreaterThan(nofill);
		expect(await exportWith(false, fill - 1)).toBe('ok:4');
		expect(await exportWith(true, fill - 1)).toBe(
			`export.format_limit:${JSON.stringify(String(ZZBIB_MAIN_ID))}`,
		);
		expect(await exportWith(true, fill)).toBe('ok:4');
	}, 120_000);
});
