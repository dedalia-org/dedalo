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
import { event_manager } from '../../../core/common/js/event_manager.js';
import { get_instance_by_id } from '../../../core/common/js/instances.js';
import { ROW_WINDOW_MAX_ROWS } from '../../../core/common/js/row_window.js';
import { ui } from '../../../core/common/js/ui.js';
// imports
import { render_delete_record_dialog } from '../../../core/ts_object/js/render_ts_dialogs.js';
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
		{ type: 'link_children', tipo: 'test71' },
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
	let refused; // actions the server refuses
	let opened; // instances to destroy
	let host;

	beforeEach(() => {
		stored = [];
		saves = [];
		page_size = 300;
		refused = new Set();
		opened = [];
		host = document.createElement('div');
		document.getElementById('content').appendChild(host);

		data_manager.request = async (options) => {
			const body = options.body;
			if (refused.has(body?.action)) {
				return {
					ok: false,
					error: new ApiError({ code: 'client.network', message: 'zz connection lost' }),
				};
			}
			if (body?.action === 'get_children_data' && body.source.children) {
				const ids = body.source.children.map((el) => Number(el.section_id));
				return {
					ok: true,
					data: {
						ar_children_data: stored
							.filter((el) => ids.includes(Number(el.section_id)))
							.map((el) => ({ ...el })),
						pagination: null,
					},
				};
			}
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
			if (body?.action === 'get_node_data') {
				return {
					ok: true,
					data: row(body.source.section_id, {
						has_descriptor_children: stored.some((el) => el.is_descriptor),
					}),
				};
			}
			if (body?.action === 'get_indexation_grid') return { ok: true, data: [] };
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

	const held_ids = (parent) =>
		parent.children_data.ar_children_data.map((el) => Number(el.section_id));
	const nd = (id, order) => row(id, { order, is_descriptor: false });
	const make_level = (count) =>
		Array.from({ length: count }, (_, i) => row(i + 1, { order: i + 1 }));

	/** A term rendered in the page, its children not read. */
	const make_term = async (id, options = {}) => {
		const instance = await ts_object.get_instance({
			section_tipo,
			section_id: id,
			children_tipo: 'test71',
			thesaurus_mode: 'default',
			ts_parent: `${parent_ts_id}_host`,
			caller: options.caller ?? area_caller(),
			is_root_node: options.is_root_node ?? false,
			area_model: 'area_thesaurus',
			is_ontology: false,
			ts_id: `${section_tipo}_${id}`,
			data: row(id, options.data),
		});
		opened.push(instance);
		await instance.build(false);
		host.appendChild(await instance.render({ render_level: 'full' }));
		return instance;
	};

	it('RDA-1220: a child added to a level longer than a page is shown, and the loaded pages stay', async () => {
		page_size = 3;
		stored = make_level(8);
		const parent = await open_parent();
		await show_more(parent);
		assert.deepEqual(held_ids(parent), [1, 2, 3, 4, 5, 6], 'control: two pages loaded');

		stored.push(row(90, { order: 9 })); // add_child: the server puts it last
		assert.isTrue(await parent.reload_children_after_add(90));
		assert.deepEqual(held_ids(parent), [1, 2, 3, 4, 5, 6, 90]);
		const added = await child_of(parent, 90);
		assert.isTrue(added.node.isConnected, 'the new term is on screen');
		assert.equal(number_of(added), '9', 'with its own position');

		// the rest of the level still arrives a page at a time, each term once
		await show_more(parent);
		assert.deepEqual(held_ids(parent), [1, 2, 3, 4, 5, 6, 7, 8, 90]);
		assert.isTrue(await type_order(await child_of(parent, 2), 1));
		assert.deepEqual(stored_ids(), [2, 1, 3, 4, 5, 6, 7, 8, 90]);
	});

	it('RDA-1220: past the row window the new child is drawn', async () => {
		stored = make_level(ROW_WINDOW_MAX_ROWS + 40);
		const parent = await open_parent();
		stored.push(row(900, { order: stored.length + 1 }));
		await parent.reload_children_after_add(900);
		assert.isTrue((await child_of(parent, 900)).node.isConnected);
	});

	it('RDA-1120: "Show more" after a failed page is live again, and the next try loads', async () => {
		page_size = 3;
		stored = make_level(5);
		const parent = await open_parent();
		const button = await wait_for(
			() => parent.children_container.querySelector(':scope > .button.show_more'),
			'Show more',
		);
		refused.add('get_children_data');
		button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
		assert.isTrue(button.classList.contains('loading_spinner'), 'control: loading');
		await wait_for(() => !button.classList.contains('loading_spinner'), 'the button to be live');
		refused.clear();
		await show_more(parent);
		assert.deepEqual(held_ids(parent), [1, 2, 3, 4, 5]);
	});

	it('RDA-1120: a node whose children cannot be read closes, and the next open reads', async () => {
		stored = make_level(2);
		const term = await make_term(parent_id, { data: { has_descriptor_children: true } });
		refused.add('get_children_data');
		assert.isFalse(await term.set_open(true, { persist: false }));
		assert.isFalse(term.is_open);
		assert.isFalse(term.link_children_element.classList.contains('loading_spinner'));
		assert.isTrue(term.children_container.classList.contains('hide'));
		refused.clear();
		assert.isTrue(await term.set_open(true, { persist: false }));
		assert.deepEqual(held_ids(term), [1, 2]);
	});

	it('RDA-1121: the last HELD child gone is not the level empty', async () => {
		page_size = 2;
		stored = make_level(5);
		const parent = await open_parent();
		for (const id of [1, 2]) {
			stored = stored.filter((el) => el.section_id !== id);
			parent.remove_children_item(row(id));
		}
		assert.isTrue(parent.has_descriptor_children, 'three terms are still to load');
		assert.isTrue(parent.is_open, '"Show more" stays reachable');
		assert.ok(parent.link_children_element, 'and the arrow');
		await show_more(parent);
		assert.deepEqual(held_ids(parent), [3, 4]);
	});

	it('RDA-1270: the arrow follows the descriptors, never the length of the list', async () => {
		// the last descriptor goes, a synonym stays
		stored = [row(1, { order: 1 }), nd(2, 2)];
		const parent = await open_parent();
		parent.remove_children_item(row(1));
		await parent.update_children_state({ render: false, show_children: parent.is_open });
		assert.isFalse(parent.has_descriptor_children);
		assert.isNull(parent.link_children_element, 'no arrow over synonyms only');
		assert.isFalse(parent.is_open);

		// a level of synonyms only gains its first descriptor
		parent.add_children_item(row(3, { order: 3 }));
		assert.isTrue(parent.has_descriptor_children);
		assert.isTrue(parent.is_open);
		await parent.update_children_state({ render: false });
		assert.ok(parent.link_children_element, 'the arrow is back');

		// a fresh read of a level of synonyms only
		stored = [nd(2, 1)];
		await parent.update_children_state({ fetch_data: true });
		assert.isFalse(parent.has_descriptor_children);
	});

	it('RDA-1218: the synonyms panel survives a refresh of the term line', async () => {
		stored = [row(1, { order: 1 }), nd(2, 2)];
		const parent = await open_parent();
		const shown = () =>
			parent.node.contains(parent.nd_container) &&
			!parent.nd_container.classList.contains('hide') &&
			parent.nd_container.querySelectorAll('.wrap_ts_object').length;
		await parent.toggle_nd();
		assert.strictEqual(shown(), 1, 'control: the panel shows its synonym');
		await parent.refresh_element(false); // what every term save does
		assert.strictEqual(shown(), 1, 'the refresh keeps it');
		await parent.toggle_nd();
		assert.isFalse(shown(), 'control: it closes');
		await parent.toggle_nd();
		assert.strictEqual(shown(), 1);
	});

	it('RDA-1218: the panel opens on a term whose container holds rows but no level', async () => {
		stored = [row(1, { order: 1 }), nd(2, 2)];
		const parent = await make_term(parent_id, { data: { has_descriptor_children: true } });
		parent.children_container.appendChild(document.createElement('div'));
		await parent.toggle_nd();
		assert.strictEqual(parent.nd_container.querySelectorAll('.wrap_ts_object').length, 1);
	});

	it('RDA-1271: a term moved into a node whose children cannot be read: that node still loads whole', async () => {
		stored = make_level(3);
		const target = await make_term(parent_id, { data: { has_descriptor_children: true } });
		const old_parent = await make_term(7100);
		const moving = await make_term(50, { caller: old_parent });
		old_parent.children_data = { ar_children_data: [moving.data], pagination: null };
		const unhandled = [];
		const on_unhandled = (event) => {
			event.preventDefault();
			unhandled.push(String(event.reason));
		};
		window.addEventListener('unhandledrejection', on_unhandled);
		try {
			refused.add('get_children_data');
			assert.ok(
				await target.swap_parent({ moving_instance: moving, old_parent_instance: old_parent }),
			);
			stored.push(row(50, { order: 4 }));
			await wait_for(() => !old_parent.has_descriptor_children, 'the old parent to follow');
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.deepEqual(unhandled, []);
			assert.isTrue(target.has_descriptor_children);
			assert.isFalse(target.is_open === true, 'closed: its level is not known');
			refused.clear();
			await target.set_open(true, { persist: false });
			assert.deepEqual(held_ids(target), [1, 2, 3, 50], 'every sibling, once');
			assert.strictEqual(
				target.children_container.querySelectorAll(':scope > .wrap_ts_object').length,
				4,
			);
		} finally {
			window.removeEventListener('unhandledrejection', on_unhandled);
		}
	});

	it('RDA-1320: Escape after typing a number saves nothing; leaving the field does', async () => {
		stored = make_level(3);
		const parent = await open_parent();
		const open_form = async (value) => {
			const child = await child_of(parent, 3);
			child.order_number_link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
			const input = child.node.querySelector('input.input_order');
			// an edit of the user's own: only this makes the browser fire 'change' on blur
			document.execCommand('insertText', false, String(value));
			assert.strictEqual(input.value, String(value), 'precondition: typed');
			return input;
		};
		const cancelled = await open_form(1);
		cancelled.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		assert.isFalse(cancelled.isConnected, 'the form is closed');
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(saves, [], 'cancelled');

		(await open_form(1)).blur();
		await wait_for(() => saves.length === 1, 'the control: leaving the field saves');
		assert.deepEqual(stored_ids(), [3, 1, 2]);
	});

	// the server runs the action, its answer never arrives
	const lose_answer_of = (action, run) => {
		const answer = data_manager.request;
		data_manager.request = async (options) => {
			if (options.body?.action !== action) return answer(options);
			await run(options, answer);
			return {
				ok: false,
				error: new ApiError({
					code: 'client.timeout',
					message: 'zz answer lost',
					transport: true,
				}),
			};
		};
	};
	const listen = () => {
		const told = [];
		const token = event_manager.subscribe('notification', (options) => told.push(options));
		return { told, stop: () => event_manager.unsubscribe(token) };
	};
	const rows_of = (parent) =>
		[...parent.children_container.querySelectorAll(':scope > .wrap_ts_object')].map((el) =>
			Number(el.dataset.section_id),
		);

	it('RDA-1322: a reorder whose answer is lost shows the stored order, and the next one keeps it', async () => {
		stored = make_level(4);
		const parent = await open_parent();
		const before = data_manager.request;
		lose_answer_of('save_order', (options, answer) => answer(options));
		const { told, stop } = listen();
		try {
			await type_order(await child_of(parent, 4), 1);
			await wait_for(() => told.length > 0, 'the user to be told');
			assert.deepEqual(stored_ids(), [4, 1, 2, 3], 'precondition: the server ran it');
			assert.deepEqual(held_ids(parent), [4, 1, 2, 3], 'the level is what is stored');
			assert.deepEqual(rows_of(parent), [4, 1, 2, 3], 'and so are the rows');
			assert.deepEqual(
				told.map((el) => el.type),
				['warning'],
				'not told as a failure',
			);

			data_manager.request = before;
			await type_order(await child_of(parent, 3), 3);
			assert.deepEqual(stored_ids(), [4, 1, 3, 2], 'the first change is not undone');
		} finally {
			stop();
		}
	});

	it('RDA-1322: when the level cannot be read either, the user is told to reload', async () => {
		stored = make_level(3);
		const parent = await open_parent();
		lose_answer_of('save_order', () => {
			saves.push([]);
			refused.add('get_children_data');
		});
		const { told, stop } = listen();
		try {
			await type_order(await child_of(parent, 3), 1);
			await wait_for(() => told.length > 0, 'the user to be told');
			assert.deepEqual(held_ids(parent), [1, 2, 3], 'the last known order');
			assert.deepEqual(
				told.map((el) => el.msg),
				[
					get_label.tree_change_unknown ||
						'The change could not be confirmed (it may have been saved). Reload the tree before changing it again.',
				],
			);
		} finally {
			stop();
		}
	});

	it('RDA-1322: a move whose answer is lost shows both levels as they are stored', async () => {
		stored = make_level(2);
		const target = await open_parent();
		const old_parent = await make_term(7100, { data: { has_descriptor_children: true } });
		const moving = await make_term(50, { caller: old_parent });
		old_parent.children_data = { ar_children_data: [moving.data], pagination: null };
		old_parent.children_container.appendChild(moving.node);
		const answer_level = data_manager.request;
		data_manager.request = async (options) =>
			options.body?.action === 'get_children_data' &&
			Number(options.body.source.section_id) === 7100
				? {
						ok: true,
						data: { ar_children_data: [], pagination: { total: 0, limit: 300, offset: 0 } },
					}
				: answer_level(options);
		lose_answer_of('update_parent_data', () => stored.push(row(50, { order: 3 })));
		const { told, stop } = listen();
		try {
			assert.isFalse(
				await target.swap_parent({ moving_instance: moving, old_parent_instance: old_parent }),
			);
			assert.deepEqual(held_ids(target), [1, 2, 50]);
			assert.deepEqual(rows_of(target), [1, 2, 50], 'under the new parent');
			assert.deepEqual(rows_of(old_parent), [], 'and no longer under the old one');
			assert.deepEqual(
				told.map((el) => el.type),
				['warning'],
			);
		} finally {
			stop();
		}
	});

	it('RDF-53: a lost move of a term held past the loaded page leaves no row under the old parent', async () => {
		page_size = 3;
		stored = make_level(5);
		const parent = await open_parent();
		stored.push(row(90, { order: 6 }));
		await parent.reload_children_after_add(90);
		assert.deepEqual(held_ids(parent), [1, 2, 3, 90], 'precondition: held after the page');
		const target = await make_term(7100);
		lose_answer_of('update_parent_data', () => {
			stored = stored.filter((el) => Number(el.section_id) !== 90);
		});
		const { told, stop } = listen();
		try {
			await target.swap_parent({
				moving_instance: await child_of(parent, 90),
				old_parent_instance: parent,
			});
			assert.deepEqual(held_ids(parent), [1, 2, 3]);
			assert.deepEqual(rows_of(parent), [1, 2, 3]);
			assert.deepEqual(
				told.map((el) => el.type),
				['warning'],
			);
		} finally {
			stop();
		}
	});

	it('RDA-1322: a lost move into a SIBLING is told as read: the level above drew the new parent anew', async () => {
		stored = make_level(3);
		const parent = await open_parent();
		const moving = await child_of(parent, 3);
		const target = await child_of(parent, 1);
		let under_target = [];
		const answer_level = data_manager.request;
		data_manager.request = async (options) =>
			options.body?.action === 'get_children_data' && Number(options.body.source.section_id) === 1
				? {
						ok: true,
						data: {
							ar_children_data: under_target,
							pagination: { total: under_target.length, limit: 300, offset: 0 },
						},
					}
				: answer_level(options);
		lose_answer_of('update_parent_data', () => {
			under_target = [row(3, { order: 1, ts_parent: `${section_tipo}_1` })];
			stored = [row(1, { order: 1, has_descriptor_children: true }), row(2, { order: 2 })];
		});
		const { told, stop } = listen();
		try {
			await target.swap_parent({ moving_instance: moving, old_parent_instance: parent });
			assert.deepEqual(rows_of(parent), [1, 2], 'no longer under the old parent');
			assert.deepEqual(
				told.map((el) => el.msg),
				[
					get_label.tree_change_read_again ||
						'The server did not confirm the change. The tree was read again and shows what is stored now.',
				],
			);
			const drawn = await child_of(parent, 1);
			await drawn.set_open(true, { persist: false });
			assert.deepEqual(rows_of(drawn), [3], 'and opening the new parent shows it');
		} finally {
			stop();
		}
	});

	it('RDA-1219: a deleted ROOT term leaves the tree', async () => {
		const root = await make_term(7200, { is_root_node: true });
		root.delete_term_record = async () => true;
		const node = root.node;
		assert.isTrue(await root.delete_term({ section_tipo, section_id: 7200 }));
		assert.strictEqual(root.status, 'destroyed');
		assert.isFalse(node.isConnected);
	});

	it('RDA-1219: the delete dialog of a root closes; a delete that throws leaves it usable', async () => {
		const native_confirm = window.confirm;
		window.confirm = () => true;
		const modals_before = new Set(document.querySelectorAll('dd-modal'));
		const open_dialog = async (root) => {
			render_delete_record_dialog({
				self: root,
				section_id: root.section_id,
				section_tipo,
				has_descriptor_children: false,
			});
			const modal = await wait_for(
				() => [...document.querySelectorAll('dd-modal')].find((el) => !modals_before.has(el)),
				'the dialog',
			);
			return modal;
		};
		const on_unhandled = (event) => event.preventDefault();
		window.addEventListener('unhandledrejection', on_unhandled);
		try {
			const root = await make_term(7201, { is_root_node: true });
			const modal = await open_dialog(root);
			const footer = modal.querySelector('.footer.content');
			const button = modal.querySelector('button.danger.remove');

			root.delete_term_record = async () => {
				throw new Error('zz delete failed');
			};
			button.click();
			await wait_for(() => !footer.classList.contains('loading'), 'the footer to unlock');
			assert.isTrue(modal.isConnected);

			root.delete_term_record = async () => true;
			button.click();
			await wait_for(() => !modal.isConnected, 'the dialog to close');
			assert.strictEqual(root.status, 'destroyed');
		} finally {
			window.removeEventListener('unhandledrejection', on_unhandled);
			window.confirm = native_confirm;
			for (const modal of document.querySelectorAll('dd-modal')) {
				if (!modals_before.has(modal)) modal.remove();
			}
		}
	});

	it('RDA-1219: Duplicate on a ROOT term reads the area again and opens the copy', async () => {
		const native_confirm = ui.confirm;
		ui.confirm = async () => true;
		let refreshed = 0;
		const caller = {
			...area_caller(),
			model: 'area_ontology',
			refresh: async () => {
				refreshed++;
				return true;
			},
		};
		const answer = data_manager.request;
		data_manager.request = async (options) =>
			options.body?.action === 'duplicate' ? { ok: true, data: 7299 } : answer(options);
		try {
			const root = await make_term(7202, { is_root_node: true, caller });
			const opened_records = [];
			root.open_record = (id) => opened_records.push(Number(id));
			root.node.querySelector('button.duplicate').click();
			await wait_for(() => opened_records.length > 0, 'the copy to open');
			assert.strictEqual(refreshed, 1);
			assert.deepEqual(opened_records, [7299]);
		} finally {
			ui.confirm = native_confirm;
		}
	});

	it('RDA-1273: a failed indexation read says so, and the next opening reads again', async () => {
		const term = await make_term(7300);
		const button = document.createElement('div');
		const target = term.indexations_container;
		const open = () =>
			term.show_indexations({
				uid: 'zz_uid',
				button_obj: button,
				section_tipo,
				section_id: 7300,
				component_tipo: 'test52',
				target_div: target,
				total: 37,
			});
		refused.add('get_indexation_grid');
		await open();
		assert.isFalse(target.classList.contains('hide'));
		assert.include(target.textContent, 'Error');
		assert.ok(target.querySelector('button.reload'), 'a Retry');
		assert.notOk(button.dd_grid, 'a failed grid is not kept');

		await target.querySelector('button.reload').click();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(target.querySelector('button.reload'), 'refused again: still said');

		refused.clear();
		target.querySelector('button.reload').click();
		await wait_for(() => button.dd_grid && !target.querySelector('button.reload'), 'the grid');
		assert.notInclude(target.textContent, 'Error');
	});

	/**
	 * A server for one opened indexation list, over real pointers: 30 records pointing twice
	 * each and 5 of another section pointing once. A page is a window over POINTERS; `count`
	 * answers pointers only when the request asks for them (`breakdown: true`), records else.
	 */
	const serve_indexations = () => {
		const owned = (section, first, records, times) =>
			Array.from({ length: records * times }, (_, i) => ({
				section,
				record: first + Math.floor(i / times),
				row: `${section}_${first + Math.floor(i / times)}_${i % times}`,
			}));
		const pointers = [...owned('test3', 1, 30, 2), ...owned('test6813', 100, 5, 1)];
		const asked = [];
		const answer = data_manager.request;
		data_manager.request = async (options) => {
			const body = structuredClone(options.body);
			asked.push(body);
			const sections = body.sqo?.section_tipo ?? [];
			const held = pointers.filter((el) => sections.includes(el.section));
			if (body.action === 'count') {
				const records = new Set(held.map((el) => el.record)).size;
				return { ok: true, data: { total: body.sqo.breakdown === true ? held.length : records } };
			}
			if (body.action === 'get_indexation_grid') {
				const page = held.slice(body.sqo.offset, body.sqo.offset + body.sqo.limit);
				body.served = page.map((el) => el.row);
				return { ok: true, data: [] };
			}
			return answer(options);
		};
		const pages = () => asked.filter((body) => body.action === 'get_indexation_grid');
		return { pointers, asked, pages };
	};

	/** Press "next" until the paginator offers no next page: the rows read, in order. */
	const turn_pages = async (grid, pages) => {
		const read = [...pages().at(-1).served];
		for (let turn = 0; turn < 20; turn++) {
			// a turn asked while the pager is drawing is ignored (paginator.paginate)
			await wait_for(
				() => grid.status === 'rendered' && grid.paginator.status === 'rendered',
				'the pager to be live',
			);
			if (!(grid.paginator.next_page_offset < grid.paginator.total)) return read;
			const before = pages().length;
			grid.paginator.navigate_to_next_page();
			await wait_for(() => pages().length > before, 'the next page');
			await wait_for(() => grid.status === 'rendered', 'the page on screen');
			await grid.paginator.get_total();
			read.push(...pages().at(-1).served);
		}
		throw new Error('the paginator never ends');
	};

	const indexed_term = async (id) => {
		const badge = (show_data) => ({
			type: 'icon',
			tipo: 'test25',
			value: 'U:35',
			model: 'component_relation_index',
			show_data,
			// what the badge counts: RECORDS
			count_result: {
				total: 35,
				totals_group: [
					{ key: 'test3', value: 30, label: 'A' },
					{ key: 'test6813', value: 5, label: 'B' },
				],
			},
		});
		const term = await make_term(id, { data: { ar_elements: [badge(), badge('children')] } });
		const [direct, recursive] = term.node.querySelectorAll('.button_show_indexations');
		return { direct, recursive };
	};
	/** Open a badge's list with pages of 20. */
	const open_list = async (button) => {
		button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
		const grid = await wait_for(() => button.dd_grid, 'the list');
		await wait_for(() => !button.classList.contains('loading_spinner'), 'the badge to be live');
		await wait_for(() => grid.paginator, 'the paginator');
		grid.rqo.sqo.limit = 20;
		grid.rqo.sqo.offset = 0;
		await grid.refresh();
		await grid.paginator.get_total();
		return grid;
	};

	it('the recursive badge names its term and asks for the branch: page, next page and total alike', async () => {
		const { asked, pages } = serve_indexations();
		const { recursive } = await indexed_term(7400);
		await open_list(recursive);
		// the terms are never read by the client, whatever the size of the branch
		assert.deepEqual(
			asked.filter((body) => body.action === 'read'),
			[],
		);
		const counts = asked.filter((body) => body.action === 'count');
		assert.isAtLeast(counts.length, 1);
		for (const body of [...pages(), ...counts]) {
			assert.deepEqual(body.sqo.filter_by_locators, [{ section_tipo, section_id: 7400 }]);
			assert.isTrue(body.sqo.children_recursive);
			assert.equal(body.source.section_id, 7400);
			assert.equal(body.source.tipo, 'test25');
		}
	});

	it('both badges: turning the pages reaches every row once, records pointing twice included', async () => {
		const { pointers, pages } = serve_indexations();
		const { direct, recursive } = await indexed_term(7410);
		for (const button of [direct, recursive]) {
			const grid = await open_list(button);
			assert.equal(grid.paginator.total, 65);
			assert.deepEqual(
				await turn_pages(grid, pages),
				pointers.map((el) => el.row),
			);
		}
		assert.notProperty(pages()[0].sqo, 'children_recursive');
	});

	it('a section unchecked, then the pages: every row of the sections kept', async () => {
		const { pointers, pages } = serve_indexations();
		const { direct } = await indexed_term(7420);
		const grid = await open_list(direct);
		const before = pages().length;
		const box = [...grid.node.querySelectorAll('input[name=checkbox_active]')].find(
			(el) => el.key === 'test6813',
		);
		box.click();
		await wait_for(() => pages().length > before, 'the filtered page');
		await wait_for(() => grid.status === 'rendered', 'the filtered list');
		await grid.paginator.get_total();
		assert.equal(grid.paginator.total, 60);
		assert.deepEqual(
			await turn_pages(grid, pages),
			pointers.filter((el) => el.section === 'test3').map((el) => el.row),
		);
	});
});

// @license-end
