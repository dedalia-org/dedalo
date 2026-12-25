// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_AREA_THESAURUS_NAVIGATE
 * The gate for the thesaurus / ontology area's navigate(): the one door every
 * search and every "Show all" goes through.
 *
 * WHAT IT PINS, and each is a defect that shipped (the ontology search "gets
 * stuck until the page is reloaded"):
 *
 *  - ONE FAILED SEARCH DOES NOT KILL THE NEXT. refresh() refuses an instance whose
 *    status is not 'rendered'. A refused read left 'initialized', a throw in build
 *    'building', a throw in the tree render 'rendering' — so every later search was
 *    silently ignored. navigate must always hand back a 'rendered' area.
 *  - AN OVERLAPPING NAVIGATION IS NOT DROPPED. "Show all" during a search hit the
 *    same status gate and vanished. Navigations run one after another, in order.
 *
 * Backend-free: the instance is built on the REAL prototype with refresh stubbed,
 * so gutting navigate fails this file instead of a mock agreeing with itself.
 *
 * ALSO the root-term render guard (render_root_term,
 * WC-2026-12-07-thesaurus-root-terms-record-scoped): a root the server will not
 * open (get_node_data answers data:null, so build rejects) must not leave a stuck
 * 'Loading' placeholder nor an unhandled rejection. The REAL render_root_term
 * runs; only ts_object.get_instance (the server hop) is stubbed, restored after.
 */

// imports
import { area_thesaurus } from '../../../core/area_thesaurus/js/area_thesaurus.js';
import { render_root_term } from '../../../core/area_thesaurus/js/render_area_thesaurus.js';
import { ts_object } from '../../../core/ts_object/js/ts_object.js';

// make_area — an area reduced to what navigate reads
const make_area = (refresh) => {
	const self = Object.create(area_thesaurus.prototype);

	self.status = 'rendered';
	self.node = { content_data: document.createElement('div') };
	self.refresh = refresh;

	return self;
};

describe('AREA_THESAURUS NAVIGATE (search / show all door)', function () {
	for (const failed_status of ['initialized', 'building', 'rendering']) {
		it(`a navigation that ends '${failed_status}' leaves the area 'rendered'`, async function () {
			const area = make_area(async function () {
				this.status = failed_status;
				if (failed_status !== 'initialized') {
					throw new Error('injected failure');
				}
				return false;
			});

			const result = await area.navigate({});

			assert.strictEqual(result, true, 'navigate resolves, never rejects');
			assert.strictEqual(area.status, 'rendered', 'the next refresh() is not refused');
			assert.isFalse(area.node.content_data.classList.contains('loading'), 'loading is removed');
		});
	}

	it('an area that ended leaves no Ctrl+S listener on the page; a rebuild keeps it', async function () {
		let pressed = 0;
		const area = new area_thesaurus();
		area.id = 'zz_area_keydown';
		area.status = 'rendered';
		area.ar_instances = [];
		area.events_tokens = [];
		// as the list render leaves it
		area.keydown_handler = () => pressed++;
		document.addEventListener('keydown', area.keydown_handler);
		const press = () =>
			document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));

		await area.destroy(false, true, false);
		press();
		assert.strictEqual(pressed, 1, 'the area is still on screen');

		await area.destroy(true, true, false);
		press();
		assert.strictEqual(pressed, 1, 'the area is gone');
	});

	it('the search after a failed one runs', async function () {
		let calls = 0;
		const area = make_area(async function () {
			calls++;
			if (calls === 1) {
				this.status = 'building';
				throw new Error('injected failure');
			}
		});

		await area.navigate({});
		await area.navigate({});

		assert.strictEqual(calls, 2);
		assert.strictEqual(area.status, 'rendered');
	});

	it('an overlapping navigation is queued, not dropped, and runs in order', async function () {
		const order = [];
		let running = 0;
		const area = make_area(async function () {
			running++;
			assert.strictEqual(running, 1, 'never two refreshes at once');
			await new Promise((resolve) => setTimeout(resolve, 10));
			running--;
		});

		await Promise.all([
			area.navigate({ callback: () => order.push('search') }),
			area.navigate({ callback: () => order.push('show_all') }),
		]);

		assert.deepEqual(order, ['search', 'show_all']);
	});

	it('a destroyed area is not revived', async function () {
		const area = make_area(async function () {
			this.status = 'destroyed';
		});

		await area.navigate({});

		assert.strictEqual(area.status, 'destroyed');
	});
});

describe('AREA_THESAURUS RENDER_ROOT_TERM (a root the server will not open)', function () {
	// run_root_term — the REAL render_root_term with the server hop stubbed;
	// resolves once its ready promise settles (a rejection here = unhandled)
	const run_root_term = async (get_instance) => {
		const original_get_instance = ts_object.get_instance;
		const original_warn = console.warn;
		const warnings = [];
		ts_object.get_instance = get_instance;
		console.warn = (...args) => warnings.push(args);
		try {
			const self = {
				thesaurus_view_mode: 'default',
				model: 'area_thesaurus',
				context: {},
				root_terms_ready: [],
				ar_instances: [],
			};
			const container = document.createElement('div');
			const placeholder = render_root_term({
				self,
				root_term: { section_tipo: 'test3', section_id: 1 },
				hierarchy_sections_item: { children_tipo: 'test71' },
			});
			container.appendChild(placeholder);
			assert.strictEqual(self.root_terms_ready.length, 1, 'one ready promise registered');
			// fulfilled, never rejected: an await of a rejected promise throws here
			await self.root_terms_ready[0];
			await new Promise((resolve) => requestAnimationFrame(resolve));
			return { container, placeholder, warnings };
		} finally {
			ts_object.get_instance = original_get_instance;
			console.warn = original_warn;
		}
	};

	for (const [label, get_instance] of [
		[
			'build rejects (get_node_data answered data:null)',
			async () => ({
				build: async () => {
					throw new Error('API response did not contain a valid result');
				},
				render: async () => document.createElement('div'),
			}),
		],
		[
			'get_instance itself rejects',
			async () => {
				throw new Error('injected failure');
			},
		],
	]) {
		it(`${label}: placeholder removed and emptied, rejection handled, warned`, async function () {
			const { container, placeholder, warnings } = await run_root_term(get_instance);

			assert.isFalse(container.contains(placeholder), 'the Loading placeholder is removed');
			assert.strictEqual(placeholder.childElementCount, 0, 'no stale Loading if attached later');
			assert.strictEqual(warnings.length, 1, 'the refusal is reported, not swallowed');
			assert.include(String(warnings[0][0]), 'test3/1');
		});
	}

	it('control: an opened root replaces its placeholder with the node', async function () {
		const node = document.createElement('div');
		const { container, placeholder, warnings } = await run_root_term(async () => ({
			build: async () => {},
			render: async () => node,
		}));

		assert.isFalse(container.contains(placeholder));
		assert.strictEqual(container.firstChild, node, 'the rendered node takes its place');
		assert.strictEqual(warnings.length, 0);
	});
});

// @license-end
