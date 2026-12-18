// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, beforeEach, afterEach, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_TS_SIBLING_ORDER
 * What the tree SAVES as a level's order (RC Phase C re-audit RCZ-060, RCZ-258).
 *
 * Each leg drives the real tree against one stored level: `stored` answers
 * get_children_data pages by position and takes save_order the way the server does
 * (ts_api assertCompleteSiblingList: exactly the level's children, or refused; then
 * the list IS the order). So the assertion is the stored order afterwards — the
 * heritage data —, never an internal array.
 */

import { ApiError } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { get_instance_by_id } from '../../../core/common/js/instances.js';
import { ROW_WINDOW_MAX_ROWS } from '../../../core/common/js/row_window.js';
// imports
import { key_instances_builder, ts_object } from '../../../core/ts_object/js/ts_object.js';

const section_tipo = 'test52';
const parent_id = 7000;
const parent_ts_id = `${section_tipo}_${parent_id}`;

const row = (section_id, options = {}) => ({
	ts_id: `${section_tipo}_${section_id}`,
	ts_parent: parent_ts_id,
	section_tipo: section_tipo,
	section_id: section_id,
	children_tipo: 'test71',
	order: null,
	is_descriptor: true,
	is_indexable: true,
	has_descriptor_children: false,
	permissions_button_new: 3,
	permissions_button_delete: 3,
	ar_elements: [
		{ type: 'term', tipo: 'test_term', value: `Term ${section_id}`, model: 'component_input_text' },
	],
	...options,
});

const wait_for = async (check, what) => {
	const until = Date.now() + 6000;
	while (Date.now() < until) {
		const found = check();
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
};

describe('TS_OBJECT sibling order', function () {
	this.timeout(20000);

	const original_request = data_manager.request;
	let stored; // the level's children, in stored order
	let saves; // the save_order lists received
	let page_size; // the children door's default page
	let opened; // instances to destroy
	let host;

	beforeEach(() => {
		stored = [];
		saves = [];
		page_size = 300;
		opened = [];
		host = document.createElement('div');
		document.getElementById('content').appendChild(host);

		data_manager.request = async (options) => {
			const body = options.body;
			if (body?.action === 'get_children_data') {
				const pagination = body.options?.pagination ?? {};
				const offset = Number(pagination.offset) || 0;
				const limit = Number(pagination.limit) || page_size;
				return {
					ok: true,
					data: {
						ar_children_data: stored.slice(offset, offset + limit).map((el) => ({ ...el })),
						pagination: { total: pagination.total ?? stored.length, limit, offset },
					},
				};
			}
			if (body?.action === 'save_order') {
				const key = (el) => `${el.section_tipo}_${el.section_id}`;
				const sent = body.source.ar_locators.map(key);
				saves.push(sent);
				const complete =
					sent.length === stored.length &&
					new Set(sent).size === stored.length &&
					stored.every((el) => sent.includes(key(el)));
				if (!complete) {
					return {
						ok: false,
						error: new ApiError({ code: 'resource.conflict', status: 409, message: 'out of date' }),
					};
				}
				const by_key = new Map(stored.map((el) => [key(el), el]));
				stored = sent.map((el, i) => ({ ...by_key.get(el), order: i + 1 }));
				return { ok: true, data: true };
			}
			return { ok: true, data: true };
		};
	});

	afterEach(async () => {
		data_manager.request = original_request;
		for (const instance of opened.reverse()) {
			await instance.destroy(true, true, true).catch(() => {});
		}
		host.remove();
	});

	const area_caller = () => ({
		filter: {},
		build_options: {},
		id: 'area_thesaurus_dd100_dd100_list_lg-eng',
		id_base: 'dd100__dd100',
		model: 'area_thesaurus',
	});

	// the parent term, rendered in the page
	const open_parent = async () => {
		const parent = await ts_object.get_instance({
			section_tipo: section_tipo,
			section_id: parent_id,
			children_tipo: 'test71',
			thesaurus_mode: 'default',
			ts_parent: parent_ts_id + '_host',
			caller: area_caller(),
			is_root_node: false,
			area_model: 'area_thesaurus',
			is_ontology: false,
			ts_id: parent_ts_id,
			data: row(parent_id, { ts_parent: parent_ts_id + '_host', has_descriptor_children: true }),
		});
		opened.push(parent);
		await parent.build(false);
		host.appendChild(await parent.render({ render_level: 'full' }));
		await parent.set_open(true, { persist: false });
		return parent;
	};

	const child_of = (parent, id) =>
		wait_for(
			() =>
				parent.ar_instances.find((el) => Number(el.section_id) === id && el.status === 'rendered'),
			`the child ${id}`,
		);

	// what the user reads on the row
	const number_of = (instance) =>
		instance.node.querySelector('.ts_object_order_number')?.textContent.trim();

	// the order form, as the user drives it
	const type_order = async (instance, value) => {
		const count = saves.length;
		instance.order_number_link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		const input = instance.node.querySelector('input.input_order');
		assert.ok(input, 'the order form opened');
		input.value = String(value);
		input.dispatchEvent(new Event('change'));
		// a row moved out of the row window is released with its node
		await wait_for(
			() => saves.length > count && !instance.node?.classList.contains('loading'),
			'the save to settle',
		);
		return saves.length > count;
	};

	const show_more = async (parent) => {
		const held = parent.children_data.ar_children_data.length;
		const button = await wait_for(
			() => parent.children_container.querySelector(':scope > .button.show_more'),
			'Show more',
		);
		button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
		await wait_for(
			() => !button.isConnected && parent.children_data.ar_children_data.length >= held,
			'the next page',
		);
	};

	const stored_ids = () => stored.map((el) => Number(el.section_id));

	it('RCZ-060: after a search cut and "Show more", reordering one term leaves every other where it was stored', async () => {
		// 8 stored terms; the search answer covers the leading 2 and the hit (7)
		stored = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => row(id, { order: id }));
		const root_data = row(parent_id, {
			ts_parent: 'root',
			order: 1,
			has_descriptor_children: true,
		});
		const area_level = await ts_object.get_instance({
			section_tipo: 'dd100',
			section_id: 'rcz060',
			thesaurus_mode: 'default',
			caller: area_caller(),
			is_root_node: true,
			area_model: 'area_thesaurus',
			is_ontology: false,
		});
		opened.push(area_level);
		await area_level.parse_search_result(
			[root_data, { ...stored[0] }, { ...stored[1] }, { ...stored[6] }],
			[{ section_tipo, section_id: 7 }],
			{ level_pagination: { [parent_ts_id]: { total: 8, limit: 2, offset: 0 } }, truncated: true },
		);
		const root = get_instance_by_id(
			key_instances_builder({ ...root_data, thesaurus_mode: 'default' }),
		);
		assert.ok(root, 'the search built the root');
		opened.push(root);
		host.appendChild(root.node);

		const hit = await child_of(root, 7);
		assert.equal(
			number_of(hit),
			'7',
			'held past the cut, the hit shows its own position, not the next row number',
		);

		// the rest arrives in two pages: the hit stays last until its page does
		page_size = 3;
		await show_more(root);
		assert.deepEqual(
			root.children_data.ar_children_data.map((el) => Number(el.section_id)),
			[1, 2, 3, 4, 5, 7],
			"the page before the hit's own goes BEFORE it",
		);
		await show_more(root);
		const hit_node = hit.node;
		assert.ok(hit_node.isConnected, 'the hit keeps its node (an open branch stays open)');

		// an unrelated term: 2 → 1
		assert.isTrue(await type_order(await child_of(root, 2), 1), 'the order was sent');
		assert.deepEqual(stored_ids(), [2, 1, 3, 4, 5, 6, 7, 8], 'only the moved term changed place');
		assert.deepEqual(
			[...root.children_container.querySelectorAll(':scope > .wrap_ts_object')].map((el) =>
				Number(el.dataset.section_id),
			),
			[2, 1, 3, 4, 5, 6, 7, 8],
			'and the rows show that order',
		);
	});

	it('RCZ-258: a typed number is the rank among descriptors, with a non-descriptor in the way', async () => {
		// A(1) N(2, non-descriptor) C(3) D(4): the rows read A=1 C=2 D=3
		stored = [row(1), row(2, { is_descriptor: false }), row(3), row(4)].map((el, i) => ({
			...el,
			order: i + 1,
		}));
		const parent = await open_parent();
		const a = await child_of(parent, 1);
		const c = await child_of(parent, 3);
		const d = await child_of(parent, 4);
		assert.deepEqual([a, c, d].map(number_of), ['1', '2', '3']);

		const descriptors = () =>
			stored.filter((el) => el.is_descriptor).map((el) => Number(el.section_id));

		// A to 2: after C
		assert.isTrue(await type_order(a, 2), 'the order was sent');
		assert.deepEqual(descriptors(), [3, 1, 4], 'A is the second descriptor');
		assert.deepEqual(
			[c, a, d].map(number_of),
			['1', '2', '3'],
			'the numbers are ranks again, not list positions',
		);

		// A to 3: last
		assert.isTrue(await type_order(a, 3), 'the order was sent');
		assert.deepEqual(descriptors(), [3, 4, 1], 'A is the last descriptor');

		// back to 1: first
		assert.isTrue(await type_order(a, 1), 'the order was sent');
		assert.deepEqual(descriptors(), [1, 3, 4]);
		assert.deepEqual([a, c, d].map(number_of), ['1', '2', '3']);
		assert.include(stored_ids(), 2, 'the non-descriptor is still of the level');

		// a refused save puts the numbers back too
		const kept = stored;
		stored = [...stored, row(99)];
		assert.isTrue(await type_order(a, 3), 'sent');
		assert.deepEqual([a, c, d].map(number_of), ['1', '2', '3'], 'refused: every number as it was');
		stored = kept;
	});

	it('a child with no stored order stays LAST, where the server lists it', async () => {
		// the server sinks an unordered sibling last (children.ts orderSiblings)
		stored = [
			row(1, { order: 1 }),
			row(2, { order: 2 }),
			row(3, { order: 3 }),
			row(9, { order: null }),
		];
		const parent = await open_parent();
		await child_of(parent, 9);
		assert.isTrue(await type_order(await child_of(parent, 2), 1), 'the order was sent');
		assert.deepEqual(stored_ids(), [2, 1, 3, 9], 'the unordered term was not moved to the front');
	});

	it('a deleted child: the next page skips no term, and the level can still be reordered', async () => {
		page_size = 3;
		stored = [1, 2, 3, 4, 5].map((id) => row(id, { order: id }));
		const parent = await open_parent();
		const second = await child_of(parent, 2);

		// deleted on the server and, as delete_term does, here
		stored = stored.filter((el) => el.section_id !== 2);
		parent.remove_children_item(second.data);
		await second.destroy(true, true, true);

		await show_more(parent);
		assert.deepEqual(
			parent.children_data.ar_children_data.map((el) => Number(el.section_id)),
			[1, 3, 4, 5],
			'term 4 was not skipped',
		);
		assert.isTrue(await type_order(await child_of(parent, 5), 1), 'the order was sent');
		assert.deepEqual(stored_ids(), [5, 1, 3, 4], 'a complete list: taken');
		assert.deepEqual(
			[...parent.children_container.querySelectorAll(':scope > .wrap_ts_object')].map((el) =>
				Number(el.dataset.section_id),
			),
			[5, 1, 3, 4],
			'the deleted term did not come back',
		);
	});

	it('a term dropped onto a half-loaded level: "Show more" skips none, and a reorder moves only its term', async () => {
		page_size = 3;
		stored = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => row(id, { order: id }));
		const parent = await open_parent();
		await child_of(parent, 3);

		// the dragged term, from another parent of the tree
		const make = async (id, ts_parent) => {
			const instance = await ts_object.get_instance({
				section_tipo,
				section_id: id,
				children_tipo: 'test71',
				thesaurus_mode: 'default',
				ts_parent,
				caller: area_caller(),
				is_root_node: false,
				area_model: 'area_thesaurus',
				is_ontology: false,
				ts_id: `${section_tipo}_${id}`,
				data: row(id, { ts_parent, order: 1 }), // its place in the OLD parent
			});
			opened.push(instance);
			await instance.build(false);
			await instance.render({ render_level: 'full' });
			return instance;
		};
		const old_parent = await make(7100, `${parent_ts_id}_host`);
		const moving = await make(50, `${section_tipo}_7100`);
		moving.caller = old_parent;
		old_parent.children_data = { ar_children_data: [moving.data], pagination: null };

		assert.ok(
			await parent.swap_parent({ moving_instance: moving, old_parent_instance: old_parent }),
		);
		stored.push(row(50, { order: 9 })); // the server appends it

		const held = () => parent.children_data.ar_children_data.map((el) => Number(el.section_id));
		await wait_for(() => held().includes(50), 'the level to take it');

		await show_more(parent);
		assert.deepEqual(
			held(),
			[1, 2, 3, 4, 5, 6, 50],
			'its own place is past the pages still to come',
		);
		await show_more(parent);
		assert.deepEqual(held(), [1, 2, 3, 4, 5, 6, 7, 8, 50], 'every term once');

		assert.isTrue(await type_order(await child_of(parent, 2), 1), 'the order was sent');
		assert.deepEqual(stored_ids(), [2, 1, 3, 4, 5, 6, 7, 8, 50], 'only the reordered term moved');
	});

	it('a level longer than the row window: the rows built later follow the saved order', async () => {
		const total = ROW_WINDOW_MAX_ROWS + 60;
		page_size = total;
		stored = Array.from({ length: total }, (_, i) => row(i + 1, { order: i + 1 }));
		const parent = await open_parent();
		const first = await child_of(parent, 1);

		// the first term to the last place: outside the window
		assert.isTrue(await type_order(first, total), 'the order was sent');
		assert.equal(stored_ids()[total - 1], 1);

		const last_node = await parent.reveal_child(`${section_tipo}_1`);
		assert.ok(last_node, 'the moved term is found at its new place');
		const rows = [...parent.children_container.querySelectorAll(':scope > .wrap_ts_object')].map(
			(el) => Number(el.dataset.section_id),
		);
		assert.isAtMost(rows.length, ROW_WINDOW_MAX_ROWS, 'the bound holds');
		assert.deepEqual(
			rows,
			stored_ids().slice(-rows.length),
			'the window built the rows in the saved order',
		);
		const moved = await child_of(parent, 1);
		assert.equal(number_of(moved), String(total), 'with its new number');
	});
});

// @license-end
