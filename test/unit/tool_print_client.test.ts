/**
 * TOOL_PRINT: WHAT A TEMPLATE'S CELLS SAY (RDA-906, RDA-1382, RDA-1339) — the tool's own
 * modules over fake nodes; the page's instances and the server's answers are stood in.
 * The browser half (drag, drop, pagination) is test_tool_print.js.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { FakeNode, fakeElement, serveToolClient } from '../helpers/served_tool_client.ts';

const MAIN = 'test3';
const RELATED = 'test65';
const PORTAL = 'test80';
const NESTED = 'test71';
const NAME = 'test52';

/** Every component the tool asked the page for: `section/id/field`. */
const asked: string[] = [];
const alerts: string[] = [];
let portalAnswers: boolean | 'false' = true;
const COLUMNS = [
	{ tipo: 'test17', label: 'Year', section_tipo: RELATED, model: 'component_input_text' },
	{ tipo: 'test18', label: 'Place', section_tipo: RELATED, model: 'component_input_text' },
];
const served = serveToolClient(
	['tool_print'],
	{
		ui: { create_dom_element: fakeElement },
		clone: structuredClone,
		data_manager: { request: async () => ({ ok: true, data: { context: [], data: [] } }) },
		get_instance: async (options: Record<string, unknown>) => {
			asked.push(`${options.section_tipo}/${options.section_id}/${options.tipo}`);
			return {
				...options,
				// a read the server failed leaves no context (component_common.build answers false)
				context:
					portalAnswers === true
						? { request_config: [{ sqo: { section_tipo: [RELATED] }, show: { ddo_map: COLUMNS } }] }
						: undefined,
				data: { entries: [], value: [] },
				build: async () => {
					if (!portalAnswers) throw new Error('refused');
					return portalAnswers === true;
				},
				render: async () => new FakeNode(),
				destroy: () => {},
			};
		},
	},
	['core/common/js/api_error.js'],
);
// biome-ignore lint/suspicious/noExplicitAny: the browser globals the modules read
const page = globalThis as any;
const KEYS = ['document', 'window', 'page_globals', 'get_label', 'DOMParser'];
const before = KEYS.map((key) => [key, page[key]] as const);
// biome-ignore lint/suspicious/noExplicitAny: untyped browser modules
let canvas: any, box: any;

beforeAll(async () => {
	Object.assign(page, {
		document: { createElement: () => new FakeNode(), createTextNode: () => new FakeNode() },
		window: { alert: (text: string) => alerts.push(text) },
		page_globals: { user_id: 7, dedalo_data_lang: 'lg-eng' },
		get_label: {},
		// markup reading, as far as a legacy text needs it
		DOMParser: class {
			parseFromString(html: string) {
				return { body: { textContent: html.replace(/<[^>]*>/g, '').replaceAll('&amp;', '&') } };
			}
		},
	});
	box = await served.load('tools/tool_print/js/render_box_tool_print.js');
	canvas = await served.load('tools/tool_print/js/canvas_tool_print.js');
});
afterAll(() => {
	for (const [key, value] of before) page[key] = value;
	rmSync(served.root, { recursive: true, force: true });
});
beforeEach(() => {
	asked.length = 0;
	alerts.length = 0;
	portalAnswers = true;
});

const step = (section_tipo: string, component_tipo: string, name: string, model: string) => ({
	section_tipo,
	component_tipo,
	name,
	model,
});
const toPortal = step(MAIN, PORTAL, 'Mint', 'component_portal');
const toName = step(RELATED, NAME, 'Name', 'component_input_text');
const ddo = { tipo: NAME, section_tipo: RELATED, model: 'component_input_text', label: 'Name' };

/** A tool on record 25 of the main section, holding one block. */
const toolWith = (block: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	fill_mode: true,
	preview_section_id: 25,
	layout: { page_defaults: {}, flow: { rows: [{ id: 'r', cells: [{ id: 'c', block }] }] } },
	canvas_container: new FakeNode(),
	// a repaint is superseded at once: pagination needs a real page (test_tool_print.js)
	get _render_gen() {
		return 0;
	},
	set _render_gen(_: number) {},
	_print_datum: {
		context: [],
		data: [
			{
				tipo: PORTAL,
				section_tipo: MAIN,
				section_id: '25',
				mode: 'list',
				entries: [{ section_tipo: RELATED, section_id: '4' }],
			},
		],
	},
	...extra,
});
const render = async (block: Record<string, unknown>) => {
	Object.assign(block, { id: 'c', content_node: new FakeNode() });
	await box.render_box_content(toolWith(block), block);
	return block.content_node as FakeNode;
};

describe('a field reached through a relation (RDA-906)', () => {
	test('its cell reads the RELATED record, never the one that shares the printed id', async () => {
		const block = canvas.component_block({ ddo, path: [toPortal, toName] });
		await render(block);
		expect(asked).toEqual([`${RELATED}/4/${NAME}`]);
		expect(block.component_ref.label_snapshot).toBe('Mint');
		expect(block.table_columns.map((col: { label: string }) => col.label)).toEqual(['Name']);
	});

	test('one reached through two relations keeps its whole chain', () => {
		const deep = [toPortal, step(RELATED, NESTED, 'Country', 'component_portal'), toName];
		const [column] = canvas.component_block({ ddo, path: deep }).table_columns;
		expect(column.label).toBe('Country › Name');
		expect(column.path.map((el: { tipo: string }) => el.tipo)).toEqual([NESTED, NAME]);
	});

	test("a field of the record itself is still that field's block", () => {
		const own = { ...ddo, section_tipo: MAIN };
		const path = [step(MAIN, NAME, 'Name', 'component_input_text')];
		const block = canvas.component_block({ ddo: own, path });
		expect(block.component_ref).toMatchObject({ tipo: NAME, section_tipo: MAIN });
		expect(canvas.repair_block(block)).toBe(block);
	});

	test('a template saved with the wrong block is repaired, its presentation kept', async () => {
		const stored = {
			type: 'component',
			component_ref: { ...ddo, label_snapshot: 'Name' },
			path: [toPortal, toName],
			show_label: false,
			style: { align: 'right' },
		};
		const block = canvas.repair_block(stored);
		expect(block).toMatchObject({ show_label: false, style: { align: 'right' } });
		await render(block);
		expect(asked).toEqual([`${RELATED}/4/${NAME}`]);
		expect(canvas.repair_block(block), 'once').toBe(block);
	});

	test('the columns a wrong relation block was given are kept, seen from the record', () => {
		const block = canvas.repair_block({
			type: 'component',
			component_ref: { tipo: NESTED, section_tipo: RELATED, model: 'component_portal' },
			path: [toPortal, step(RELATED, NESTED, 'Country', 'component_portal')],
			table_columns: [
				{ type: 'id', label: 'Id' },
				{ type: 'component', tipo: NAME, section_tipo: ['test2'], label: 'Name', width: 30 },
			],
		});
		expect(block.component_ref.tipo).toBe(PORTAL);
		expect(block.table_columns).toMatchObject([
			{ tipo: NAME, width: 30, label: 'Country › Name', path: [{ tipo: NESTED }, { tipo: NAME }] },
		]);
	});
});

describe('a field dropped on a relation table (RDA-1382)', () => {
	const table = (): Record<string, unknown> => ({
		id: 'c',
		type: 'component',
		component_ref: { tipo: PORTAL, section_tipo: MAIN, model: 'component_portal' },
		table_columns: null,
	});
	const keys = (block: Record<string, unknown>) =>
		(block.table_columns as { type: string; tipo?: string }[]).map((col) => col.tipo ?? col.type);

	test('is ADDED to the default columns when nothing had read them yet', async () => {
		const block = table();
		const tool = toolWith(block, { fill_mode: false });
		expect(await canvas.add_table_column(tool, block, ddo, [toPortal, toName])).toBe(true);
		expect(keys(block)).toEqual(['id', 'test17', 'test18', NAME]);
	});

	test('and when every column had been removed (the table then shows its defaults)', async () => {
		const block = { ...table(), table_columns: [] };
		await canvas.add_table_column(toolWith(block), block, ddo, [toPortal, toName]);
		expect(keys(block)).toEqual(['id', 'test17', 'test18', NAME]);
	});

	test.each([false, 'false'] as const)(
		'changes nothing and says so when they cannot be read (%p)',
		async (answer) => {
			portalAnswers = answer;
			const block = table();
			expect(await canvas.add_table_column(toolWith(block), block, ddo, [toPortal, toName])).toBe(
				true,
			);
			expect(block.table_columns).toBeNull();
			expect(alerts).toHaveLength(1);
			// a field of an unknown relation is not guessed into a table with columns of its own
			const chosen = { ...table(), table_columns: [{ type: 'id' }] };
			const elsewhere = [{ ...toPortal, component_tipo: NESTED }, toName];
			expect(await canvas.add_table_column(toolWith(chosen), chosen, ddo, elsewhere)).toBe(true);
			expect(chosen.table_columns).toEqual([{ type: 'id' }]);
			expect(alerts).toHaveLength(2);
		},
	);

	test('a field of another relation is no column: the caller replaces the cell', async () => {
		const elsewhere = { ...ddo, section_tipo: 'test2' };
		const other = [
			{ ...toPortal, component_tipo: NESTED },
			{ ...toName, section_tipo: 'test2' },
		];
		const block = table();
		expect(await canvas.add_table_column(toolWith(block), block, elsewhere, other)).toBe(false);
		// nor is a field of the printed record itself
		const own = { ...ddo, section_tipo: MAIN };
		expect(await canvas.add_table_column(toolWith(block), block, own, [toName])).toBe(false);
		expect(block.table_columns).toBeNull();
	});
});

describe('free text (RDA-1339)', () => {
	const typed = 'Legend: AVGVSTVS <sic>, <illegible> & "&amp;"';

	test('a text typed with <word> or &amp; is the same after a repaint and a reload', async () => {
		const block: Record<string, unknown> = { type: 'static_text', static: { text: '' } };
		const editor = (await render(block)).querySelector('.static_text_edit') as FakeNode;
		Object.assign(editor, { innerText: typed });
		await editor.fire('input');
		const { flow } = canvas.serialize_layout(toolWith(block));
		const [reloaded] = structuredClone(
			flow.rows[0].cells.map((cell: { block: unknown }) => cell.block),
		);
		for (const shown of [block, reloaded]) {
			expect((await render(shown)).textContent).toBe(typed);
		}
	});

	test('a template saved before the mark still shows the text of its markup', async () => {
		const block = { type: 'static_text', static: { text: '<div>Report &amp; <b>notes</b></div>' } };
		expect((await render(block)).textContent).toBe('Report & notes');
	});
});

describe('above the cap of one run (RDA-1290)', () => {
	test('Print prints nothing and says "more than the cap", not a count it cannot know', async () => {
		const { do_print } = await served.load('tools/tool_print/js/render_tool_print.js');
		let laidOut = false;
		await do_print({
			caller: { mode: 'list' },
			// the read stops one past the cap, however many records match
			get_record_ids: async () => Array.from({ length: 101 }, (_, i) => i + 1),
			get canvas_container() {
				laidOut = true;
				return new FakeNode();
			},
		});
		expect(alerts.length).toBe(1);
		expect(alerts[0]).toContain('more than 100 records');
		expect(alerts[0]).not.toContain('101');
		expect(laidOut).toBe(false);
	});
});
