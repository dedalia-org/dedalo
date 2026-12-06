/**
 * THE RECORD OUTPUT BOUND (RCX-074 / RCX-075, RC deep audit 2026-11-29;
 * src/diffusion/export/record_bound.ts, DEDALO_EXPORT_RECORD_MAX_CHARS).
 *
 * A record's export output was built whole in memory before any quota saw it:
 * grid_value + fill_the_gaps copies record-level values onto every row of the
 * record (rows × text), the WC-049 parents mirror repeats the ancestor chain
 * once per piece of the term (pieces × chain). Both sizes are now computed from
 * the inputs and refused (`export.record_too_large` {limit, section_id}) BEFORE
 * the output is built.
 *
 * Legs:
 *  1. the bound itself: exactly the limit passes, one more is refused (record
 *     id + limit stated), the default is the config key;
 *  2. RCX-075: a mirror past the bound is refused from its piece count — the
 *     mirror is never split/built (String.prototype.split spied: zero calls on
 *     the refused path) — and a small mirror is unchanged;
 *  2b. the bound is the CELL's: several inner records, each under it, whose
 *     mirrors sum past it, are refused naming the export record;
 *  2c. the grid's row prediction never undercounts a join: short atoms under
 *     a long ontology separator are sized with their separators;
 *  3. RCX-074 through the real grid (the zzbib chain, record 960001, 4 rows):
 *     the smallest passing bound is LARGER with fill_the_gaps (the filled
 *     copies are counted), a bound between the two refuses the filled export
 *     only, and a refused export names the record.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { dropSituation, ensureSituation } from '../../src/core/test_data/situations/situation.ts';
import type { ExportSegment, GridAtom } from '../../src/diffusion/export/atoms.ts';
import { openExportGrid } from '../../src/diffusion/export/grid.ts';
import {
	joinExportAtoms,
	joinExportAtomsMirrored,
	joinedCharsBound,
	mirrorPieces,
} from '../../src/diffusion/export/join_atoms.ts';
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
			code: 'export.record_too_large',
			details: { limit: 100, section_id: 7 },
			coordinates: { value: 101, record: 7 },
		});
		const limit = config.ops.exportRecordMaxChars;
		expect(limit).toBeGreaterThanOrEqual(1_048_576);
		expect(
			refusalOf(() => assertRecordOutputBound({ what: 'parents mirror', chars: limit, record: 7 })),
		).toBeNull();
		expect(
			refusalOf(() =>
				assertRecordOutputBound({ what: 'parents mirror', chars: limit + 1, record: 7 }),
			)?.code,
		).toBe('export.record_too_large');
	});
});

describe('2. RCX-075: the parents mirror is sized before it is built', () => {
	test('a mirror past the bound is refused from its piece count; a small one is unchanged', () => {
		const glue = ' | ';
		const chain = 'c'.repeat(40);
		const pieces = Math.ceil(config.ops.exportRecordMaxChars / 40) + 1;
		const text = Array.from({ length: pieces }, () => 'a').join(glue);
		// counted, not built: the mirror is built by splitting the text — a
		// refusal must come before any split (a post-build check would split)
		const split = String.prototype.split;
		let splits = 0;
		String.prototype.split = function (this: string, ...args: Parameters<typeof split>) {
			splits++;
			return split.apply(this, args);
		} as typeof split;
		let refused: Record<string, unknown> | null;
		try {
			refused = refusalOf(() => mirrorPieces(text, glue, chain, { chars: 0, record: 7 }));
		} finally {
			String.prototype.split = split;
		}
		expect(splits).toBe(0);
		expect(refused?.code).toBe('export.record_too_large');
		expect(refused?.details).toEqual({ limit: config.ops.exportRecordMaxChars, section_id: 7 });
		expect(refused?.coordinates).toEqual({
			value: pieces * 40 + (pieces - 1) * glue.length,
			record: 7,
		});
		// control: the mirror of a small term is one chain per piece
		const tally = () => ({ chars: 0, record: 7 });
		expect(mirrorPieces('x | y | z', glue, 'A > B', tally())).toBe('A > B | A > B | A > B');
		expect(mirrorPieces('xyz', '', 'A > B', tally())).toBe('A > B');
	});
});

/** A value cell: `records` inner records of `term` under a ' | ' portal, each
 * with its own parents `chain` (the WC-049 mirror depth = 1). */
function mirroredRecords(
	records: number,
	term: string,
	chain: string,
	glue = ' | ',
	limit?: number,
) {
	const portal = {
		section_tipo: 'test3',
		component_tipo: 'test80',
		model: 'component_portal',
		item_index: null,
		section_id: 1,
		records_separator: glue,
	} as ExportSegment;
	const leaf = (index: number, subId?: string) =>
		({
			section_tipo: 'test2',
			component_tipo: 'test52',
			model: 'component_input_text',
			item_index: index,
			section_id: index + 1,
			...(subId === undefined ? {} : { sub_id: subId }),
		}) as ExportSegment;
	const atom = (value: string, segments: ExportSegment[]): GridAtom => ({
		value,
		cellType: 'text',
		model: 'component_input_text',
		segments,
	});
	const indexes = Array.from({ length: records }, (_, index) => index);
	return joinExportAtomsMirrored(
		indexes.map((index) => atom(term, [portal, leaf(index)])),
		indexes.map((index) => atom(chain, [portal, leaf(index, 'parents')])),
		1,
		4242,
		limit,
	);
}

describe('2b. RCX-075: the mirror bound is the whole CELL, never one inner record', () => {
	test('records each under the bound whose mirrors SUM past it are refused, naming the export record', () => {
		const limit = config.ops.exportRecordMaxChars;
		// one record's mirror: 8 pieces × chain ≈ limit / 3 — under the bound alone
		const chain = 'c'.repeat(Math.floor(limit / 24));
		const term = Array.from({ length: 8 }, () => 'a').join(' | ');
		const one = 8 * chain.length + 7 * 3;
		expect(one).toBeLessThan(limit);
		expect(refusalOf(() => mirroredRecords(1, term, chain))).toBeNull();
		// four of them: each passes alone, the cell is 4 × one > the bound
		expect(4 * one).toBeGreaterThan(limit);
		const refused = refusalOf(() => mirroredRecords(4, term, chain));
		expect(refused?.code).toBe('export.record_too_large');
		expect(refused?.details).toEqual({ limit, section_id: 4242 });
		// control: the cell's mirror is every record's, joined on the record glue
		const small = mirroredRecords(3, 'x | y', 'A > B');
		expect(small.text).toBe('x | y | x | y | x | y');
		expect(small.mirror).toBe('A > B | A > B | A > B | A > B | A > B | A > B');
	});

	test('the tally is EXACT: the built mirror length passes as the limit, one less refuses', () => {
		const built = mirroredRecords(3, 'x | y', 'A > B').mirror.length;
		expect(refusalOf(() => mirroredRecords(3, 'x | y', 'A > B', ' | ', built))).toBeNull();
		expect(refusalOf(() => mirroredRecords(3, 'x | y', 'A > B', ' | ', built - 1))?.code).toBe(
			'export.record_too_large',
		);
	});

	test('levels BELOW the mirror are not tallied: a record whose term joins sub-values is measured at its built mirror', () => {
		// each record's term folds two sub-values one level below the mirror depth;
		// that level's mirrors are discarded (the mirror level repeats the chain per
		// piece) — tallying their separators overcounted and refused a fitting cell
		const portal = {
			section_tipo: 'test3',
			component_tipo: 'test80',
			model: 'component_portal',
			item_index: null,
			section_id: 1,
			records_separator: ' | ',
		} as ExportSegment;
		const segment = (index: number, tipo: string, subId?: string): ExportSegment =>
			({
				section_tipo: 'test2',
				component_tipo: tipo,
				model: 'component_portal',
				item_index: index,
				section_id: index + 1,
				records_separator: '-'.repeat(20),
				...(subId === undefined ? {} : { sub_id: subId }),
			}) as ExportSegment;
		const atom = (value: string, segments: ExportSegment[]): GridAtom => ({
			value,
			cellType: 'text',
			model: 'component_input_text',
			segments,
		});
		const term = [0, 1].flatMap((record) =>
			[0, 1].map((sub) =>
				atom(`t${record}${sub}`, [portal, segment(record, 'test81'), segment(sub, 'test52')]),
			),
		);
		const chains = [0, 1].map((record) =>
			atom('C', [portal, segment(record, 'test81', 'parents')]),
		);
		const cell = (limit?: number) => joinExportAtomsMirrored(term, chains, 1, 9, limit);
		const built = cell().mirror.length;
		expect(built).toBeGreaterThan(0);
		expect(refusalOf(() => cell(built))).toBeNull();
		expect(refusalOf(() => cell(built - 1))?.code).toBe('export.record_too_large');
	});
});

describe('2c. RCX-074: the row prediction counts every separator the join emits', () => {
	const segment = (index: number | null, separator: string): ExportSegment =>
		({
			section_tipo: 'test3',
			component_tipo: 'test80',
			model: 'component_portal',
			item_index: index,
			section_id: 1,
			records_separator: separator,
			fields_separator: separator,
		}) as ExportSegment;
	const atomsOf = (count: number, separator: string): GridAtom[] =>
		Array.from({ length: count }, (_, index) => ({
			value: 'v',
			cellType: 'text',
			model: 'component_input_text',
			segments: [segment(index, separator), segment(0, separator)],
		}));

	test('short atoms under a long separator: the bound is never below the joined length', () => {
		for (const separator of ['', ' | ', '-'.repeat(50)]) {
			for (const count of [1, 2, 7, 40]) {
				const atoms = atomsOf(count, separator);
				const joined = joinExportAtoms(atoms).length;
				expect(joinedCharsBound(atoms)).toBeGreaterThanOrEqual(joined);
			}
		}
		// the case is real: a 50-char separator joins 40 one-char atoms into far
		// more than value + 1 per atom (the old prediction)
		const long = atomsOf(40, '-'.repeat(50));
		expect(joinExportAtoms(long).length).toBeGreaterThan(40 * 2);
	});

	test('exactly at the predicted bound passes; one below it refuses (the prediction is what is checked)', () => {
		const atoms = atomsOf(40, '-'.repeat(50));
		const predicted = joinedCharsBound(atoms);
		expect(
			refusalOf(() =>
				assertRecordOutputBound({ what: 'record rows', chars: predicted, record: 1 }, predicted),
			),
		).toBeNull();
		expect(
			refusalOf(() =>
				assertRecordOutputBound(
					{ what: 'record rows', chars: predicted, record: 1 },
					predicted - 1,
				),
			)?.code,
		).toBe('export.record_too_large');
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
			`export.record_too_large:${JSON.stringify(String(ZZBIB_MAIN_ID))}`,
		);
		expect(await exportWith(true, fill)).toBe('ok:4');
	}, 120_000);

	test('the real grid never builds rows past the bound: a bound one below the BUILT rows refuses (short values joined by a longer separator)', async () => {
		// one publication's title holds twelve one-character values: the grid
		// cell JOINS them with the leaf's ' | ' — 11 three-character separators a
		// per-atom "value + 1" prediction undercounts (24 predicted, 45 built),
		// letting rows past the bound be built
		const glue = ' | ';
		const table = (await getMatrixTableFromTipo(ZZBIB_PUB_SECTION)) as string;
		const [saved] = (await sql.unsafe(
			`SELECT string->$1 AS slot FROM "${table}" WHERE section_tipo = $2 AND section_id = 960201`,
			[ZZBIB_TITLE, ZZBIB_PUB_SECTION],
		)) as { slot: { lang: string }[] }[];
		const lang = saved?.slot?.[0]?.lang as string;
		const setTitles = (items: unknown[]) =>
			sql.unsafe(
				`UPDATE "${table}" SET string = jsonb_set(string, $1::text[], $2::text::jsonb)
				WHERE section_tipo = $3 AND section_id = 960201`,
				[`{${ZZBIB_TITLE}}`, JSON.stringify(items), ZZBIB_PUB_SECTION],
			);
		const titled = (): Record<string, unknown> => ({
			...options(false),
			ar_ddo_to_export: [
				{
					path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_TITLE, 'component_input_text')],
				},
			],
		});
		const open = (recordMaxChars: number) =>
			openExportGrid(
				{ principal, options: titled(), applicationLang: config.menu.applicationLang },
				{ recordMaxChars },
			);
		await setTitles(
			Array.from({ length: 12 }, (_, index) => ({ id: index + 1, lang, value: 'x' })),
		);
		try {
			// the built rows: every cell of every row of the one record
			let built = 0;
			let glued = false;
			for await (const line of (await open(1_000_000)).lines) {
				if (line.t !== 'row') continue;
				for (const value of Object.values((line as { c: Record<string, unknown> }).c)) {
					built += String(value).length;
					glued ||= String(value).includes(glue);
				}
			}
			expect(glued, 'FLOOR: the twelve values were joined in one built cell').toBe(true);
			let refusal: unknown = null;
			try {
				for await (const _line of (await open(built - 1)).lines) {
					// drain
				}
			} catch (error) {
				refusal = error;
			}
			expect(isDedaloError(refusal) && refusal.code).toBe('export.record_too_large');
			expect(isDedaloError(refusal) && refusal.details).toEqual({
				limit: built - 1,
				section_id: String(ZZBIB_MAIN_ID),
			});
		} finally {
			await setTitles(saved?.slot ?? []);
		}
	}, 120_000);
});
