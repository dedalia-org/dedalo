/**
 * Gate: ONE running output tally per export record, and the export's other
 * size laws judged before the work (C10, delta re-audit 2026-12-13).
 *
 *  A. RCY-047 — the resolver walk charges every PATH NODE to the record's
 *     tally (zzbib chain: main → 3 refs → 3 pubs = 7 nodes), and a bound below
 *     them refuses before the walk goes on;
 *  B. RCY-047 — every atom the walk keeps is charged (its text, its join
 *     separators, its segment) on top of the nodes, exactly;
 *  C. RCY-014 — a dedalo_raw cell is charged its text: the bound one below it
 *     refuses, at it the export passes;
 *  D. RCY-014 — a repeated ddo exports once: [d, d] yields the lines of [d]
 *     (grid_value — the copy used to join every value twice);
 *  E. RCY-048 — the column ceiling refuses the column past it
 *     (`export.format_limit` {format:'table_columns'});
 *  F. RCY-046 — the buffered envelope's total size is capped, and the refusal
 *     releases the selection slot;
 *  G. RCY-173 — an oversized caller separator refuses the export AT OPEN: no
 *     cursor, no line;
 *  H. RCY-049 — the run shape is read once: junk fill_the_gaps refused, junk
 *     data_format / breakdown recorded as the run's fallback, the meta line
 *     carries the value the run used;
 *  I. RCX-073 residue — a request-path cursor CUT by its lifetime stops the
 *     walk at the next record, not after its already-fetched page;
 *  J. RCZ-027 — every relation fan-out (locator × child) visit charges the
 *     tally, so a fan-out of empty leaves is refused at the bound;
 *  J2. RDA-234 — the run's signal ends the walk INSIDE a record (the queued
 *     admission has no lifetime timer, so the cursor alone never said it);
 *  K. RCZ-129 — a captured media address charges the tally (kept value, or
 *     dropped for want of an export base); K2: a repeated read once, in O(1); A/B also pin RCZ-042's per-leaf path weight.
 *
 * Built situation only (the zzbib chain, the test3 playground read-only).
 */

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as configModule from '../../src/config/config.ts';
import {
	chargeRequestBudget,
	RequestBudget,
	runWithRequestBudget,
} from '../../src/core/api/request_budget.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { dropSituation, ensureSituation } from '../../src/core/test_data/situations/situation.ts';
import {
	__test as atomsTest,
	collectGridAtoms,
	createExportRun,
} from '../../src/diffusion/export/atoms.ts';
import { compileExportPlan } from '../../src/diffusion/export/compile_columns.ts';
import {
	drainBufferedGrid,
	exportRunShape,
	openExportGrid,
} from '../../src/diffusion/export/grid.ts';
import { atomCharsBound } from '../../src/diffusion/export/join_atoms.ts';
import { ndjsonStream } from '../../src/diffusion/export/ndjson_stream.ts';
import {
	openRecordTally,
	PATH_NODE_CHARS,
	WALK_CHECKPOINT_EVERY,
} from '../../src/diffusion/export/record_bound.ts';
import { exportSelectionSlots } from '../../src/diffusion/export/selection_cursor.ts';
import { resolveRecordAtoms } from '../../src/diffusion/resolve/resolver.ts';
import { manifestOptions } from '../../tools/tool_export/server/export_job.ts';
import {
	ZZBIB_AUTHORSHIP,
	ZZBIB_DATE,
	ZZBIB_IMAGE,
	ZZBIB_LITERAL,
	ZZBIB_MAIN_ID,
	ZZBIB_MAIN_SECTION,
	ZZBIB_MEDIA_ID,
	ZZBIB_MEDIA_SECTION,
	ZZBIB_PORTAL,
	ZZBIB_PUB,
	ZZBIB_PUB_SECTION,
	ZZBIB_REF_SECTION,
	ZZBIB_SITUATION,
	ZZBIB_TITLE,
} from '../helpers/zzbib_export_chain.ts';

const { config } = configModule;
/** The real module, kept to put back after the leg that takes its export base away. */
const REAL_CONFIG_MODULE = { ...configModule };

const step = (section_tipo: string, component_tipo: string, model: string) => ({
	section_tipo,
	component_tipo,
	model,
	name: component_tipo,
});
const PORTAL = step(ZZBIB_MAIN_SECTION, ZZBIB_PORTAL, 'component_portal');
const PUB = step(ZZBIB_REF_SECTION, ZZBIB_PUB, 'component_autocomplete');
const TITLE_DDO = {
	path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_TITLE, 'component_input_text')],
};
const DATE_DDO = { path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_DATE, 'component_date')] };
const AUTHORS_DDO = {
	path: [PORTAL, PUB, step(ZZBIB_PUB_SECTION, ZZBIB_AUTHORSHIP, 'component_autocomplete')],
};
const LITERAL_DDO = {
	path: [step(ZZBIB_MAIN_SECTION, ZZBIB_LITERAL, 'component_input_text')],
};

function exportOptions(
	dataFormat: string,
	ddos: unknown[],
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		section_tipo: ZZBIB_MAIN_SECTION,
		model: 'section',
		data_format: dataFormat,
		breakdown: 'rows',
		ar_ddo_to_export: ddos,
		sqo: {
			section_tipo: [ZZBIB_MAIN_SECTION],
			filter_by_locators: [{ section_tipo: ZZBIB_MAIN_SECTION, section_id: String(ZZBIB_MAIN_ID) }],
		},
		...extra,
	};
}

let principal!: Principal;

beforeAll(async () => {
	await ensureSituation(ZZBIB_SITUATION);
	principal = await resolvePrincipal(-1);
});

afterAll(async () => {
	expect(await dropSituation(ZZBIB_SITUATION)).toBe(0);
});

/** Every line of an export, or the refusal's code + details. */
async function linesOf(
	options: Record<string, unknown>,
	runOptions: Parameters<typeof openExportGrid>[1] = {},
): Promise<Record<string, unknown>[] | { code: string; details: unknown }> {
	try {
		const grid = await openExportGrid(
			{ principal, options, applicationLang: config.menu.applicationLang },
			runOptions,
		);
		const lines: Record<string, unknown>[] = [];
		for await (const line of grid.lines) lines.push(line);
		return lines;
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		return { code: error.code, details: error.details };
	}
}

async function titleField() {
	const plan = await compileExportPlan([TITLE_DDO], ZZBIB_MAIN_SECTION);
	return plan.sections[0]?.fields[0] as NonNullable<(typeof plan.sections)[0]>['fields'][0];
}

describe('RCY-047: the walk and its atoms charge the record tally before they are kept', () => {
	test('A every path node is charged; a bound below them refuses the walk', async () => {
		const field = await titleField();
		const run = createExportRun();
		const tally = openRecordTally(String(ZZBIB_MAIN_ID), 1_000_000);
		run.atoms.recordTally = tally;
		await resolveRecordAtoms(run.atoms, field, ZZBIB_MAIN_SECTION, ZZBIB_MAIN_ID);
		// main → 3 references → 3 publications = 7 nodes; each of the 3 leaf
		// events KEEPS a 3-step path (owners + positions), charged by that
		// weight (RCZ-042 — a constant per node let an 11k-step path pin GBs)
		expect(tally.chars).toBe(7 * PATH_NODE_CHARS + 3 * (3 * PATH_NODE_CHARS));
		expect(tally.nodes).toBe(7);

		const bounded = createExportRun();
		bounded.atoms.recordTally = openRecordTally(String(ZZBIB_MAIN_ID), 6 * PATH_NODE_CHARS);
		const refusal = await resolveRecordAtoms(
			bounded.atoms,
			field,
			ZZBIB_MAIN_SECTION,
			ZZBIB_MAIN_ID,
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.code).toBe('export.record_too_large');
	});

	test('B every kept atom is charged on top of the nodes — exactly', async () => {
		const field = await titleField();
		const run = createExportRun();
		const tally = openRecordTally(String(ZZBIB_MAIN_ID), 1_000_000);
		run.atoms.recordTally = tally;
		const atoms = await collectGridAtoms(
			run,
			field,
			ZZBIB_MAIN_SECTION,
			ZZBIB_MAIN_ID,
			config.menu.applicationLang,
			[],
		);
		expect(atoms.length, 'FLOOR: the walk kept atoms').toBeGreaterThan(0);
		const atomCharges = atoms.reduce(
			(sum, atom) => sum + atomCharsBound(atom) + PATH_NODE_CHARS,
			0,
		);
		expect(tally.chars).toBe(7 * PATH_NODE_CHARS + 3 * (3 * PATH_NODE_CHARS) + atomCharges);
	});

	test('J RCZ-027 every relation fan-out visit is charged — a fan-out of empty leaves is bounded too', async () => {
		// [PORTAL] as the LEAF: the walk fans out into the portal's own config
		// children per locator (fanOutRelation). Those visits keep atoms only
		// when a value is there; the bound must count the VISITS.
		const plan = await compileExportPlan([{ path: [PORTAL] }], ZZBIB_MAIN_SECTION);
		const field = plan.sections[0]?.fields[0] as NonNullable<
			(typeof plan.sections)[0]
		>['fields'][0];
		const run = createExportRun();
		const tally = openRecordTally(String(ZZBIB_MAIN_ID), 1_000_000);
		run.atoms.recordTally = tally;
		const atoms = await collectGridAtoms(
			run,
			field,
			ZZBIB_MAIN_SECTION,
			ZZBIB_MAIN_ID,
			config.menu.applicationLang,
			[],
		);
		const declared = 1; // the one declared node (the portal on the main record)
		const visits = (tally.nodes ?? 0) - declared;
		// FLOOR: 3 locators × at least one config child each
		expect(visits, 'FLOOR: the fan-out visited').toBeGreaterThanOrEqual(3);
		expect(
			atoms.length,
			'FLOOR: the fan-out kept atoms (so the visits are real reads)',
		).toBeGreaterThan(0);
		// THE VISITS ALONE REFUSE: a bound that admits everything this record
		// charged EXCEPT its fan-out visits — exactly what a walk that did not
		// charge them would total — refuses it.
		const bounded = createExportRun();
		bounded.atoms.recordTally = openRecordTally(
			String(ZZBIB_MAIN_ID),
			tally.chars - visits * PATH_NODE_CHARS,
		);
		const refusal = await collectGridAtoms(
			bounded,
			field,
			ZZBIB_MAIN_SECTION,
			ZZBIB_MAIN_ID,
			config.menu.applicationLang,
			[],
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.code).toBe('export.record_too_large');
	});

	test('J2 RDA-234 a stop is seen inside a record, by a queued run too', async () => {
		// a fan-out longer than one checkpoint interval: the title column repeated, each
		// copy its own column (a distinct label), so ONE record walks past WALK_CHECKPOINT_EVERY nodes
		const copies = Math.ceil(WALK_CHECKPOINT_EVERY / 7) * 4;
		const ddos = Array.from({ length: copies }, (_, i) => ({ ...TITLE_DDO, label: `c${i}` }));
		const controller = new AbortController();
		const grid = await openExportGrid(
			{
				principal,
				options: exportOptions('value', ddos),
				applicationLang: config.menu.applicationLang,
			},
			{ signal: controller.signal, selectionAdmission: 'queue' },
		);
		expect((await grid.lines.next()).value?.t).toBe('meta');
		// the stop lands right AFTER the producer's last look before the record: the batch
		// boundary is the first, the record's own the second
		let looks = 0;
		let stopped = false;
		Object.defineProperty(controller.signal, 'aborted', {
			get: () => {
				looks++;
				if (looks === 2) queueMicrotask(() => (stopped = true));
				return stopped;
			},
		});
		const walk = await grid.lines.next();
		expect(walk).toEqual({ done: true, value: undefined });
	});

	test('K RCZ-129 a captured media read is charged, kept or dropped', async () => {
		const plan = await compileExportPlan(
			[{ path: [step(ZZBIB_MEDIA_SECTION, ZZBIB_IMAGE, 'component_image')] }],
			ZZBIB_MEDIA_SECTION,
		);
		const field = plan.sections[0]?.fields[0] as NonNullable<
			(typeof plan.sections)[0]
		>['fields'][0];
		const charged = async (capture: boolean, dropped?: unknown[]) => {
			const run = createExportRun();
			if (capture) run.captureMedia = true;
			if (dropped !== undefined) run.droppedMedia = dropped as never;
			const tally = openRecordTally(String(ZZBIB_MEDIA_ID), 1_000_000);
			run.atoms.recordTally = tally;
			const atoms = await collectGridAtoms(
				run,
				field,
				ZZBIB_MEDIA_SECTION,
				ZZBIB_MEDIA_ID,
				config.menu.applicationLang,
				[],
			);
			const atomCharges = atoms.reduce(
				(sum, atom) => sum + atomCharsBound(atom) + PATH_NODE_CHARS,
				0,
			);
			return [atoms.length, tally.chars - 2 * PATH_NODE_CHARS - atomCharges];
		};
		// without capture nothing but the node, its path and its atoms
		expect(await charged(false)).toEqual([1, 0]);
		// a capturing walk: the one distinct address read is charged once
		expect(await charged(true)).toEqual([1, PATH_NODE_CHARS]);

		// DROPPED: with no export base (the default installation) the leaf has no URL and
		// keeps no atom; what it read is still charged and still reported (RDA-1661)
		const dropped: unknown[] = [];
		mock.module('../../src/config/config.ts', () => ({
			...REAL_CONFIG_MODULE,
			config: { ...config, media: { ...config.media, exportBase: undefined } },
		}));
		try {
			expect(await charged(true, dropped)).toEqual([0, PATH_NODE_CHARS]);
		} finally {
			mock.module('../../src/config/config.ts', () => REAL_CONFIG_MODULE);
		}
		expect(dropped).toEqual([
			{
				sectionTipo: ZZBIB_MEDIA_SECTION,
				sectionId: ZZBIB_MEDIA_ID,
				componentTipo: ZZBIB_IMAGE,
			},
		]);
	});

	test('K2 RCZ-129 a repeated media read is charged once, and finding it does not cost the list', () => {
		/** `count` distinct addresses, each read twice; every look at an address is counted. */
		const captureOf = (count: number) => {
			let looks = 0;
			const run = createExportRun();
			run.captureMedia = true;
			const tally = openRecordTally('1', 1_000_000_000);
			run.atoms.recordTally = tally;
			const capture = atomsTest.mediaCapture(run, {});
			if (capture === null) throw new Error('the run does not capture');
			for (const id of [...Array(count).keys(), ...Array(count).keys()]) {
				capture.opts.onMediaRead?.({
					get sectionTipo() {
						looks++;
						return ZZBIB_MEDIA_SECTION;
					},
					sectionId: id,
					componentTipo: ZZBIB_IMAGE,
				});
			}
			expect(capture.media).toHaveLength(count);
			expect(tally.chars).toBe(count * PATH_NODE_CHARS);
			return looks;
		};
		const looks = captureOf(100);
		expect(looks).toBeGreaterThan(0);
		// four times the addresses, four times the looks (a scan of the list: sixteen)
		expect(captureOf(400)).toBe(looks * 4);
	});
});

describe('RCY-014: one record, one tally, every format', () => {
	test('C a dedalo_raw cell is charged its text', async () => {
		const options = exportOptions('dedalo_raw', [LITERAL_DDO]);
		const lines = await linesOf(options, { recordMaxChars: 1_000_000 });
		if (!Array.isArray(lines)) throw new Error(`unexpected refusal ${JSON.stringify(lines)}`);
		const row = lines.find((line) => line.t === 'row') as { c: Record<string, unknown> };
		const cell = Object.values(row.c).find(
			(value) => typeof value === 'string' && value.startsWith('{"dedalo_data"'),
		) as string;
		expect(cell, 'FLOOR: the raw cell was exported').toBeDefined();
		expect(Array.isArray(await linesOf(options, { recordMaxChars: cell.length }))).toBe(true);
		expect(await linesOf(options, { recordMaxChars: cell.length - 1 })).toEqual({
			code: 'export.record_too_large',
			details: { limit: cell.length - 1, section_id: String(ZZBIB_MAIN_ID) },
		});
	});

	test('D a repeated ddo exports once: [d, d] yields the lines of [d]', async () => {
		for (const format of ['grid_value', 'value']) {
			const once = await linesOf(exportOptions(format, [TITLE_DDO]));
			const twice = await linesOf(exportOptions(format, [TITLE_DDO, TITLE_DDO]));
			expect(Array.isArray(once)).toBe(true);
			expect([format, twice]).toEqual([format, once]);
		}
	});

	test('D2 key order is not identity; a removed copy keeps every later entry its CALLER index', async () => {
		// the same ddo with every object's keys reversed (the ddo and each path step)
		const reverseKeys = (value: object) => Object.fromEntries(Object.entries(value).reverse());
		const flagged = { path: TITLE_DDO.path, value_with_parents: false };
		const reordered = reverseKeys({ ...flagged, path: flagged.path.map(reverseKeys) });
		expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(flagged));
		for (const format of ['grid_value', 'value']) {
			const once = await linesOf(exportOptions(format, [flagged]));
			const both = await linesOf(exportOptions(format, [flagged, reordered]));
			expect([format, both]).toEqual([format, once]);
		}
		// [A, A, bad]: the refusal names the caller's index of `bad` (2), not 1
		const bad = { ...TITLE_DDO, value_with_references: true };
		const refusal = await openExportGrid(
			{
				principal,
				options: exportOptions('value', [TITLE_DDO, TITLE_DDO, bad]),
				applicationLang: config.menu.applicationLang,
			},
			{},
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.publicMessage).toContain(
			'ar_ddo_to_export[2].value_with_references',
		);
	});

	test('D3 a declared list longer than the column ceiling is refused before any is read', async () => {
		const many = Array.from({ length: config.ops.tableMaxColumns + 1 }, () => TITLE_DDO);
		expect(await linesOf(exportOptions('value', many))).toEqual({
			code: 'export.format_limit',
			details: { format: 'table_columns', limit: config.ops.tableMaxColumns },
		});
		const atCeiling = Array.from({ length: config.ops.tableMaxColumns }, () => TITLE_DDO);
		expect(Array.isArray(await linesOf(exportOptions('value', atCeiling)))).toBe(true);
	});
});

describe('RCY-048 / RCY-046: the run and the envelope are bounded', () => {
	test('E the column past the ceiling is refused before it exists', async () => {
		const options = exportOptions('grid_value', [TITLE_DDO, DATE_DDO, AUTHORS_DDO]);
		const full = await linesOf(options);
		if (!Array.isArray(full)) throw new Error(`unexpected refusal ${JSON.stringify(full)}`);
		const columns = full.filter((line) => line.t === 'col').length;
		expect(columns, 'FLOOR: several columns').toBeGreaterThan(2);
		expect(Array.isArray(await linesOf(options, { maxColumns: columns }))).toBe(true);
		expect(await linesOf(options, { maxColumns: columns - 1 })).toEqual({
			code: 'export.format_limit',
			details: { format: 'table_columns', limit: columns - 1 },
		});
	});

	test('F the buffered envelope is capped by its total size; the refusal releases the slot', async () => {
		const open = () =>
			openExportGrid(
				{
					principal,
					options: exportOptions('grid_value', [TITLE_DDO, AUTHORS_DDO]),
					applicationLang: config.menu.applicationLang,
				},
				{},
			);
		const whole = await drainBufferedGrid(await open(), 1_000_000_000);
		expect((whole.rows as unknown[]).length, 'FLOOR: rows were buffered').toBeGreaterThan(0);
		const inUse = exportSelectionSlots().inUse;
		const refusal = await drainBufferedGrid(await open(), 100).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && [refusal.code, refusal.details]).toEqual([
			'export.format_limit',
			{ format: 'json_envelope', limit: 100 },
		]);
		expect(exportSelectionSlots().inUse).toBe(inUse);
	});

	test('F2 the cap counts each kept line AS SERIALIZED: exactly its JSON passes, one less refuses', async () => {
		const open = () =>
			openExportGrid(
				{
					principal,
					options: exportOptions('dedalo_raw', [LITERAL_DDO]),
					applicationLang: config.menu.applicationLang,
				},
				{},
			);
		const whole = await drainBufferedGrid(await open(), 1_000_000_000);
		const kept = [
			...(whole.columns as unknown[]),
			...(whole.rows as unknown[]),
			whole.end as unknown,
		];
		// dedalo_raw cells are JSON text: their quotes cost 2 characters serialized
		expect(JSON.stringify(whole.rows)).toContain('\\"');
		const serialized = kept.reduce((sum: number, line) => sum + JSON.stringify(line).length, 0);
		expect(Array.isArray((await drainBufferedGrid(await open(), serialized)).rows)).toBe(true);
		const refusal = await drainBufferedGrid(await open(), serialized - 1).catch(
			(error: unknown) => error,
		);
		expect(isDedaloError(refusal) && refusal.code).toBe('export.format_limit');
	});

	test('G an oversized caller separator refuses the export at OPEN — no cursor, no line', async () => {
		const inUse = exportSelectionSlots().inUse;
		const glued = {
			path: [{ ...PORTAL, records_separator: 'x'.repeat(33) }, PUB, TITLE_DDO.path[2]],
		};
		const refusal = await openExportGrid(
			{
				principal,
				options: exportOptions('value', [glued]),
				applicationLang: config.menu.applicationLang,
			},
			{},
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.code).toBe('request.invalid_options');
		expect(exportSelectionSlots().inUse).toBe(inUse);
	});
});

describe('RCY-049: the run shape is read once, and only that is recorded', () => {
	test('H junk fill_the_gaps refused; junk format/breakdown fall back; meta and manifest carry the run values', async () => {
		const junk = Array.from({ length: 1000 }, () => []);
		expect(() => exportRunShape({ fill_the_gaps: junk })).toThrow();
		expect(() =>
			manifestOptions(exportOptions('value', [TITLE_DDO], { fill_the_gaps: 'no' })),
		).toThrow();
		expect(exportRunShape({ data_format: 'x'.repeat(5000), breakdown: { a: 1 } })).toEqual({
			data_format: 'value',
			breakdown: 'default',
			fill_the_gaps: true,
		});
		const recorded = manifestOptions(
			exportOptions('x'.repeat(5000), [TITLE_DDO], { breakdown: ['rows'] }),
		);
		expect([recorded.data_format, recorded.breakdown, recorded.fill_the_gaps]).toEqual([
			'value',
			'default',
			true,
		]);
		const lines = await linesOf(exportOptions('grid_value', [TITLE_DDO], { fill_the_gaps: null }));
		if (!Array.isArray(lines)) throw new Error(`unexpected refusal ${JSON.stringify(lines)}`);
		expect(lines[0]?.fill_the_gaps).toBe(true);
	});
});

describe('RDA-267: a streamed export is not cut by the request work budget', () => {
	test('L the lines are produced outside it; the opening is charged to it', async () => {
		const budget = new RequestBudget(200);
		const stream = await runWithRequestBudget(budget, async () => {
			const grid = await openExportGrid(
				{
					principal,
					options: exportOptions('value', [TITLE_DDO]),
					applicationLang: config.menu.applicationLang,
				},
				{},
			);
			async function* charging(): AsyncGenerator<Record<string, unknown>> {
				for await (const line of grid.lines) {
					// what one record of a references column costs, many times over
					chargeRequestBudget(1_000, 'related.inverse_hop');
					yield line;
				}
			}
			return ndjsonStream(charging());
		});
		const body = await runWithRequestBudget(budget, () => new Response(stream).text());
		const lines = body.trim().split('\n');
		expect(JSON.parse(lines.at(-1) as string).t).toBe('end');
		expect(budget.spent, 'FLOOR: the opening was charged').toBeGreaterThan(0);
	});
});

describe('RDA-683: a consumer that leaves stops the walk it asked for', () => {
	test('M an abort inside a heavy record ends it there, and the slot goes back only then', async () => {
		const copies = Math.ceil(WALK_CHECKPOINT_EVERY / 7) * 4;
		const ddos = Array.from({ length: copies }, (_, i) => ({ ...TITLE_DDO, label: `c${i}` }));
		const before = exportSelectionSlots().inUse;
		const grid = await openExportGrid({
			principal,
			options: exportOptions('value', ddos),
			applicationLang: config.menu.applicationLang,
		});
		expect((await grid.lines.next()).value?.t).toBe('meta');
		let walking = true;
		const pull = grid.lines.next().finally(() => {
			walking = false;
		});
		const left = grid.lines.return(undefined);
		const held: number[] = [];
		while (walking) {
			held.push(exportSelectionSlots().inUse - before);
			await new Promise((resolve) => setImmediate(resolve));
		}
		// no row of the abandoned record is built ...
		expect(await pull).toEqual({ done: true, value: undefined });
		// ... and while it was still being walked, it was still counted
		expect(held.length, 'FLOOR: the walk was observed').toBeGreaterThan(0);
		expect(new Set(held)).toEqual(new Set([1]));
		await left;
		expect(exportSelectionSlots().inUse).toBe(before);
	});
});

describe('RCX-073: a cut cursor stops the walk at the next record', () => {
	test('I past its lifetime the request-path stream refuses at the next record, not after its fetched page', async () => {
		const grid = await openExportGrid(
			{
				principal,
				options: {
					section_tipo: 'test3',
					model: 'section',
					data_format: 'value',
					ar_ddo_to_export: [{ path: [step('test3', 'test52', 'component_input_text')] }],
					sqo: { section_tipo: ['test3'] },
				},
				applicationLang: config.menu.applicationLang,
			},
			{ hydrateBatch: 1, selectionPage: 1000, selectionLifetimeMs: 200 },
		);
		expect(Number(grid.meta.total), 'FLOOR: test3 holds several records').toBeGreaterThan(3);
		const iterator = grid.lines[Symbol.asyncIterator]();
		let rows = 0;
		while (rows < 2) {
			const next = await iterator.next();
			if (next.done === true) throw new Error('selection ended early');
			if (next.value.t === 'row') rows++;
		}
		await Bun.sleep(400);
		let refusal: unknown = null;
		try {
			for (;;) {
				const next = await iterator.next();
				if (next.done === true) break;
				if (next.value.t === 'row') rows++;
			}
		} catch (error) {
			refusal = error;
		}
		expect(isDedaloError(refusal) && refusal.code).toBe('export.deadline_exceeded');
		// at most the record in flight when the cut fired — never the rest of the page
		expect(rows).toBeLessThanOrEqual(3);
	});
});
