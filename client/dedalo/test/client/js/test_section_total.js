// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, beforeEach, afterEach */
/*eslint no-undef: "error"*/

import { ApiError } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { dd_grid } from '../../../core/dd_grid/js/dd_grid.js';
import { paginator } from '../../../core/paginator/js/paginator.js';
import { search } from '../../../core/search/js/search.js';
import { render_common_section } from '../../../core/section/js/render_common_section.js';
import { section } from '../../../core/section/js/section.js';

/**
 * TEST_SECTION_TOTAL
 * section.get_total shares its pending count ONLY for the same query.
 *
 * A new search resets self.total while the previous filter's count can still be
 * in flight (a slow count: Activity, Time Machine). Reusing that promise, or
 * letting it land late, would paint the OLD filter's total under the new rows. Drives the shipped section.prototype.get_total; backend-free
 * (data_manager.request patched, each count resolved by hand).
 */

const make_section = () => {
	const instance = Object.create(section.prototype);
	Object.assign(instance, {
		id: 'section_total_test3',
		model: 'section',
		tipo: 'test3',
		section_tipo: 'test3',
		mode: 'list',
		lang: 'lg-eng',
		total: null,
		_total_promise: null,
		rqo: { sqo: { section_tipo: ['test3'], limit: 10, offset: 0, filter: null } },
	});
	return instance;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

const make_paginator = (caller, mode = 'edit') => {
	const strip = new paginator();
	Object.assign(caller, { data: { entries: Array(10).fill({}) }, paginator: strip });
	strip.init({ caller, mode, show_interface: { show_all: true } });
	strip.status = 'built';
	return strip;
};

describe(`SECTION TOTAL`, function () {
	let original_request = null;
	let pending = []; // one {body, resolve(total)} per count sent

	beforeEach(() => {
		original_request = data_manager.request;
		pending = [];
		data_manager.request = (options) =>
			new Promise((resolve) => {
				pending.push({
					body: options.body,
					resolve: (total) => resolve({ ok: true, data: { total } }),
					// the transport's failure shape: ONE ApiError (data_manager.request)
					refuse: () =>
						resolve({
							ok: false,
							error: new ApiError({ code: 'db.statement_timeout', message: 'count timed out' }),
						}),
				});
			});
	});
	afterEach(() => {
		data_manager.request = original_request;
	});

	it(`two calls for the same query send ONE count and share it`, async () => {
		const s = make_section();
		const a = s.get_total();
		const b = s.get_total();
		assert.equal(pending.length, 1, 'one count request');
		pending[0].resolve(47);
		assert.equal(await a, 47);
		assert.equal(await b, 47);
		assert.equal(s.total, 47, 'cached');
		assert.equal(await s.get_total(), 47);
		assert.equal(pending.length, 1, 'the cached total sends nothing');
	});

	it(`a new search while the old count is in flight gets its OWN count, and the late old one is dropped`, async () => {
		const s = make_section();
		const old_count = s.get_total();

		// a new search (search.js): total reset, filter changed, rows re-read
		s.invalidate_total();
		s.rqo.sqo.filter = { $and: [{ q: 'x' }] };
		const new_count = s.get_total();

		assert.equal(pending.length, 2, 'the new filter is counted, not joined to the old count');
		assert.deepEqual(pending[1].body.sqo.filter, s.rqo.sqo.filter);

		pending[1].resolve(3);
		assert.equal(await new_count, 3);
		pending[0].resolve(47); // the old filter's count lands last
		await old_count;

		assert.equal(s.total, 3, 'the superseded count does not overwrite the current total');
		assert.equal(await s.get_total(), 3);
	});

	it(`a REFUSED count is not shared afterwards: the next call counts again (RCY-299)`, async () => {
		const s = make_section();
		const refused = s.get_total();
		assert.equal(pending.length, 1);
		pending[0].refuse();
		assert.strictEqual(await refused, null, 'a refused count is unknown');
		assert.equal(s._total_promise, null, 'the failed promise is released');

		const retry = s.get_total();
		assert.equal(pending.length, 2, 'the same query is counted again, not answered by the failure');
		pending[1].resolve(12);
		assert.equal(await retry, 12);
		assert.equal(s.total, 12);
	});

	// RCZ-242: a delete leaves the query as it was, so the count sent BEFORE it was shared
	// with the refreshed list and cached as its total.
	it(`a count in course when the records change is dropped, by the section and by its paginator`, async () => {
		const s = make_section();
		const strip = make_paginator(s);
		const before = s.get_total();
		const shown = strip.get_total();
		assert.equal(pending.length, 1);

		s.invalidate_total(); // what every delete, preset and search does
		const after = s.get_total();
		assert.equal(pending.length, 2, 'counted again');
		pending[1].resolve(46);
		assert.equal(await after, 46);
		pending[0].resolve(47); // the count from before the delete lands last
		await before;

		assert.equal(s.total, 46);
		assert.equal(await shown, 46, 'the paginator waiting on the old count gets the new one');
		assert.equal(strip.total, 46);
		assert.equal(await s.get_total(), 46);
		assert.equal(pending.length, 2);
	});

	// the doors themselves: each forgets the total and the count in course
	const recounts = async (s, strip, door) => {
		const before = s.get_total();
		strip.get_total();
		assert.equal(pending.length, 1);
		await door();
		assert.isNull(s.total);
		const after = s.get_total();
		assert.equal(pending.length, 2, 'counted again, not joined to the old count');
		pending[1].resolve(46);
		assert.equal(await after, 46);
		pending[0].resolve(47);
		await before;
		assert.equal(s.total, 46);
	};

	it('door: "Show all" in the search panel', async () => {
		const s = make_section();
		// the query "Show all" writes: the same one, so only the door tells the counts apart
		Object.assign(s.rqo.sqo, {
			filter: { $and: [] },
			order: [],
			filter_by_locators: null,
			children_recursive: false,
		});
		s.request_config_object = { sqo: {} };
		let navigated = 0;
		s.navigate = async ({ callback }) => {
			navigated++;
			await callback(); // where the search writes its query, as section.navigate runs it
			return true;
		};
		const panel = Object.assign(Object.create(search.prototype), {
			caller: s,
			section_tipo: 'test3',
			target_section_tipo: ['test3'],
			source: {},
			semantic: {},
			limit: 10,
		});
		await recounts(s, make_paginator(s), () => panel.show_all(document.createElement('button')));
		assert.equal(navigated, 1);
	});

	it('door: the delete dialog, for records and for their data', async () => {
		const original_confirm = window.confirm;
		window.confirm = () => true;
		try {
			for (const [button, delete_mode] of [
				['.danger.remove', 'delete_record'],
				['.warning.remove', 'delete_data'],
			]) {
				pending = [];
				const s = make_section();
				const modes = [];
				let refreshed = 0;
				s.total = 47; // the dialog says how many
				s.delete_section = async (options) => {
					modes.push(options.delete_mode);
					return true;
				};
				s.refresh = async () => {
					refreshed++;
				};
				const strip = make_paginator(s);
				await render_common_section.render_delete_record_dialog({
					section: s,
					section_tipo: 'test3',
					sqo: s.rqo.sqo,
				});
				const modal = [...document.querySelectorAll('dd-modal')].at(-1);
				s.invalidate_total();
				await recounts(s, strip, async () => {
					modal.querySelector(`button${button}`).click();
					for (let i = 0; i < 50 && refreshed === 0; i++) await tick();
				});
				assert.deepEqual(modes, [delete_mode]);
				assert.equal(refreshed, 1);
				modal.remove();
			}
		} finally {
			window.confirm = original_confirm;
		}
	});

	// the indexation grid counts by itself (dd_grid.get_total)
	const make_grid = () => {
		const grid = Object.create(dd_grid.prototype);
		grid.rqo = {
			action: 'read',
			sqo: { section_tipo: ['test3', 'test65'], limit: 10, offset: 10 },
		};
		return grid;
	};

	it('dd_grid: a refused count is unknown and is not kept', async () => {
		const grid = make_grid();
		const refused = grid.get_total();
		pending[0].refuse();
		assert.strictEqual(await refused, null);
		const again = grid.get_total();
		assert.equal(pending.length, 2, 'counted again');
		pending[1].resolve(12);
		assert.equal(await again, 12);
		assert.equal(await grid.get_total(), 12);
		assert.equal(pending.length, 2, 'the count is kept');
	});

	it('dd_grid: a section unchecked during the count — the old total is not kept for the new query', async () => {
		const grid = make_grid();
		const old_count = grid.get_total();
		grid.rqo.sqo.section_tipo = ['test3'];
		grid.rqo.sqo.offset = 0;
		const new_count = grid.get_total();
		pending[1].resolve(3);
		assert.equal(await new_count, 3);
		pending[0].resolve(47);
		await old_count;
		assert.equal(await grid.get_total(), 3);
		assert.equal(pending.length, 2);
	});

	it('dd_grid: a page turned during the count keeps it (the same query)', async () => {
		const grid = make_grid();
		const count = grid.get_total();
		grid.rqo.sqo.offset = 20;
		pending[0].resolve(47);
		assert.equal(await count, 47);
		assert.equal(await grid.get_total(), 47);
		assert.equal(pending.length, 1);
	});

	// RCZ-227: the paginator read a refused count as a real total of 0.
	for (const mode of ['edit', 'mini', 'micro']) {
		it(`a REFUSED count never reads as 0 and never traps the list on its page (paginator '${mode}')`, async () => {
			const s = make_section();
			const strip = make_paginator(s, mode);
			const count = async (answer) => {
				const before = pending.length;
				const rendering = strip.render();
				for (let i = 0; i < 100 && pending.length === before; i++) await tick();
				answer(pending[before]);
				const node = await rendering;
				for (let i = 0; i < 100 && /Loading/.test(node.textContent); i++) await tick();
				return node;
			};
			const is_active = (node, name) => {
				const button = node.querySelector(`.paginator_${name}_icon`);
				return button !== null && !button.classList.contains('inactive');
			};

			const unknown = await count((sent) => sent.refuse());
			assert.strictEqual(strip.total, null, 'unknown');
			assert.include(unknown.textContent, '?');
			assert.notMatch(unknown.textContent, /\b0\b/);
			assert.isTrue(is_active(unknown, 'next'), 'a full page may have a next one');
			assert.isFalse(is_active(unknown, 'last'));
			assert.isTrue(strip.has_next_page());

			s.data = { entries: [{}, {}] }; // the last page: fewer rows than the page holds
			assert.isFalse(strip.has_next_page());
			s.data = { entries: Array(10).fill({}) };

			strip.status = 'built';
			const known = await count((sent) => sent.resolve(47));
			assert.equal(strip.total, 47, 'the next render counts again');
			assert.isTrue(is_active(known, 'last'));
			assert.notInclude(known.textContent, '?');
		});
	}
});
