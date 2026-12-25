/**
 * TOOL_PRINT: WHAT A TEMPLATE'S CELLS SAY (RDA-906, RDA-1382, RDA-1339) — the tool's own
 * modules over fake nodes; the page's instances and the server's answers are stood in.
 * The browser half (drag, drop, pagination) is test_tool_print.js.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { changedItemsRefusal } from '../../src/core/section/record/item_content_law.ts';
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
/** The rows the relation has; the first read carries ONE, and only `fullRead` the rest. */
let portalRows = 0;
let fullRead = true;
/** The one stored template, when there is one, and every palette level drawn. */
let template: Record<string, unknown> | null = null;
// biome-ignore lint/suspicious/noExplicitAny: the options of render_components_list
const drawn: any[] = [];
/** The fields a new template record is saved with. */
const assembled: { tipo: string; model: string; changed_data: { value: unknown }[] }[] = [];
/** The stored relations the server answers from: `section/id/field` → `section/id` rows. */
let stored: Record<string, string[]> = {};
// biome-ignore lint/suspicious/noExplicitAny: the request bodies the tool sent
const sent: any[] = [];
const rowsOf = (key: string) =>
	(stored[key] ?? []).map((row) => {
		const [section_tipo, section_id] = row.split('/');
		return { section_tipo, section_id };
	});
type Ddo = { tipo: string; section_tipo: string | string[] };
/**
 * A read, as the server cuts one: a field is answered only in the sections it was asked
 * for, and SLOT (Projects, a dataframe slot) by something that is not its records.
 */
const SLOT = 'test102';
const readData = (ddo_map: Ddo[], home: string) =>
	Object.keys(stored).flatMap((key) => {
		const [section_tipo = '', section_id, tipo] = key.split('/');
		const asks = ddo_map.some((ddo) => {
			const sections = [ddo.section_tipo].flat().map((el) => (el === 'self' ? home : el));
			return ddo.tipo === tipo && sections.includes(section_tipo);
		});
		const entries = tipo === SLOT ? stored[key]?.map(() => 'a label') : rowsOf(key);
		return asks ? [{ tipo, section_tipo, section_id, mode: 'list', entries }] : [];
	});
const COLUMNS = [
	{ tipo: 'test17', label: 'Year', section_tipo: RELATED, model: 'component_input_text' },
	{ tipo: 'test18', label: 'Place', section_tipo: RELATED, model: 'component_input_text' },
];
const served = serveToolClient(
	['tool_print'],
	{
		ui: { create_dom_element: fakeElement, tool: { build_content_data: () => new FakeNode() } },
		when_in_viewport: () => {},
		read_stored_entries: async () => [{ id: 1, value: structuredClone(template) }],
		render_components_list: (options: unknown) => drawn.push(options),
		get_target_choices: (el: { target_section_tipo: string[] }) =>
			el.target_section_tipo.map((id) => ({ id, section_tipo: id })),
		clone: structuredClone,
		data_manager: {
			// biome-ignore lint/suspicious/noExplicitAny: a request body
			request: async ({ body }: any) => {
				sent.push(body);
				if (body.action !== 'read_raw') {
					const data = readData(body.show?.ddo_map ?? [], body.source?.section_tipo);
					return { ok: true, data: { context: [], data } };
				}
				const { section_tipo, section_id } = body.sqo.filter_by_locators[0];
				return { ok: true, data: [rowsOf(`${section_tipo}/${section_id}/${body.options.tipo}`)] };
			},
		},
		request_once: async () => ({ ok: true, data: 41 }),
		is_earlier_creation: () => false,
		assemble_record: async (record: { fields: typeof assembled }) => {
			assembled.push(...record.fields);
			return { ok: true, data: 41 };
		},
		get_instance: async (options: Record<string, unknown>) => {
			if (options.model === 'section') {
				const entries = [{ id: 1, value: template }];
				const data = template
					? [{ tipo: 'dd625', section_tipo: 'dd25', section_id: '41', entries }]
					: [];
				return { build: async () => true, destroy: () => {}, datum: { data } };
			}
			asked.push(`${options.section_tipo}/${options.section_id}/${options.tipo}`);
			return {
				...options,
				// a read the server failed leaves no context (component_common.build answers false)
				context:
					portalAnswers === true
						? { request_config: [{ sqo: { section_tipo: [RELATED] }, show: { ddo_map: COLUMNS } }] }
						: undefined,
				data: {
					entries: portalRows > 0 ? [{ section_tipo: RELATED, section_id: '4' }] : [],
					pagination: { total: portalRows },
					value: [],
				},
				build: async () => {
					if (!fullRead && String(options.id_variant).endsWith('_all')) return false;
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
	drawn.length = 0;
	assembled.length = 0;
	sent.length = 0;
	stored = {};
	template = null;
	portalAnswers = true;
	portalRows = 0;
	fullRead = true;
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

/** The block printed for record 25 with the values Print reads, beside `others`. */
const print = async (
	block: Record<string, unknown>,
	targets: Record<string, string[]> = {},
	others: Record<string, unknown>[] = [],
) => {
	const { tool_print } = await served.load('tools/tool_print/js/tool_print.js');
	Object.assign(block, { id: 'c', content_node: new FakeNode() });
	const tool = toolWith(block, {
		target_section_tipo: MAIN,
		section_elements_components_exclude: ['component_password'],
		caller: { rqo: { action: 'read', source: { section_tipo: MAIN }, sqo: {} } },
		get_section_elements_context: async ({ section_tipo }: { section_tipo: string }) =>
			Object.entries(targets)
				.filter(([key]) => key.startsWith(`${section_tipo}/`))
				.map(([key, to]) => ({ tipo: key.split('/')[1], target_section_tipo: to })),
	});
	tool.layout.flow.rows[0]?.cells.push(...others.map((el) => ({ id: 'o', block: el })));
	await tool_print.prototype.fetch_print_datum.call(tool, [25]);
	await box.render_box_content(tool, block);
	return tool;
};

describe('a field reached through two relations, over sibling sections (RDF-25)', () => {
	const SIBLING = 'test2';
	const COUNTRY = 'test101';
	const deep = [
		toPortal,
		step(RELATED, NESTED, 'Country', 'component_portal'),
		step(COUNTRY, NAME, 'Name', 'component_input_text'),
	];
	const rows = {
		[`${MAIN}/25/${PORTAL}`]: [`${RELATED}/4`, `${SIBLING}/9`],
		[`${RELATED}/4/${NESTED}`]: [`${COUNTRY}/1`],
		[`${SIBLING}/9/${NESTED}`]: [`${COUNTRY}/2`],
	};
	const block = () =>
		canvas.component_block({ ddo: { ...ddo, section_tipo: COUNTRY }, path: deep });

	test('prints for the rows of every section the relation points at', async () => {
		stored = rows;
		await print(block(), {
			[`${MAIN}/${PORTAL}`]: [RELATED, SIBLING],
			[`${RELATED}/${NESTED}`]: [COUNTRY],
		});
		expect(asked).toEqual([`${COUNTRY}/1/${NAME}`, `${COUNTRY}/2/${NAME}`]);
		expect(sent, 'one bulk read').toHaveLength(1);
	});

	test('a relation that points at its own section does so in each sibling', async () => {
		stored = {
			...rows,
			[`${RELATED}/4/${NESTED}`]: [`${RELATED}/5`],
			[`${SIBLING}/9/${NESTED}`]: [`${SIBLING}/7`],
			[`${RELATED}/5/test103`]: [`${COUNTRY}/1`],
			[`${SIBLING}/7/test103`]: [`${COUNTRY}/2`],
		};
		const within = step(RELATED, NESTED, 'Within', 'component_portal');
		const of = step(RELATED, 'test103', 'Of', 'component_portal');
		const path = [toPortal, within, of, step(COUNTRY, NAME, 'Name', 'component_input_text')];
		await print(canvas.component_block({ ddo, path }), {
			[`${MAIN}/${PORTAL}`]: [RELATED, SIBLING],
			[`${RELATED}/${NESTED}`]: [RELATED],
			[`${RELATED}/test103`]: [COUNTRY],
		});
		expect(asked).toEqual([`${COUNTRY}/1/${NAME}`, `${COUNTRY}/2/${NAME}`]);
	});

	test('a relation whose sections cannot be read still prints the section picked', async () => {
		stored = rows;
		await print(block());
		expect(asked).toEqual([`${COUNTRY}/1/${NAME}`]);
	});
});

describe.each(['component_filter', 'component_dataframe'])(
	'a field reached through a %s (RDF-26)',
	(model) => {
		const toSlot = step(MAIN, SLOT, 'Projects', model);
		const slot = () => canvas.component_block({ ddo, path: [toSlot, toName] });

		test('prints the field of each related record, not the relation as text', async () => {
			stored = { [`${MAIN}/25/${SLOT}`]: [`${RELATED}/4`, `${RELATED}/6`] };
			await print(slot());
			expect(asked).toEqual([`${RELATED}/4/${NAME}`, `${RELATED}/6/${NAME}`]);
			const read = sent.flatMap((body) => body.show?.ddo_map ?? []).map((el: Ddo) => el.tipo);
			expect(read, 'the slot itself is not asked for').toEqual([NAME]);
		});

		test('a second field is ADDED as a column', async () => {
			const block = slot();
			const code = { ...ddo, tipo: 'test17', label: 'Code' };
			const path = [toSlot, step(RELATED, 'test17', 'Code', 'component_input_text')];
			expect(await canvas.add_table_column(toolWith(block), block, code, path)).toBe(true);
			expect(block.table_columns.map((col: { tipo: string }) => col.tipo)).toEqual([
				NAME,
				'test17',
			]);
		});

		test('it is walked wherever it is in the chain, first or between two relations', async () => {
			stored = {
				[`${MAIN}/25/${SLOT}`]: [`${RELATED}/4`],
				[`${MAIN}/25/${PORTAL}`]: [`${RELATED}/4`],
				[`${RELATED}/4/${NESTED}`]: ['test2/8'],
				[`${RELATED}/4/${SLOT}`]: ['test2/9'],
			};
			const leaf = step('test2', NAME, 'Name', 'component_input_text');
			const first = [toSlot, step(RELATED, NESTED, 'Country', 'component_portal'), leaf];
			const between = [toPortal, step(RELATED, SLOT, 'Projects', model), leaf];
			const other = canvas.component_block({ ddo, path: between });
			await print(canvas.component_block({ ddo, path: first }), {}, [other]);
			expect(asked.splice(0)).toEqual([`test2/8/${NAME}`]);
			await print(other);
			expect(asked).toEqual([`test2/9/${NAME}`]);
		});

		test('the relation dropped itself still prints its own value', async () => {
			const own = { ...ddo, tipo: SLOT, section_tipo: MAIN, model };
			await print(canvas.component_block({ ddo: own, path: [toSlot] }));
			expect(asked).toEqual([`${MAIN}/25/${SLOT}`]);
			expect(sent.at(-1).show.ddo_map).toMatchObject([{ tipo: SLOT, section_tipo: 'self' }]);
		});
	},
);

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
			// asked again, refused again: the first drop left nothing that looks like columns
			const again = canvas.add_table_column(toolWith(block), block, ddo, [toPortal, toName]);
			expect(await again).toBe(true);
			expect(block.table_columns).toBeNull();
			expect(alerts.splice(1)).toHaveLength(1);
			// a field of an unknown relation is not guessed into a table with columns of its own
			const chosen = { ...table(), table_columns: [{ type: 'id' }] };
			const elsewhere = [{ ...toPortal, component_tipo: NESTED }, toName];
			expect(await canvas.add_table_column(toolWith(chosen), chosen, ddo, elsewhere)).toBe(true);
			expect(chosen.table_columns).toEqual([{ type: 'id' }]);
			expect(alerts).toHaveLength(2);
		},
	);

	test('nor does a failed preview read pass the Id for the columns (RDF-41)', async () => {
		portalAnswers = 'false';
		const block = table();
		const node = new FakeNode();
		Object.assign(block, { content_node: node });
		const tool = toolWith(block, { _print_datum: null });
		await box.render_box_content(tool, block);
		expect(node.textContent, 'an error, not an empty relation').toContain('⚠');
		expect(await canvas.add_table_column(tool, block, ddo, [toPortal, toName])).toBe(true);
		expect(block.table_columns).toBeNull();
		expect(alerts).toHaveLength(1);
		// the server is back: the same cell, the same drop
		portalAnswers = true;
		await box.render_box_content(tool, block);
		expect(node.textContent).not.toContain('⚠');
		await canvas.add_table_column(tool, block, ddo, [toPortal, toName]);
		expect(keys(block)).toEqual(['id', 'test17', 'test18', NAME]);
	});

	test('a relation whose further rows cannot be read shows the error, and keeps nothing (RDF-41)', async () => {
		portalRows = 2;
		fullRead = false;
		const block = table();
		const node = new FakeNode();
		Object.assign(block, { content_node: node });
		const tool = toolWith(block, { _print_datum: null });
		await box.render_box_content(tool, block);
		expect(node.textContent).toContain('⚠');
		expect(block._table_render, 'no half-read rows are kept').toBeUndefined();
	});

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

/** The whole editor of a tool, as opening Print builds it. */
const opened = async (extra: Record<string, unknown> = {}) => {
	const { render_tool_print } = await served.load('tools/tool_print/js/render_tool_print.js');
	// biome-ignore lint/suspicious/noExplicitAny: the tool instance the code fills
	const tool: any = toolWith(
		{},
		{
			fill_mode: false,
			target_section_tipo: MAIN,
			section_elements: [{ model: 'section', label: 'Coins' }],
			get_tool_label: () => null,
			mark_dirty: () => {
				tool.dirty = true;
			},
			...extra,
		},
	);
	const editor = (await render_tool_print.prototype.edit.call(tool, {
		render_level: 'content',
	})) as FakeNode;
	await Bun.sleep(5);
	return { tool, editor };
};

test('a stored template with the wrong block is repaired when the editor loads it (RDF-42)', async () => {
	const block = { type: 'component', component_ref: { ...ddo }, path: [toPortal, toName] };
	template = {
		schema_version: 2,
		name: 'Coins',
		target_section_tipo: MAIN,
		flow: { rows: [{ id: 'r1', cells: [{ id: 'c1', block }] }] },
	};
	const { tool } = await opened();
	expect(tool.current_template_id).toBe('41');
	const [cell] = tool.layout.flow.rows[0].cells;
	expect(cell.block.component_ref).toMatchObject({ tipo: PORTAL, section_tipo: MAIN });
});

describe('the Page panel shows the template that loaded (RDA-1338)', () => {
	const A3 = {
		schema_version: 2,
		name: 'Binding',
		target_section_tipo: MAIN,
		page_defaults: {
			size: 'A3',
			width_mm: 297,
			height_mm: 420,
			orientation: 'landscape',
			margins_mm: { top: 10, right: 10, bottom: 10, left: 30 },
		},
		grid: { snap: false },
		flow: { rows: [] },
	};
	// biome-ignore lint/suspicious/noExplicitAny: the panel's inputs, fake nodes
	const shown = ({ format, orientation, linked, margins }: any) => [
		format.value,
		orientation.value,
		linked.checked,
		...['top', 'right', 'bottom', 'left'].map((side) => margins[side].value),
	];

	test('format, orientation, margins and Link; one margin edited leaves the others; New resets', async () => {
		template = A3;
		const { tool, editor } = await opened();
		expect(tool.current_template_id).toBe('41');
		expect(shown(tool.page_inputs)).toEqual(['A3', 'landscape', false, 10, 10, 10, 30]);
		expect(tool.snap_check.checked).toBe(false);

		tool.page_inputs.margins.top.value = '15';
		await tool.page_inputs.margins.top.fire('change');
		expect(tool.layout.page_defaults.margins_mm).toEqual({
			top: 15,
			right: 10,
			bottom: 10,
			left: 30,
		});

		tool.dirty = false;
		await (editor.querySelector('.btn_new') as FakeNode).fire('click');
		expect(shown(tool.page_inputs)).toEqual(['A4', 'portrait', true, 20, 20, 20, 20]);
		tool.page_inputs.margins.left.value = '12';
		await tool.page_inputs.margins.left.fire('change');
		expect(tool.layout.page_defaults.margins_mm).toEqual({
			top: 12,
			right: 12,
			bottom: 12,
			left: 12,
		});
	});
});

test('a stored page size cannot carry CSS into the print sheet (SEC7-167)', () => {
	const dims = (width_mm: unknown, height_mm: unknown) =>
		canvas.page_dims({ layout: { page_defaults: { size: 'custom', width_mm, height_mm } } }, null);
	expect(dims(100, '150')).toEqual({ width_mm: 100, height_mm: 150 });
	const hostile = '100mm; } body { background: url(//other.example.test) } @page { size: 1';
	for (const value of [hostile, Number.POSITIVE_INFINITY, -5, 9_999_999, {}]) {
		expect(dims(value, value), String(value)).toEqual({ width_mm: 210, height_mm: 297 });
	}
});

describe('the palette opens every section a relation points to (RDA-1381)', () => {
	const place = { tipo: PORTAL, label: 'Place', target_section_tipo: [RELATED, 'test2'] };

	test('a chooser with each target; the chosen one loads, and is the one reopened', async () => {
		const loaded: unknown[] = [];
		const { tool } = await opened({
			get_section_elements_context: async ({ section_tipo }: { section_tipo: string }) => {
				loaded.push(section_tipo);
				return [{ model: 'section', label: section_tipo }];
			},
		});
		const drill = async () => {
			const item = Object.assign(new FakeNode(), { ddo: place, path: [toPortal] });
			tool.palette_scroll.appendChild(item);
			await tool.palette_scroll.fire('click', { target: { closest: () => item } });
			await Bun.sleep(5);
		};
		await drill();
		const level = drawn.at(-1);
		expect(level).toMatchObject({ section_tipo: RELATED, path: [toPortal] });
		expect(level.section_choices.map((el: { id: string }) => el.id)).toEqual([RELATED, 'test2']);
		level.on_choice_change(level.section_choices[1]);
		await Bun.sleep(5);
		expect(drawn.at(-1)).toMatchObject({ section_tipo: 'test2', path: [toPortal] });

		await (tool.palette_breadcrumb.querySelector('.palette_back') as FakeNode).fire('click');
		expect(drawn.at(-1)).toMatchObject({ section_tipo: MAIN });
		await drill();
		expect(drawn.at(-1)).toMatchObject({ section_tipo: 'test2' });
		expect(loaded).toEqual([RELATED, 'test2', 'test2']);
	});

	test('a relation with ONE target offers no choice: its list is titled by the section, not a tipo', async () => {
		const { tool } = await opened({
			get_section_elements_context: async () => [{ model: 'section', label: 'Places' }],
		});
		const ddo = { ...place, target_section_tipo: [RELATED] };
		const item = Object.assign(new FakeNode(), { ddo, path: [toPortal] });
		tool.palette_scroll.appendChild(item);
		await tool.palette_scroll.fire('click', { target: { closest: () => item } });
		await Bun.sleep(5);
		// render_components_list titles the list with current_choice.label when it is given one
		expect(drawn.at(-1)).toMatchObject({ section_tipo: RELATED, current_choice: null });
	});
});

describe('a new template', () => {
	test('every field of it is one the save door takes', async () => {
		const presets = await served.load('tools/tool_print/js/print_layout_presets.js');
		const layout = { flow: { rows: [] } };
		const self = { target_section_tipo: MAIN };
		expect(await presets.create_new_layout({ self, name: 'Mine', layout, is_public: true })).toBe(
			41,
		);
		expect(assembled.map((field) => field.tipo)).toEqual(['dd625', 'dd654', 'dd640']);
		for (const { model, changed_data } of assembled) {
			expect(changedItemsRefusal(model, changed_data as never)).toBeNull();
		}
		expect(assembled[0]?.changed_data[0]?.value).toMatchObject({ value: { name: 'Mine' } });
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
