/**
 * tool_propagate_component_data — HANDLER drive (the pure replace/delete/add
 * core is gated separately in propagate_component_data.test.ts).
 *
 * What this pins, on real scratch records (test2, matrix_test, high ids):
 *  - the imperative tipo-pair WRITE gate (permission: null on the spec, so the
 *    handler is the ONLY gate — a non-admin must be refused before any write);
 *  - the count-drift ceiling (live result wider than the client total aborts
 *    and touches nothing);
 *  - a real replace across several records: value written through the save
 *    door, one visible TM row + one hidden undo-log BEFORE row per record,
 *    every row carrying the run's bulk_process_id (that id is what makes the
 *    batch revertible through tool_time_machine.bulk_revert_process);
 *  - live PROGRESS frames and cooperative ABORT — a backgroundRunnable action
 *    whose client shows a progress line and offers a Stop button must publish
 *    and must stop. Neither was wired before 2026-07-28.
 *
 * The dd800 bulk-process record the run mints is deleted in afterAll.
 */
// Migrated to the generic `test` TLD 2026-08-19: the propagated component is an opaque
// input_text tipo, so it now names the generic `test52`.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { termByTipo } from '../../src/core/ontology/labels.ts';
import { getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import * as searchStatement from '../../src/core/search/search_statement.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { dispatchToolRequest } from '../../src/core/tools/dispatch.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const SECTION_TIPO = 'test2';
const COMPONENT_TIPO = 'test52'; // component_input_text (string column)
const LANG = 'lg-spa';
const IDS = [905101, 905102, 905103];
const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const NO_ACCESS: Principal = { userId: 999999, isGlobalAdmin: false, isDeveloper: false };

const mintedBulkIds: number[] = [];

async function handler(): Promise<(ctx: ToolActionContext) => Promise<ToolResponse>> {
	const loaded = await getLoadedTool('tool_propagate_component_data');
	expect(loaded).not.toBeNull();
	return mustGet(loaded?.module.apiActions.propagate_component_data, 'propagate_component_data')
		.handler;
}

function contextOf(
	options: Record<string, unknown>,
	extra: Partial<ToolActionContext> = {},
): ToolActionContext {
	return {
		principal: SUPERUSER,
		userId: -1,
		options,
		background: false,
		...extra,
	} as ToolActionContext;
}

function optionsFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		section_tipo: SECTION_TIPO,
		component_tipo: COMPONENT_TIPO,
		action: 'replace',
		lang: LANG,
		total: IDS.length,
		propagate_data_value: [{ lang: LANG, value: 'PROPAGATED' }],
		sqo: {
			section_tipo: [SECTION_TIPO],
			filter_by_locators: IDS.map((id) => ({
				section_tipo: SECTION_TIPO,
				section_id: String(id),
			})),
		},
		...overrides,
	};
}

async function liveValues(): Promise<Record<number, unknown>> {
	const rows = (await sql.unsafe(
		`SELECT section_id, string->'${COMPONENT_TIPO}' AS items FROM matrix_test
		 WHERE section_tipo = $1 AND section_id IN (${IDS.join(',')})`,
		[SECTION_TIPO],
	)) as { section_id: number; items: unknown }[];
	const out: Record<number, unknown> = {};
	for (const row of rows) out[Number(row.section_id)] = row.items;
	return out;
}

async function seed(): Promise<void> {
	for (const id of IDS) {
		await createScratchRecord(SECTION_TIPO, id, {
			string: { [COMPONENT_TIPO]: [{ id: 1, lang: LANG, value: `ORIGINAL-${id}` }] },
		});
	}
}

/**
 * The propagated value as the SAVE DOOR stores it: one item of the run's
 * language carrying the value, and an item id the door stamped (propagate
 * sends none; `set_data` mints it from the record's counter).
 */
function expectPropagated(items: unknown, value: string): void {
	expect(Array.isArray(items)).toBe(true);
	const list = items as Record<string, unknown>[];
	expect(list).toHaveLength(1);
	expect(list[0]).toMatchObject({ lang: LANG, value });
	expect(Number.isInteger(list[0]?.id) && (list[0]?.id as number) > 0).toBe(true);
}

beforeAll(seed);

afterAll(async () => {
	for (const id of IDS) await cleanScratchRecord(SECTION_TIPO, id);
	await sweepBulkRuns(mintedBulkIds);
});

describe('propagate_component_data — gates', () => {
	test('the imperative tipo-pair gate refuses a non-admin and writes NOTHING', async () => {
		const before = await liveValues();
		const run = await handler();
		const refusal = await refusalOf(
			run(contextOf(optionsFor(), { principal: NO_ACCESS, userId: 999999 })),
		);
		expect(refusal.code).toBe('perm.denied');
		expect(await liveValues()).toEqual(before);
	});

	test('missing/invalid parameters are refused before any search', async () => {
		const run = await handler();
		for (const bad of [
			optionsFor({ action: 'obliterate' }),
			optionsFor({ component_tipo: '' }),
			{ ...optionsFor(), sqo: undefined },
			// no count, no drift check: refused, never run without it (RDA-1045)
			optionsFor({ total: undefined }),
			optionsFor({ total: -1 }),
			optionsFor({ total: 'many' }),
		]) {
			const refusal = await refusalOf(run(contextOf(bad)));
			expect(refusal.code).toBe('request.invalid_options');
		}
	});

	test("'add' is refused on a mono-value model", async () => {
		const run = await handler();
		// component_text_area declares the `monovalue` facet. A text area test2
		// STORES (its own request_config shows test6265 on its record): the
		// membership refusal runs first, so an arbitrary install text area would
		// answer `request.invalid_data` instead (WC-2026-11-28-save-section-membership).
		const tipo = 'test6265';
		expect(await getModelByTipo(tipo)).toBe('component_text_area');
		const refusal = await refusalOf(
			run(contextOf(optionsFor({ component_tipo: tipo, action: 'add' }))),
		);
		expect(refusal.code).toBe('request.invalid_options');
		expect(refusal.publicMessage).toContain('mono-value');
	});

	test('count drift (live wider than the client total) aborts and writes NOTHING', async () => {
		const before = await liveValues();
		const run = await handler();
		const refusal = await refusalOf(run(contextOf(optionsFor({ total: 1 }))));
		expect(refusal.code).toBe('resource.conflict');
		expect(refusal.message).toContain('count drift');
		expect(await liveValues()).toEqual(before);
	});
});

describe('propagate_component_data — the write', () => {
	test('replace writes every matched record + a bulk-tagged TM row each', async () => {
		const run = await handler();
		const response = await run(contextOf(optionsFor()));
		expect(response.ok).toBe(true);
		const data = response.data as { counter: number; bulk_process_id: number | null };
		expect(data.counter).toBe(IDS.length);
		const bulkId = data.bulk_process_id;
		if (typeof bulkId === 'number') mintedBulkIds.push(bulkId);

		const values = await liveValues();
		for (const id of IDS) expectPropagated(values[id], 'PROPAGATED');

		// Per record: ONE visible TM row (the persisted value) and ONE hidden
		// undo-log BEFORE row (tm_role 1, the seeded slice), both carrying the
		// run's bulk_process_id — the handle bulk_revert_process needs
		// (WC-2026-09-27-bulk-revert-undo-log: propagate saves through the
		// save door, under a lock, one language region per record).
		const tm = (await sql.unsafe(
			`SELECT id, section_id, bulk_process_id, tm_role, data FROM matrix_time_machine
			 WHERE section_tipo = $1 AND tipo = $2 AND section_id IN (${IDS.join(',')})
			 ORDER BY id`,
			[SECTION_TIPO, COMPONENT_TIPO],
		)) as {
			id: number;
			section_id: number;
			bulk_process_id: number | null;
			tm_role: number | null;
			data: unknown;
		}[];
		// + ONE save-before row per record (re-pinned 2026-11-12, T1-21): the seed
		// is RAW (no history), so the writer first records the original value as
		// ordinary visible history — no bulk id, no role — then the run's pair.
		expect(tm.length).toBe(IDS.length * 3);
		for (const id of IDS) {
			const own = tm.filter((row) => Number(row.section_id) === id);
			expect(own.map((row) => [row.tm_role, row.bulk_process_id])).toEqual([
				[null, null],
				[1, bulkId],
				[null, bulkId],
			]);
			expect(own[0]?.data).toEqual([{ id: 1, lang: LANG, value: `ORIGINAL-${id}` }]);
			expect(own[1]?.data).toEqual([{ id: 1, lang: LANG, value: `ORIGINAL-${id}` }]);
			expect(own[2]?.data).toEqual(values[id]);
		}
	});

	test('a second identical run is a NO-OP (changed:false skips the save)', async () => {
		const run = await handler();
		const tmBefore = (await sql.unsafe(
			`SELECT count(*)::int AS c FROM matrix_time_machine
			 WHERE section_tipo = $1 AND tipo = $2 AND section_id IN (${IDS.join(',')})`,
			[SECTION_TIPO, COMPONENT_TIPO],
		)) as { c: number }[];
		const response = await run(contextOf(optionsFor()));
		expect(response.ok).toBe(true);
		const bulkProcessId = (response.data as { bulk_process_id?: unknown }).bulk_process_id;
		if (typeof bulkProcessId === 'number') mintedBulkIds.push(bulkProcessId);
		const tmAfter = (await sql.unsafe(
			`SELECT count(*)::int AS c FROM matrix_time_machine
			 WHERE section_tipo = $1 AND tipo = $2 AND section_id IN (${IDS.join(',')})`,
			[SECTION_TIPO, COMPONENT_TIPO],
		)) as { c: number }[];
		expect(tmAfter[0]?.c).toBe(tmBefore[0]?.c as number);
	});
});

describe('propagate_component_data — background wire', () => {
	test('publishes progress frames the client panel can render', async () => {
		await seed(); // undo the replace above so this run changes something
		const frames: Record<string, unknown>[] = [];
		const run = await handler();
		const response = await run(
			contextOf(optionsFor({ propagate_data_value: [{ lang: LANG, value: 'PROGRESS-RUN' }] }), {
				background: true,
				publishProgress: (data) => {
					frames.push(data as Record<string, unknown>);
				},
			}),
		);
		expect(response.ok).toBe(true);
		const progressBulkId = (response.data as { bulk_process_id?: unknown }).bulk_process_id;
		if (typeof progressBulkId === 'number') mintedBulkIds.push(progressBulkId);
		// The fields render_tool_propagate_component_data.js compound_msg reads.
		expect(frames.length).toBeGreaterThan(1);
		const last = frames[frames.length - 1] as Record<string, unknown>;
		expect(typeof last.msg).toBe('string');
		expect(last.total).toBe(IDS.length);
		expect(last.counter).toBe(IDS.length);
		expect((last.current as { section_id?: number } | undefined)?.section_id).toBe(
			IDS[IDS.length - 1] as number,
		);
	});

	test("'add' over a PHP-era SINGLE-OBJECT stored value keeps it — the value is the one item it is", async () => {
		// The locked read answered [] for a non-array value: 'add' then decided
		// over nothing and set_data REPLACED the stored item. Read the way the
		// save path and every reader read it ([raw]), the item stays.
		const id = IDS[0] as number;
		await cleanScratchRecord(SECTION_TIPO, id);
		await createScratchRecord(SECTION_TIPO, id, {
			string: { [COMPONENT_TIPO]: { id: 1, lang: LANG, value: 'SINGLE' } },
		});
		const run = await handler();
		const response = await run(
			contextOf(
				optionsFor({
					action: 'add',
					total: 1,
					propagate_data_value: [{ lang: LANG, value: 'ADDED' }],
					sqo: {
						section_tipo: [SECTION_TIPO],
						filter_by_locators: [{ section_tipo: SECTION_TIPO, section_id: String(id) }],
					},
				}),
			),
		);
		expect(response.ok).toBe(true);
		const bulkId = (response.data as { bulk_process_id?: unknown }).bulk_process_id;
		if (typeof bulkId === 'number') mintedBulkIds.push(bulkId);
		const stored = (await liveValues())[id] as { value?: unknown }[];
		expect(Array.isArray(stored)).toBe(true);
		expect(stored.map((item) => item.value)).toEqual(['SINGLE', 'ADDED']);
		await cleanScratchRecord(SECTION_TIPO, id);
		await seed();
	});

	test('an aborted signal stops the batch mid-run and leaves the rest untouched', async () => {
		await seed();
		const controller = new AbortController();
		const run = await handler();
		const response = await run(
			contextOf(optionsFor({ propagate_data_value: [{ lang: LANG, value: 'ABORTED-RUN' }] }), {
				background: true,
				signal: controller.signal,
				// Abort as soon as the FIRST record has been processed.
				publishProgress: (data) => {
					if ((data as { counter?: number }).counter === 1) controller.abort();
				},
			}),
		);
		expect(response.ok).toBe(true);
		const stoppedData = response.data as {
			stopped: boolean;
			counter: number;
			bulk_process_id?: unknown;
		};
		expect(stoppedData.stopped).toBe(true);
		expect(stoppedData.counter).toBe(1);
		if (typeof stoppedData.bulk_process_id === 'number') {
			mintedBulkIds.push(stoppedData.bulk_process_id);
		}
		const values = await liveValues();
		expectPropagated(values[IDS[0] as number], 'ABORTED-RUN');
		// The records the abort skipped keep their seeded value.
		expect(values[IDS[2] as number]).toEqual([{ id: 1, lang: LANG, value: `ORIGINAL-${IDS[2]}` }]);
	});
});

describe('T2-OX7-1a: the section label speaks the REQUEST application lang', () => {
	test('section_label is the term in the request lang, not the install DEDALO_APPLICATION_LANG', async () => {
		// The request lang is chosen to DIFFER from the install default and to name
		// the section differently — otherwise the two readings coincide and the
		// case proves nothing.
		const requestLang = config.menu.applicationLang === 'lg-spa' ? 'lg-eng' : 'lg-spa';
		// The LABELLED section is the declared one (test3: named per language);
		// the rows are still this file's scratch records.
		const labelled = 'test3';
		const wanted = await termByTipo(labelled, requestLang);
		const installTerm = await termByTipo(labelled, config.menu.applicationLang);
		expect(wanted).not.toBe(installTerm);
		const run = await handler();
		const response = await runWithRequestLangs(
			{ applicationLang: requestLang, dataLang: LANG },
			() =>
				run(
					contextOf(
						optionsFor({
							section_tipo: labelled,
							action: 'delete',
							propagate_data_value: [{ lang: LANG, value: 'never stored' }],
						}),
					),
				),
		);
		const data = response.data as { section_label: string; bulk_process_id?: unknown };
		if (typeof data.bulk_process_id === 'number') mintedBulkIds.push(data.bulk_process_id);
		expect(data.section_label).toBe(wanted);
	});
});

/** The rows the tool's selection handed back (RCX-144): addresses only, never a record's columns. */
const RECORD_COLUMNS = [
	'data',
	'relation',
	'string',
	'date',
	'iri',
	'geo',
	'number',
	'media',
	'misc',
	'meta',
];
async function selectionRows(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
	const spy = spyOn(searchStatement, 'runSearch');
	try {
		await run();
		const results = await Promise.all(spy.mock.results.map((result) => result.value));
		return (results as unknown[][]).flat() as Record<string, unknown>[];
	} finally {
		spy.mockRestore();
	}
}

describe('RCX-144: propagate selects ADDRESSES, not records', () => {
	test('the selection rows carry section_tipo/section_id and no jsonb column', async () => {
		const run = await handler();
		const rows = await selectionRows(async () => {
			const response = await run(
				contextOf(optionsFor({ propagate_data_value: [{ lang: LANG, value: 'IDS-ONLY' }] })),
			);
			const bulkId = (response.data as { bulk_process_id?: number | null }).bulk_process_id;
			if (typeof bulkId === 'number') mintedBulkIds.push(bulkId);
		});
		expect(rows.length).toBe(IDS.length); // FLOOR: the run selected the matched records
		for (const row of rows) {
			expect(Object.keys(row).filter((key) => RECORD_COLUMNS.includes(key))).toEqual([]);
		}
	});
});

/**
 * THE COMPOSED VALUE NAMES ANOTHER RECORD'S ITEMS (RDA-914, RDA-940). The client sends the
 * open record's entries verbatim, item ids included; an id addresses an item of ONE record.
 * Every value below is therefore sent the way the client sends it — with a foreign id that
 * collides with, or differs from, the target's own.
 */
describe('propagate_component_data — a value composed on another record (its item ids are foreign)', () => {
	const RECORD = 905111;
	const HOST = 'test3';
	const IRI = 'test140';
	const FRAME = 'dd560';
	const PORTAL = 'test80'; // component_portal → test3

	const literal = (id: number, value: string) => ({ id, lang: LANG, value });
	const link = (id: number, target: number) => ({
		id,
		type: 'dd151',
		section_tipo: HOST,
		section_id: String(target),
		from_component_tipo: PORTAL,
	});
	const LINKED = [905112, 905113];

	/** One record under `section`, holding `columns`; run `action`; its stored columns after. */
	async function propagateOnto(
		section: string,
		component: string,
		columns: Record<string, unknown>,
		action: string,
		value: unknown[],
	): Promise<{ columns: Record<string, Record<string, unknown[]>>; errors: string[] }> {
		await cleanScratchRecord(section, RECORD);
		await createScratchRecord(section, RECORD, columns);
		const run = await handler();
		const response = await run(
			contextOf(
				optionsFor({
					section_tipo: section,
					component_tipo: component,
					action,
					total: 1,
					propagate_data_value: value,
					sqo: {
						section_tipo: [section],
						filter_by_locators: [{ section_tipo: section, section_id: String(RECORD) }],
					},
				}),
			),
		);
		const data = response.data as { errors: string[]; bulk_process_id: number };
		mintedBulkIds.push(data.bulk_process_id);
		const rows = (await sql.unsafe(
			'SELECT string, iri, relation FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
			[section, RECORD],
		)) as Record<string, Record<string, unknown[]>>[];
		return { columns: mustGet(rows[0], 'the record'), errors: data.errors };
	}

	const onText = async (stored: unknown[], action: string, value: unknown[]) => {
		const { columns, errors } = await propagateOnto(
			SECTION_TIPO,
			COMPONENT_TIPO,
			{ string: { [COMPONENT_TIPO]: stored } },
			action,
			value,
		);
		return { items: columns.string?.[COMPONENT_TIPO] ?? [], errors };
	};

	beforeAll(async () => {
		for (const id of LINKED) await createScratchRecord(HOST, id, {});
	});
	afterAll(async () => {
		for (const id of [RECORD, ...LINKED]) await cleanScratchRecord(HOST, id);
		await cleanScratchRecord(SECTION_TIPO, RECORD);
	});

	test('add: a value whose id another value of the target holds is appended under an id of its own', async () => {
		const { items, errors } = await onText([literal(1, 'Silver')], 'add', [literal(1, 'Bronze')]);
		expect(errors).toEqual([]);
		expect(items).toEqual([
			literal(1, 'Silver'),
			{ ...literal(0, 'Bronze'), id: expect.any(Number) },
		]);
		expect((items[1] as { id: number }).id).not.toBe(1);
	});

	test('add: a value the target holds under another id is already present', async () => {
		const { items } = await onText([literal(2, 'Bronze')], 'add', [literal(1, 'Bronze')]);
		expect(items).toEqual([literal(2, 'Bronze')]);
	});

	test('delete: the value goes whatever id the target holds it under', async () => {
		const stored = [literal(1, 'Silver'), literal(2, 'Bronze')];
		const { items } = await onText(stored, 'delete', [literal(1, 'Bronze')]);
		expect(items).toEqual([literal(1, 'Silver')]);
	});

	test('add (relation): a link whose id another link of the target holds is appended, not refused', async () => {
		const [first, second] = LINKED as [number, number];
		const { columns, errors } = await propagateOnto(
			HOST,
			PORTAL,
			{ relation: { [PORTAL]: [link(1, first)] } },
			'add',
			[link(1, second)],
		);
		expect(errors).toEqual([]);
		const links = (columns.relation?.[PORTAL] ?? []) as { id: number; section_id: unknown }[];
		expect(links.map((item) => Number(item.section_id))).toEqual([first, second]);
		expect(new Set(links.map((item) => item.id)).size).toBe(2);
	});

	const framedIri = (id: number, iri: string) => ({
		iri: { [IRI]: [{ id, iri, lang: LANG }] },
		relation: {
			[FRAME]: [
				{
					id: 1,
					type: 'dd490',
					id_key: id,
					section_id: '900122',
					section_tipo: 'dd1706',
					from_component_tipo: FRAME,
					main_component_tipo: IRI,
				},
			],
		},
	});
	const replaceIri = async (stored: { id: number; iri: string }, composed: unknown) => {
		const { columns, errors } = await propagateOnto(
			HOST,
			IRI,
			framedIri(stored.id, stored.iri),
			'replace',
			[composed],
		);
		expect(errors).toEqual([]);
		return {
			items: (columns.iri?.[IRI] ?? []) as { id: number; iri: string }[],
			frames: (columns.relation?.[FRAME] ?? []) as { id_key: number }[],
		};
	};

	test('replace: the label frame of the OLD value never labels the new one, though the ids coincide', async () => {
		const { items, frames } = await replaceIri(
			{ id: 1, iri: 'https://example.org/a' },
			{ id: 1, iri: 'https://example.org/b', lang: LANG },
		);
		expect(items.map((item) => item.iri)).toEqual(['https://example.org/b']);
		expect(frames).toEqual([]);
	});

	test('replace: an unchanged value held under another id is no change — id and frame stay', async () => {
		const { items, frames } = await replaceIri(
			{ id: 1, iri: 'https://example.org/a' },
			{ id: 3, iri: 'https://example.org/a', lang: LANG },
		);
		expect(items.map((item) => item.id)).toEqual([1]);
		expect(frames.map((frame) => frame.id_key)).toEqual([1]);
	});

	test('replace: a value that only moved keeps its id and its label frame', async () => {
		const [gone, kept] = ['https://example.org/a', 'https://example.org/b'];
		const columns = framedIri(2, kept as string);
		columns.iri[IRI]?.unshift({ id: 1, iri: gone as string, lang: LANG });
		const run = await propagateOnto(HOST, IRI, columns, 'replace', [
			{ id: 2, iri: kept, lang: LANG },
		]);
		expect(run.errors).toEqual([]);
		expect((run.columns.iri?.[IRI] as { id: number }[]).map((item) => item.id)).toEqual([2]);
		const frames = run.columns.relation?.[FRAME] as { id_key: number }[] | undefined;
		expect(frames?.map((frame) => frame.id_key)).toEqual([2]);
	});

	const english = (id: number, value: string) => ({ id, lang: 'lg-eng', value });

	test('RDF-9: a new text takes the id its translation holds at that position, in Replace and in Add', async () => {
		const [bronze, silver] = [english(1, 'Bronze'), english(2, 'Silver')];
		const composed = [literal(7, 'Bronce')];
		const cases: [string, unknown[], unknown[], unknown[]][] = [
			['replace', [bronze], composed, [bronze, literal(1, 'Bronce')]],
			['add', [bronze], composed, [bronze, literal(1, 'Bronce')]],
			['replace', [bronze, literal(1, 'Plata')], composed, [bronze, literal(1, 'Bronce')]],
			// the second item of a list, the first unchanged
			[
				'add',
				[bronze, silver, literal(1, 'Bronce')],
				[literal(7, 'Plata')],
				[bronze, silver, literal(1, 'Bronce'), literal(2, 'Plata')],
			],
			// an item of this language that keeps its id is never doubled
			[
				'replace',
				[bronze, silver, literal(2, 'Plata')],
				[literal(7, 'Plata'), literal(8, 'Oro')],
				[bronze, silver, literal(2, 'Plata'), { ...literal(0, 'Oro'), id: expect.any(Number) }],
			],
		];
		for (const [action, stored, value, expected] of cases) {
			const { items, errors } = await onText(stored, action, value);
			expect(errors).toEqual([]);
			expect(items).toEqual(expected);
			const own = (items as { id: number; lang: string }[]).filter((item) => item.lang === LANG);
			expect(new Set(own.map((item) => item.id)).size).toBe(own.length);
		}
	});

	test('RDF-9: the frame of an item names the new text of its other language', async () => {
		const columns = framedIri(1, 'https://example.org/a');
		(columns.iri[IRI]?.[0] as { lang: string }).lang = 'lg-eng';
		const run = await propagateOnto(HOST, IRI, columns, 'replace', [
			{ id: 9, iri: 'https://example.org/b', lang: LANG },
		]);
		expect(run.errors).toEqual([]);
		const items = run.columns.iri?.[IRI] as { id: number; iri: string }[];
		expect(items.map(({ id, iri }) => [id, iri])).toEqual([
			[1, 'https://example.org/a'],
			[1, 'https://example.org/b'],
		]);
		const frames = run.columns.relation?.[FRAME] as { id_key: number }[] | undefined;
		expect(frames?.map((frame) => frame.id_key)).toEqual([1]);
	});

	test('the caller keeps its own value: the ids are dropped on copies', async () => {
		const value = [literal(1, 'Bronze')];
		await onText([literal(1, 'Silver')], 'add', value);
		expect(value).toEqual([literal(1, 'Bronze')]);
	});
});

describe('RDA-862: the request pays for the value it carries, background or not', () => {
	test.each([false, true])(
		'background_running %p: past the budget, refused before the run',
		async (background) => {
			const options = optionsFor({
				background_running: background,
				propagate_data_value: Array.from({ length: 11 }, (_, i) => ({ value: String(i) })),
			});
			const ask = () =>
				runWithRequestBudget(new RequestBudget(10), async () =>
					dispatchToolRequest(
						SUPERUSER,
						SUPERUSER.userId,
						{ model: 'tool_propagate_component_data', action: 'propagate_component_data' },
						options,
					),
				);
			expect((await refusalOf(ask())).code).toBe('request.budget_exceeded');
		},
	);
});
