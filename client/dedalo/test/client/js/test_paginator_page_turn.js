// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, beforeEach, afterEach, assert */
/*eslint no-undef: "error"*/

import { event_manager } from '../../../core/common/js/event_manager.js';
import { paginator } from '../../../core/paginator/js/paginator.js';
import {
	hold_column_widths,
	release_column_widths,
} from '../../../core/section/js/view_default_list_section.js';
import { open_css_frame } from './css_fixture_frame.js';

/**
 * TEST_PAGINATOR_PAGE_TURN
 * What a page turn measures for its height FLIP (paginator.paginate →
 * smooth_page_swap): the rows container (`.list_body`) when it has a box, and
 * the caller's own node when it does not.
 *
 * The second case is the inspector's Component history: its `.list_body` is
 * `display: contents` and measures 0, so the old code bailed out of the
 * animation entirely while Latest changes and Relations animated. That made the
 * three panels page differently.
 *
 * A full-page section list does not ease its height: it keeps its column widths
 * (hold_column_widths) and a two-line row floor instead (second describe).
 *
 * Backend-free: a synthetic caller node + a paginator driven through the real
 * paginate() path, with Element.animate recorded instead of played.
 */

describe('PAGINATOR — page-turn height FLIP target', function () {
	this.timeout(10000);

	let caller = null;
	let paginator_instance = null;
	let original_animate = null;
	const animate_calls = [];

	beforeEach(() => {
		animate_calls.length = 0;
		original_animate = Element.prototype.animate;
		Element.prototype.animate = function (...args) {
			animate_calls.push({ node: this, from: args[0]?.[0]?.height, to: args[0]?.[1]?.height });
			return original_animate.apply(this, args);
		};

		const node = document.createElement('div');
		node.style.cssText = 'position:fixed;left:-9999px;top:0;width:100px;';
		document.body.appendChild(node);

		caller = {
			id: 'test_paginator_page_turn_' + Math.random().toString(36).slice(2),
			model: 'section',
			status: 'rendered',
			node,
		};

		paginator_instance = new paginator();
		paginator_instance.init({ caller, mode: 'mini' });
		paginator_instance.status = 'rendered';
		paginator_instance.node = document.createElement('div');
	});

	afterEach(async () => {
		Element.prototype.animate = original_animate;
		await paginator_instance.destroy();
		caller.node.remove();
	});

	// one page turn: paginate from the current height, then deliver the new page
	const turn_page = async (height_node, height_after) => {
		paginator_instance.paginate(10);
		height_node.style.height = height_after;
		event_manager.publish('render_' + caller.id, caller.node);
		await Promise.resolve();
	};

	it('animates the list_body when it has a box (Latest changes)', async () => {
		caller.node.style.height = '40px';
		const list_body = document.createElement('div');
		list_body.className = 'list_body';
		list_body.style.height = '40px';
		caller.node.appendChild(list_body);

		await turn_page(list_body, '90px');

		assert.equal(animate_calls.length, 1, 'the page turn must animate one height change');
		assert.equal(animate_calls[0].node, list_body, 'the rows container is the animated node');
		assert.equal(animate_calls[0].from, '40px');
		assert.equal(animate_calls[0].to, '90px');
	});

	it('falls back to the caller node when list_body is display:contents (Component history)', async () => {
		caller.node.style.height = '40px';
		const list_body = document.createElement('div');
		list_body.className = 'list_body';
		list_body.style.display = 'contents';
		list_body.innerHTML = '<div style="height:40px">row</div>';
		caller.node.appendChild(list_body);

		assert.equal(
			Math.round(list_body.getBoundingClientRect().height),
			0,
			'the premise: a display:contents list_body measures 0',
		);

		await turn_page(caller.node, '90px');

		assert.equal(animate_calls.length, 1, 'the page turn must still animate');
		assert.equal(
			animate_calls[0].node,
			caller.node,
			'the caller node is the animated node when the list_body has no box',
		);
		assert.equal(animate_calls[0].from, '40px');
		assert.equal(animate_calls[0].to, '90px');
	});

	it('ignores a .list_body nested below the caller (an edit section contains the inspector)', async () => {
		caller.node.style.height = '40px';
		const inspector = document.createElement('div');
		inspector.className = 'inspector';
		const nested = document.createElement('div');
		nested.className = 'list_body';
		nested.style.height = '40px';
		inspector.appendChild(nested);
		caller.node.appendChild(inspector);

		await turn_page(caller.node, '90px');

		assert.equal(animate_calls.length, 1, 'the page turn must animate the section, not a panel');
		assert.equal(
			animate_calls[0].node,
			caller.node,
			'a nested list_body belongs to an inspector panel and must not be animated',
		);
	});

	for (const [mode, animations] of [
		['list', 0],
		['edit', 1],
	]) {
		it(`a full-page section in ${mode} mode animates ${animations} height changes`, async () => {
			caller.caller = { model: 'page' };
			caller.mode = mode;
			caller.node.style.height = '40px';

			await turn_page(caller.node, '90px');

			assert.equal(animate_calls.length, animations);
		});
	}
});

describe('PAGINATOR — go-to-page field', function () {
	this.timeout(10000);

	let instance = null;
	let node = null;
	let input = null;
	let pages = null;

	beforeEach(async () => {
		instance = new paginator();
		instance.init({
			caller: {
				id: 'test_go_to_page',
				model: 'section',
				status: 'rendered',
				total: 100,
				get_total: async () => 100,
			},
			mode: 'edit',
		});
		pages = [];
		instance.go_to_page_json = (page) => {
			pages.push(page);
			return page <= 10;
		};
		node = await instance.edit({ render_level: 'full' });
		document.body.appendChild(node);
		input = node.querySelector('.input_go_to_page');
		input.focus();
		// as a user types: fires 'input'
		document.execCommand('insertText', false, '3');
	});

	afterEach(async () => {
		node.remove();
		await instance.destroy();
	});

	const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

	it('goes to the page when the field is left (phone keyboard Done: no Enter)', async () => {
		input.blur();
		await settle();
		assert.deepEqual(pages, [3]);
		assert.equal(input.value, '');
	});

	it('Enter submits every time, and leaving the field does not send it again', async () => {
		const enter = () => input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
		enter();
		enter(); // retry after a refused page turn
		input.blur();
		await settle();
		assert.deepEqual(pages, [3, 3]);
	});

	it('marks a page that does not exist', () => {
		document.execCommand('insertText', false, '3');
		input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
		assert.deepEqual(pages, [33]);
		assert.isTrue(input.classList.contains('invalid'));
	});

	it('a press on any other control discards the number', async () => {
		document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
		input.blur();
		await settle();
		assert.deepEqual(pages, []);
	});

	it('an arrow pressed with a number typed wins: the number is dropped', async () => {
		node
			.querySelector('.paginator_next_icon')
			.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
		input.blur();
		await settle();
		assert.deepEqual(pages, []);
	});

	it('a redraw that removes the field does not turn the page', async () => {
		input.remove();
		await settle();
		assert.deepEqual(pages, []);
	});
});

describe('SECTION LIST — stable geometry across a page turn', function () {
	this.timeout(20000);

	const ID_TRACK = 'minmax(auto, var(--column_id_width))';
	let desktop = null;
	let phone = null;

	before(async () => {
		desktop = await open_css_frame(1400, 'fixture');
		phone = await open_css_frame(390, 'fixture');
	});

	after(() => {
		desktop?.frame.remove();
		phone?.frame.remove();
	});

	// one row per text pair; the content sizes the `auto` columns
	const make_rows = (list_body, rows) => {
		const doc = list_body.ownerDocument;
		const content_data = list_body.firstElementChild;
		content_data.replaceChildren(
			...rows.map((texts) => {
				const row = doc.createElement('div');
				row.className = 'section_record list';
				for (const text of ['1', ...texts]) {
					const column = doc.createElement('div');
					column.className = 'column';
					column.innerHTML = `<div class="wrapper_component"><span>${text}</span></div>`;
					row.appendChild(column);
				}
				return row;
			}),
		);
	};

	const make_list = (frame, rows, content_track = 'auto') => {
		const wrapper = frame.doc.createElement('section');
		wrapper.className = 'wrapper_section section list';
		wrapper.innerHTML =
			'<div class="list_body layout_table"><div class="content_data list section"></div></div>';
		const list_body = wrapper.firstElementChild;
		const style = frame.doc.createElement('style');
		style.textContent = `.list_body { grid-template-columns: ${ID_TRACK} ${content_track} 1fr; }`;
		wrapper.prepend(style);
		make_rows(list_body, rows);
		frame.container.replaceChildren(wrapper);
		return list_body;
	};

	const tracks = (list_body) =>
		getComputedStyle(list_body)
			.gridTemplateColumns.split(' ')
			.map((track) => Math.round(Number.parseFloat(track)));

	// a page turn as section.navigate drives it: held on the old rows, then on the new
	const turn_rows = (list_body, rows) => {
		hold_column_widths(list_body);
		make_rows(list_body, rows);
		hold_column_widths(list_body);
	};

	it('keeps the widths for narrower rows, and measures again once released', () => {
		const long = [['a rather long value in this cell', 'b']];
		const list_body = make_list(desktop, [['x', 'b']]);
		const natural = tracks(list_body);
		make_rows(list_body, long);
		const page_1 = tracks(list_body);
		assert.isAbove(page_1[1] - natural[1], 50, 'the premise: the rows move the columns');

		turn_rows(list_body, [['x', 'b']]);
		// 1px: held widths are rounded up
		tracks(list_body).forEach((track, i) => {
			assert.closeTo(track, page_1[i], 1, `column ${i} stays put across the page turn`);
		});

		release_column_widths(list_body);
		assert.deepEqual(tracks(list_body), natural);
	});

	for (const declared of ['auto', 'minmax(2rem, auto)']) {
		it(`a held ${declared} column fits a wider page: no extra text line`, () => {
			const list_body = make_list(desktop, [['iiii iiii', 'b']], declared);
			const width = () => tracks(list_body)[1];
			const narrow = width();
			// same length, wider letters in any font (digits are equally wide in many)
			turn_rows(list_body, [['mmmm mmmm', 'b']]);
			const held = width();
			release_column_widths(list_body);
			assert.isAbove(width(), narrow, 'the premise: the new page needs more');
			assert.closeTo(held, width(), 1);
			assert.isAtLeast(held, width());
		});
	}

	it('columns that compete for the space never wrap a text that fits', () => {
		// page 1 gives the space to one column, page 2 needs it in the other
		const text = 'eighteen short words '.repeat(6);
		const list_body = make_list(desktop, [['W'.repeat(80), 'b']], '1fr');
		turn_rows(list_body, [['x', text]]);
		const height = () => list_body.querySelectorAll('.column span')[2].offsetHeight;
		const held = height();
		release_column_widths(list_body);
		assert.equal(held, height());
	});

	it('a held column grows for a word that cannot fit', () => {
		const list_body = make_list(desktop, [['x', 'b']]);
		turn_rows(list_body, [['x', 'W'.repeat(40)]]);
		const column = list_body.querySelectorAll('.column')[2];
		assert.isAtMost(column.scrollWidth, column.clientWidth);
	});

	it('releases the widths when the window changes width, not height', () => {
		const list_body = document.createElement('div');
		list_body.className = 'list_body layout_table';
		list_body.style.display = 'grid';
		document.body.appendChild(list_body);
		hold_column_widths(list_body);
		window.dispatchEvent(new Event('resize')); // a new height only
		const held = list_body.style.gridTemplateColumns;
		list_body.held_window_width -= 1;
		window.dispatchEvent(new Event('resize'));
		const released = list_body.style.gridTemplateColumns;
		list_body.remove();
		assert.notEqual(held, '');
		assert.equal(released, '');
	});

	it('holds nothing on a phone (cards have no shared columns)', () => {
		const list_body = make_list(phone, [['x', 'b']]);
		hold_column_widths(list_body);
		assert.equal(list_body.style.gridTemplateColumns, '');
	});

	it('one-line and two-line rows have the same height', () => {
		const list_body = make_list(desktop, [
			['x', 'b'],
			['x<br>y', 'b'],
		]);
		const [one, two] = Array.from(list_body.querySelectorAll('.section_record'), (row) =>
			Math.round(row.getBoundingClientRect().height),
		);
		assert.equal(one, two);
	});

	it('locks the pointer at once and defers the dim', () => {
		const list_body = make_list(desktop, [['x', 'b']]);
		list_body.classList.add('loading');
		const style = getComputedStyle(list_body);
		assert.equal(style.pointerEvents, 'none');
		assert.equal(style.opacity, '1');
		assert.equal(style.animationName, 'list_loading_dim');
		assert.equal(style.animationDelay, '0.35s');
	});
});

// @license-end
