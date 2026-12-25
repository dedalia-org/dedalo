// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, get_label, page_globals */
/*eslint no-undef: "error"*/

import { data_manager } from '../../../core/common/js/data_manager.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
import {
	get_all_instances,
	get_instance,
	get_instance_by_id,
} from '../../../core/common/js/instances.js';
import { ui } from '../../../core/common/js/ui.js';
import { render_filter } from '../../../core/search/js/render_search.js';
import {
	apply_semantic_from_preset,
	build_pinned_chip,
	build_semantic_quick_input,
} from '../../../core/search/js/render_semantic.js';
import { search } from '../../../core/search/js/search.js';
import {
	get_editing_preset_json_filter,
	load_default_preset,
	load_search_preset,
	save_preset,
	save_temp_preset,
} from '../../../core/search/js/search_user_presets.js';
import { select_preset } from '../../../core/section/js/view_search_user_presets.js';
import { lang, section_id, section_tipo } from './elements.js';

/**
 * TEST_SEARCH_TEARDOWN
 * Removing a search filter node tears down every instance in its subtree
 * (P2-2 / CLI-19).
 *
 * The filter panel's GROUP close button removed the model node and the DOM node
 * and nothing else, while the ROW close button also spliced and destroyed. So a
 * removed group left every component instance inside it in the global registry
 * with its subscriptions alive, and `search.reset` then refreshed the orphans.
 *
 * `remove_model_node` is now THE teardown door: it walks the removed subtree,
 * splices each bound instance from `ar_instances` and destroys it. This suite
 * BUILDS the situation on the generic `test` TLD (real component instances on
 * the test3 playground, each holding a live subscription) and measures the
 * registry and the event table before and after — the audit's own repro.
 *
 * And `reset()` must REJECT, never hang, when an instance's refresh throws:
 * the old `new Promise(async …)` executor swallowed the throw and left
 * Promise.all waiting forever.
 */

describe('SEARCH_TEARDOWN', function () {
	this.timeout(30000);

	// make_search — a bare search controller with the model machinery only
	// (no caller, no DOM): the door under test needs `ar_instances` and the
	// node counter, nothing from init()
	const make_search = () => {
		const self = new search();
		self.id = `search_teardown_${Date.now()}`;
		self.ar_instances = [];
		self.model_node_counter = 0;
		self.events_tokens = [];
		return self;
	};

	// make_component — a REAL registered instance with one live subscription
	const make_component = async (suffix) => {
		const instance = await get_instance({
			model: 'component_input_text',
			tipo: 'test52',
			section_tipo: section_tipo,
			section_id: section_id,
			mode: 'search',
			lang: lang,
			id_variant: `search_teardown_${suffix}_${Date.now()}`,
		});
		// the kind of subscription a rendered filter row holds
		instance.events_tokens.push(event_manager.subscribe(`render_${instance.id}`, () => {}));
		return instance;
	};

	describe('remove_model_node tears down the whole subtree', () => {
		it('a group with two rows: instances and events return to baseline', async () => {
			const baseline_instances = get_all_instances().length;
			const baseline_events = event_manager.get_events().length;

			const self = make_search();
			const root = self.create_group_model_node('$and', null, null);
			const group = self.create_group_model_node('$or', root, null);

			const a = await make_component('a');
			const b = await make_component('b');
			self.ar_instances.push(a, b);
			self.create_component_model_node({ instance: a, parent_node: group });
			self.create_component_model_node({ instance: b, parent_node: group });

			// the situation is built: two more instances, two more events
			assert.equal(
				get_all_instances().length,
				baseline_instances + 2,
				'precondition: both registered',
			);
			// each instance subscribes its own init events plus the one added above
			assert.isAtLeast(
				event_manager.get_events().length,
				baseline_events + 2,
				'precondition: both subscribed',
			);
			assert.equal(self.ar_instances.length, 2);

			try {
				// the group close button's model call
				const removed = self.remove_model_node(group);
				assert.equal(removed, true);
				assert.equal(root.children.length, 0, 'the group left the model');

				// destroy is async inside the walk: let it settle
				await new Promise((resolve) => setTimeout(resolve, 50));

				assert.equal(self.ar_instances.length, 0, 'ar_instances no longer lists the orphans');
				assert.equal(get_instance_by_id(a.id), null, 'row a left the registry');
				assert.equal(get_instance_by_id(b.id), null, 'row b left the registry');
				assert.equal(get_all_instances().length, baseline_instances, 'registry back to baseline');
				assert.equal(
					event_manager.get_events().length,
					baseline_events,
					'event table back to baseline',
				);
			} finally {
				// safety net: never leave orphans for the next suite
				for (const instance of [a, b]) {
					if (get_instance_by_id(instance.id)) {
						await instance.destroy(true, true, true);
					}
				}
			}
		});

		it('a nested group is walked too', async () => {
			const baseline_instances = get_all_instances().length;

			const self = make_search();
			const root = self.create_group_model_node('$and', null, null);
			const outer = self.create_group_model_node('$or', root, null);
			const inner = self.create_group_model_node('$and', outer, null);

			const deep = await make_component('deep');
			self.ar_instances.push(deep);
			self.create_component_model_node({ instance: deep, parent_node: inner });

			try {
				self.remove_model_node(outer);
				await new Promise((resolve) => setTimeout(resolve, 50));
				assert.equal(
					get_instance_by_id(deep.id),
					null,
					'the instance two levels down was destroyed',
				);
				assert.equal(get_all_instances().length, baseline_instances);
				assert.equal(self.ar_instances.length, 0);
			} finally {
				if (get_instance_by_id(deep.id)) {
					await deep.destroy(true, true, true);
				}
			}
		});

		it('the row close path is idempotent: a second splice/destroy finds nothing', async () => {
			const self = make_search();
			const root = self.create_group_model_node('$and', null, null);
			const row = await make_component('row');
			self.ar_instances.push(row);
			const node = self.create_component_model_node({ instance: row, parent_node: root });

			try {
				self.remove_model_node(node);
				await new Promise((resolve) => setTimeout(resolve, 30));
				// what render_search's row handler does next
				const index = self.ar_instances.findIndex((instance) => instance.id === row.id);
				assert.equal(index, -1, 'the door already spliced it');
				assert.equal(get_instance_by_id(row.id), null);
				// a second destroy on the same instance is the base class's no-op
				const again = await row.destroy(true);
				assert.deepEqual(again, {}, 'double-destroy protection');
			} finally {
				if (get_instance_by_id(row.id)) {
					await row.destroy(true, true, true);
				}
			}
		});

		it('a detached node (no parent) is refused without touching anything', async () => {
			const self = make_search();
			const lone = await make_component('lone');
			self.ar_instances.push(lone);
			const node = self.create_component_model_node({ instance: lone, parent_node: null });
			try {
				assert.equal(self.remove_model_node(node), false);
				assert.notEqual(get_instance_by_id(lone.id), null, 'nothing destroyed');
				assert.equal(self.ar_instances.length, 1);
			} finally {
				await lone.destroy(true, true, true);
			}
		});
	}); //end describe remove_model_node

	describe('a stale preset leaf never blocks the panel (TODO-014)', () => {
		it('nonexistent tipo + wrong stored model: placeholders, the good leaf renders, the filter drops them, one repair save; a transient failure keeps its condition', async () => {
			const baseline_instances = get_all_instances().length;

			const self = make_search();
			const root = self.create_group_model_node('$and', null, null);
			self.filter_model = root;
			const leaf = (component_tipo, model) =>
				JSON.stringify([
					{ section_tipo: section_tipo, component_tipo, model, name: component_tipo },
				]);
			// spy the change path: the temp-preset repair save. Snapshot what the save
			// would serialize AT CALL TIME (proves the
			// pending-leaf counter: a premature save would miss the in-flight good leaf)
			const calls = [];
			self.update_state = async (options) => {
				const { filter } = self.parse_dom_to_json_filter({ mode: 'default' });
				calls.push({
					state: options.state,
					paths: filter.$and.map((item) => JSON.stringify(item.path)),
				});
			};
			// the good leaf settles last; a transient failure (timeout/5xx) is not stale
			const transient = leaf('test53', 'component_input_text');
			const original_get_component_instance = self.get_component_instance;
			self.get_component_instance = async function (options) {
				if (JSON.stringify(options.path) === transient) {
					throw Object.assign(new Error('timeout'), { code: 'client.timeout' });
				}
				const result = await original_get_component_instance.call(this, options);
				if (options.component_tipo === 'test52' && options.model === 'component_input_text') {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				return result;
			};

			const parent_div = document.createElement('div');
			parent_div.__node = root;
			document.body.appendChild(parent_div);

			const good = leaf('test52', 'component_input_text');

			try {
				// concurrent, as build_dom_group fires them
				const results = await Promise.all([
					// (a) a tipo the ontology does not hold: the server answers request.invalid_tipo
					self.build_search_component({
						parent_div,
						path_plain: leaf('test999999', 'component_input_text'),
						section_id: 'search_1',
					}),
					// (b) a real tipo stored with another model: context.model answers component_input_text
					self.build_search_component({
						parent_div,
						path_plain: leaf('test52', 'component_number'),
						section_id: 'search_1',
					}),
					self.build_search_component({ parent_div, path_plain: good, section_id: 'search_1' }),
					// (c) a transient failure: placeholder, but the condition is KEPT
					self.build_search_component({
						parent_div,
						path_plain: transient,
						section_id: 'search_1',
						entries: [{ value: 'kept' }],
						q_operator: '=',
					}),
				]);
				assert.deepEqual(results, [true, true, true, true], 'nothing throws, every row resolves');

				const rows = [...parent_div.querySelectorAll(':scope > .search_component')];
				assert.equal(rows.length, 4, 'every row keeps its place');
				assert.ok(rows[0].querySelector('.invalid_component'), '(a) placeholder');
				assert.ok(rows[1].querySelector('.invalid_component'), '(b) placeholder');
				assert.equal(rows[2].querySelector('.invalid_component'), null, 'the good leaf renders');
				assert.ok(rows[3].querySelector('.invalid_component'), '(c) placeholder');

				for (const save_arguments of [undefined, 'false']) {
					const { filter } = self.parse_dom_to_json_filter({ mode: 'default', save_arguments });
					assert.deepEqual(
						filter.$and.map((item) => JSON.stringify(item.path)),
						[good, transient],
						`the stale leaves are dropped, the transient one kept (save_arguments ${save_arguments})`,
					);
				}
				const { filter: kept_filter } = self.parse_dom_to_json_filter({ mode: 'default' });
				assert.deepEqual(
					kept_filter.$and[1].q,
					[{ value: 'kept', id: 1 }],
					'(c) its stored q survives',
				);
				assert.equal(kept_filter.$and[1].q_operator, '=', '(c) its stored q_operator survives');
				assert.deepEqual(
					calls,
					[{ state: 'changed', paths: [good, transient] }],
					'one repair save, after the slow good leaf settled (it is in the saved filter)',
				);
				assert.equal(self.ar_instances.length, 1, 'only the good leaf is held');

				// the placeholder's close button only removes its row
				rows[0].querySelector('.button.close').click();
				assert.equal(parent_div.querySelectorAll(':scope > .search_component').length, 3);
			} finally {
				for (const instance of self.ar_instances) {
					await instance.destroy(true, true, true);
				}
				parent_div.remove();
			}
			assert.equal(get_all_instances().length, baseline_instances, 'no discarded instance leaked');
		});
	}); //end describe stale preset leaf

	describe('reset never hangs', () => {
		it('a throwing refresh REJECTS reset (no async Promise executor)', async () => {
			const self = make_search();
			// a fake filter row whose refresh throws
			self.ar_instances.push({
				id: 'throwing_row',
				data: { entries: ['x'] },
				refresh: async () => {
					throw new Error('refresh exploded');
				},
			});

			const outcome = await Promise.race([
				self.reset().then(
					() => 'resolved',
					(error) => `rejected:${error.message}`,
				),
				new Promise((resolve) => setTimeout(() => resolve('hung'), 2000)),
			]);
			assert.equal(
				outcome,
				'rejected:refresh exploded',
				'the throw must surface as a rejection, not a hang',
			);
		});
	}); //end describe reset

	describe('a search box left blank', () => {
		const serialized = (entries, q_operator = null) => {
			const leaf = {
				id: 'leaf',
				node_type: 'component',
				path: [{ section_tipo, component_tipo: 'test52' }],
				instance: { data: { entries, q_operator } },
			};
			return make_search().serialize_filter_model({ children: [leaf] }, true, 'search').$and;
		};

		it('before a filled one does not drop the condition', () => {
			const [condition] = serialized([null, 'isis']);
			assert.equal(condition?.q?.[1]?.value, 'isis', 'the filled box is sent');
			assert.equal(
				serialized([null, 'isis'], '==')[0].q[1].value,
				'isis',
				'beside an operator too',
			);
		});

		it('alone sends nothing, or the operator by itself', () => {
			assert.equal(serialized([null, null]).length, 0, 'no condition');
			assert.equal(serialized([null], '*')[0].q, 'only_operator', 'the operator alone');
		});
	}); //end describe blank search box

	// ── what a search sends, and what a refused one leaves ───────────────────
	// The caller is a stand-in with the state update_caller reads and writes; the
	// search, its model and its presets are the real ones.
	const make_caller = (sqo = {}, overrides = {}) => ({
		model: 'section',
		mode: 'list',
		rqo: { source: {}, sqo: { section_tipo: [section_tipo], ...sqo } },
		request_config_object: { sqo: {} },
		total: 3,
		// accepts: what section.navigate does, the callback and then the refresh
		async navigate(options) {
			await options.callback();
			return true;
		},
		...overrides,
	});
	const make_bound_search = (caller) => {
		const self = make_search();
		Object.assign(self, {
			caller,
			source: caller.rqo.source,
			section_tipo,
			target_section_tipo: [section_tipo],
			limit: 10, // what init sets while the caller has no page size yet
			json_filter: { $and: [] },
			semantic: { q: '', group: null, pinned: false },
			filter_model: null,
		});
		return self;
	};
	const leaf_model = (instance) => ({
		id: 'leaf',
		node_type: 'component',
		path: [{ section_tipo, component_tipo: 'test52' }],
		instance,
	});
	const root_of = (...children) => ({ node_type: 'group', operator: '$and', children });
	const active_filter = { $and: [{ q: [{ value: 'isis', id: 1 }], path: [] }] };

	describe('a search whose panel was never opened', () => {
		it('keeps the filter the list shows and its page size (RDA-1070, RDA-1361)', async () => {
			const caller = make_caller({ filter: active_filter, limit: 50, children_recursive: true });
			const self = make_bound_search(caller);
			await self.exec_search();
			assert.deepEqual(caller.rqo.sqo.filter, active_filter, 'composed with the active filter');
			assert.strictEqual(caller.rqo.sqo.children_recursive, true);
			assert.strictEqual(caller.rqo.sqo.limit, 50, 'the page size of the list');
			assert.strictEqual(caller.request_config_object.sqo.limit, 50);
		});

		it('never puts the filter of the list into a preset; the restored one is unwrapped', () => {
			const caller = make_caller({ filter: active_filter });
			const self = make_bound_search(caller);
			self.json_filter = {
				id: 4,
				value: { $and: [{ q: 'stored', path: [] }], semantic: { q: 'old' } },
			};
			const { filter } = self.parse_dom_to_json_filter({ mode: 'default' });
			assert.deepEqual(filter, { $and: [{ q: 'stored', path: [] }] });
		});

		it('Show all keeps the page size; Max, once changed, wins once', async () => {
			const caller = make_caller({ filter: active_filter, limit: 50 });
			const self = make_bound_search(caller);
			const button = document.createElement('button');
			await self.show_all(button);
			assert.strictEqual(caller.rqo.sqo.limit, 50);
			assert.deepEqual(caller.rqo.sqo.filter, { $and: [] });

			self.limit = 25;
			self.limit_changed = true;
			await self.show_all(button);
			assert.strictEqual(caller.rqo.sqo.limit, 25, 'Max');

			caller.rqo.sqo.limit = 100; // the paginator, afterwards
			await self.show_all(button);
			assert.strictEqual(caller.rqo.sqo.limit, 100, 'the newer page size');
		});

		it('the Max stored from an area panel is applied after a reload; a section applies its own', async () => {
			const original_read = data_manager.get_local_db_data;
			const original_request = data_manager.request;
			data_manager.get_local_db_data = async (_id, table) =>
				table === 'pagination' ? { value: { limit: 100 } } : undefined;
			data_manager.request = async () => ({ ok: true, data: { context: [], data: [] } });
			try {
				for (const [model, expected] of [
					['area_thesaurus', 100],
					['section', 30],
				]) {
					const caller = make_caller({ limit: 30 }, { model });
					const self = make_bound_search(caller);
					self.get_section_elements = async () => [];
					self.component_json_data = { section_tipo: 'dd655', section_id: 7, entries: [] };
					await self.build();
					assert.strictEqual(self.page_limit(), expected, model);
				}
			} finally {
				data_manager.get_local_db_data = original_read;
				data_manager.request = original_request;
			}
		});
	}); //end describe unopened panel

	describe('a search that is not run changes nothing (RDA-1360, RDA-1108)', () => {
		for (const door of ['exec_search', 'show_all']) {
			const run = (self) => self[door](document.createElement('button'));

			it(`${door}: a refused navigation leaves the caller describing the rows on screen`, async () => {
				const caller = make_caller(
					{ filter: active_filter, limit: 50, offset: 100, order: [{ x: 1 }] },
					{ navigate: async () => false }, // 'Discard unsaved changes?' answered Cancel
				);
				caller.request_config_object.sqo = { limit: 50, offset: 100 };
				const before = JSON.stringify(caller);
				const self = make_bound_search(caller);
				self.filter_model = root_of(leaf_model({ data: { entries: ['new'] } }));
				self.semantic.pinned = true;
				assert.strictEqual(await run(self), false);
				assert.strictEqual(JSON.stringify(caller), before);
				assert.strictEqual(self.semantic.pinned, true, 'the pins are still on screen');
			});

			it(`${door}: with no section selected the user is told`, async () => {
				const caller = make_caller({ filter: active_filter });
				const before = JSON.stringify(caller);
				const self = make_bound_search(caller);
				self.target_section_tipo = [];
				const told = [];
				const token = event_manager.subscribe('notification', (options) => told.push(options.msg));
				try {
					assert.strictEqual(await run(self), false);
				} finally {
					event_manager.unsubscribe(token);
				}
				assert.deepEqual(told, [get_label.select_search_section || 'Select a search section']);
				assert.strictEqual(JSON.stringify(caller), before);
			});
		}
	}); //end describe refused search

	it('a refused refresh keeps the Max the user changed for the next search (RDA-1361)', async () => {
		// an embedded list: the callback ran, the read was refused, the old rows and sqo stay
		let refuses = true;
		const caller = make_caller({ filter: active_filter, limit: 50 });
		caller.navigate = async (options) => {
			const before = structuredClone(caller.rqo.sqo);
			await options.callback();
			if (refuses) caller.rqo.sqo = before;
			return !refuses;
		};
		const self = make_bound_search(caller);
		self.max_input = document.createElement('input');
		self.max_input.value = '25';
		self.limit = 25;
		self.limit_changed = true;

		assert.strictEqual(await self.exec_search(), false);
		assert.strictEqual(caller.rqo.sqo.limit, 50, 'the rows on screen');
		assert.strictEqual(self.max_input.value, '25', 'what the panel shows');
		assert.strictEqual(self.page_limit(), 25, 'what the panel shows is what it applies');

		refuses = false;
		await self.exec_search();
		assert.strictEqual(caller.rqo.sqo.limit, 25);
	});

	it('a refused refresh keeps what the user changed while it ran (RDA-1361)', async () => {
		const caller = make_caller({ filter: active_filter, limit: 50 });
		const self = make_bound_search(caller);
		self.max_input = document.createElement('input');
		self.max_input.value = '25';
		self.limit = 25;
		self.limit_changed = true;
		self.semantic.q = 'first';
		caller.navigate = async (options) => {
			await options.callback();
			// typed before the refusal arrives
			self.semantic.q = 'second';
			self.max_input.value = '30';
			self.limit = 30;
			self.limit_changed = true;
			return false;
		};
		await self.show_all(document.createElement('button'));
		assert.strictEqual(self.semantic.q, 'second', 'a search queued meanwhile runs this one');
		assert.strictEqual(self.max_input.value, '30');
		assert.strictEqual(self.page_limit(), 30);
	});

	for (const door of ['exec_search', 'show_all']) {
		it(`${door}: the history entry carries the search it shows (RDA-1412)`, async () => {
			const caller = make_caller({ filter: active_filter, limit: 50, offset: 100 });
			let pushed; // what section.navigate pushes: options.sqo, read after the refresh
			caller.navigate = async (options) => {
				await options.callback();
				pushed = options.sqo;
				return true;
			};
			const self = make_bound_search(caller);
			await self[door](document.createElement('button'));
			assert.deepEqual(pushed, caller.rqo.sqo);
			assert.strictEqual(pushed.offset, 0);
			assert.deepEqual(pushed.filter, door === 'show_all' ? { $and: [] } : active_filter);
			assert.notStrictEqual(pushed, caller.rqo.sqo, 'a copy: the next search must not edit it');
		});
	}

	it('a column sort: the history entry carries the order it shows (RDA-1412)', async () => {
		let pushed; // what section.navigate pushes: options.sqo, read after the refresh
		const caller = make_caller({ filter: active_filter, limit: 50 });
		caller.navigate = async (options) => {
			await options.callback();
			pushed = options.sqo;
			return true;
		};
		const header_wrapper = document.createElement('div');
		const path = [{ section_tipo, component_tipo: 'test52', model: 'component_input_text' }];
		const arrow = ui.add_column_order_set(
			caller,
			{ tipo: 'test52', path, sortable: true },
			header_wrapper,
		);
		header_wrapper.sort_nodes = [arrow];
		arrow.click();
		for (let i = 0; i < 50 && arrow.classList.contains('loading'); i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.deepEqual(pushed?.order, [{ direction: 'DESC', path }]);
		assert.deepEqual(pushed, caller.rqo.sqo);
		assert.notStrictEqual(pushed, caller.rqo.sqo, 'a copy: the next sort must not edit it');
	});

	describe('a meaning search the server cut at its ceiling (RDA-1375)', () => {
		const run_with = async (answer) => {
			const original_request = data_manager.request;
			const original_capability = page_globals.ai_capabilities;
			page_globals.ai_capabilities = { ...original_capability, semantic: true };
			data_manager.request = async ({ body }) =>
				body.action === 'semantic_search'
					? { ok: true, ...answer }
					: { ok: true, data: { groups: ['all'] } }; // the embed groups probe
			const caller = make_caller();
			const self = make_bound_search(caller);
			// a section of its own: the probe's answer is cached per section for the page
			self.target_section_tipo = ['test65'];
			caller.filter = self;
			self.semantic.q = 'ships of the dead';
			try {
				await self.exec_search();
				return build_pinned_chip(caller)?.querySelector('.chip_label').textContent;
			} finally {
				data_manager.request = original_request;
				page_globals.ai_capabilities = original_capability;
			}
		};
		const hit = { section_tipo: 'test65', section_id: 4 };
		const partial_text = () =>
			get_label.semantic_partial ||
			'Incomplete meaning search: there may be more matches. Try more specific words.';
		const none_text = () => get_label.semantic_no_results || 'No records match the meaning search';

		it('says so beside a short answer and instead of "no matches"', async () => {
			assert.include(await run_with({ data: [hit], partial: true }), partial_text());
			const empty = await run_with({ data: [], partial: true });
			assert.include(empty, partial_text());
			assert.notInclude(empty, none_text(), 'nobody can assert that');
		});

		it('a complete answer carries no such note', async () => {
			assert.notInclude(await run_with({ data: [hit] }), partial_text());
			assert.strictEqual(await run_with({ data: [] }), none_text());
		});
	});

	describe('a condition row still loading (RDA-1215)', () => {
		const make_loading = () => {
			const caller = make_caller();
			const self = make_bound_search(caller);
			const node = leaf_model(null);
			let bind;
			self.filter_model = root_of(node);
			self.leaf_builds = [
				new Promise((resolve) => {
					bind = () => {
						node.instance = { data: { entries: ['late'] } };
						resolve(true);
					};
				}),
			];
			return { caller, self, bind };
		};

		it('is waited for by the search', async () => {
			const { caller, self, bind } = make_loading();
			const searched = self.exec_search();
			setTimeout(bind, 30);
			await searched;
			assert.strictEqual(caller.rqo.sqo.filter.$and[0]?.q[0].value, 'late');
		});

		it('is waited for by a preset save, which stores the filter of its own gesture', async () => {
			const original_request = data_manager.request;
			const saved = [];
			data_manager.request = async ({ body }) => {
				if (body.action === 'save') {
					saved.push(body);
				}
				return { ok: true, data: { data: [], context: [] } };
			};
			try {
				const { self, bind } = make_loading();
				self.component_json_data = { section_tipo: 'dd655', section_id: 7, entries: [] };
				setTimeout(bind, 30);
				await save_temp_preset(self);
				const value = (body) => body.data.changed_data[0].value[0].value;
				assert.strictEqual(value(saved[0]).$and[0]?.q[0].value, 'late');

				// 'Save changes' on a named preset, and another preset opened meanwhile
				const named = make_loading();
				const saving = save_preset({ self: named.self, section_tipo: 'dd623', section_id: 8 });
				named.self.filter_model = root_of(leaf_model({ data: { entries: ['other preset'] } }));
				named.self.leaf_builds = [];
				named.bind();
				await saving;
				assert.strictEqual(value(saved[1]).$and[0]?.q[0].value, 'late');
			} finally {
				data_manager.request = original_request;
			}
		});
	}); //end describe loading row

	it('Reset empties a condition whose build failed too (RDA-1267)', async () => {
		const self = make_bound_search(make_caller());
		const stand_in = {
			data: { entries: [{ value: 'hidden' }], q_operator: '=', q_lang: 'lg-spa' },
		};
		self.filter_model = root_of({
			node_type: 'group',
			operator: '$or',
			children: [leaf_model(stand_in)],
		});
		await self.reset();
		const { filter } = self.parse_dom_to_json_filter({ mode: 'search' });
		assert.deepEqual(filter, { $and: [{ $or: [] }] }, 'nothing hidden is searched');
	});

	describe('stored presets: both shapes give their filter and their meaning query (RDA-1013)', () => {
		const tree = { $and: [{ q: 'x', path: [{ section_tipo, component_tipo: 'test52' }] }] };
		const semantic = { q: 'ships of the dead', group: null };
		const shapes = {
			'saved {id, value}': { id: 3, value: { ...tree, semantic } },
			'created {id, $and}': { id: '3', ...tree, semantic },
		};
		const with_entry = async (entry, run) => {
			const original_request = data_manager.request;
			data_manager.request = async () => ({
				ok: true,
				data: {
					context: [],
					data: [{ tipo: 'dd625', section_tipo: 'dd623', section_id: 5, entries: [entry] }],
				},
			});
			try {
				return await run();
			} finally {
				data_manager.request = original_request;
			}
		};
		for (const [name, entry] of Object.entries(shapes)) {
			it(`${name}: temp and default doors`, async () => {
				for (const load of [get_editing_preset_json_filter, load_default_preset]) {
					const self = make_bound_search(make_caller());
					const filter = await with_entry(entry, () => load(self));
					assert.deepEqual(filter, { ...tree, semantic });
					assert.strictEqual(apply_semantic_from_preset(self, filter), true);
					assert.strictEqual(self.semantic.q, semantic.q);
				}
			});

			it(`${name}: the panel renders its condition`, () => {
				const self = make_bound_search(make_caller());
				self.search_group_container = document.createElement('div');
				const built = [];
				self.build_dom_group = (filter) => built.push(filter);
				render_filter({ self, editing_preset: entry });
				assert.deepEqual(built, [{ ...tree, semantic }]);
			});
		}
	}); //end describe stored presets

	describe('stored presets: which one, and only when it stores something', () => {
		const with_presets = async (presets, run) => {
			const original_request = data_manager.request;
			// the server's rule: every leaf of the filter, lowest record id first
			data_manager.request = async ({ body }) => {
				const matches = (leaf, preset) => {
					if (leaf.$or) return leaf.$or.some((el) => matches(el, preset));
					const tipo = leaf.path[0].component_tipo;
					if (tipo === 'dd640') return preset.is_public;
					if (tipo === 'dd654') return String(leaf.q.section_id) === String(preset.owner);
					return true;
				};
				const found = presets.find((preset) =>
					(body.sqo?.filter?.$and || []).every((leaf) => matches(leaf, preset)),
				);
				return {
					ok: true,
					data: {
						context: [],
						data: found
							? [
									{
										tipo: 'dd625',
										section_tipo: 'dd623',
										section_id: found.id,
										entries: [found.entry],
									},
								]
							: [],
					},
				};
			};
			try {
				return await run();
			} finally {
				data_manager.request = original_request;
			}
		};
		const stored = (q) => ({ $and: [{ q, path: [] }] });
		const theirs = { id: 40, owner: 'zz_other', is_public: true, entry: stored('theirs') };
		const mine = () => ({
			id: 95,
			owner: page_globals.user_id,
			is_public: false,
			entry: stored('mine'),
		});
		const load = () => load_default_preset(make_bound_search(make_caller()));

		it("the user's own default wins over an older public one (RDA-1363)", async () => {
			assert.deepEqual(await with_presets([theirs, mine()], load), stored('mine'));
			assert.deepEqual(await with_presets([theirs], load), stored('theirs'), 'none of their own');
			assert.strictEqual(await with_presets([], load), null);
		});

		it('a preset with no stored filter is null, never an empty tree (RDA-948)', async () => {
			for (const data of [
				[],
				[{ tipo: 'dd625', section_tipo: 'dd623', section_id: 5, entries: [] }],
			]) {
				const original_request = data_manager.request;
				data_manager.request = async () => ({
					ok: true,
					data: {
						context: [
							{ type: 'component', model: 'component_json', tipo: 'dd625', section_tipo: 'dd623' },
						],
						data,
					},
				});
				try {
					assert.strictEqual(await load_search_preset({ section_id: 5 }), null);
				} finally {
					data_manager.request = original_request;
				}
			}
		});

		it('applying a preset that answers no filter keeps the panel and says so (RDA-948)', async () => {
			const self = make_bound_search(make_caller());
			const kept = document.createElement('div');
			self.search_container_selection = document.createElement('div');
			self.search_container_selection.appendChild(kept);
			self.user_preset_section_id = 4;
			let redrawn = 0;
			self.render_search_buttons = () => {
				redrawn++;
			};
			// the row of the list: apply button → cell → row → list
			const list = document.createElement('div');
			list.innerHTML =
				'<div class="section_record selected"></div><div class="section_record"><div><span></span></div></div>';
			const notes = [];
			const token = event_manager.subscribe('notification', (note) => {
				notes.push(note);
			});
			const original_request = data_manager.request;
			data_manager.request = async () => ({
				ok: true,
				data: {
					context: [
						{ type: 'component', model: 'component_json', tipo: 'dd625', section_tipo: 'dd623' },
					],
					data: [],
				},
			});
			try {
				const applied = await select_preset({
					self,
					section_id: 5,
					button_apply: list.querySelector('span'),
				});
				assert.strictEqual(applied, false);
				assert.ok(kept.parentNode, 'the conditions on screen stay');
				assert.strictEqual(redrawn, 0);
				assert.strictEqual(
					self.user_preset_section_id,
					4,
					'Save changes writes to the same preset',
				);
				assert.ok(list.firstChild.classList.contains('selected'), 'the mark stays');
				assert.lengthOf(notes, 1);
				assert.strictEqual(notes[0].type, 'warning');
			} finally {
				data_manager.request = original_request;
				event_manager.unsubscribe(token);
			}
		});
	});

	it('a created preset is the current one even when its row is on another page (RDA-1482)', async () => {
		const self = make_bound_search(make_caller());
		self.user_preset_section_id = 4; // applied before
		self.user_presets_section = { invalidate_total: () => {}, refresh: async () => true };
		await self.activate_created_preset(77);
		assert.strictEqual(String(self.user_preset_section_id), '77', 'what Save changes writes to');
	});

	it('Enter and Space run the panel button they are pressed on (RDA-1413)', () => {
		const self = make_bound_search(make_caller());
		self.search_group_container = document.createElement('div');
		self.search_global_container = document.createElement('div');
		self.components_list = {};
		const runs = [];
		self.show_all = () => runs.push('show_all');
		self.reset = () => runs.push('reset');
		self.exec_search = () => runs.push('exec_search');
		const buttons = self.render_search_buttons();
		document.body.appendChild(buttons);
		const reached_page = [];
		const page_listener = (e) => reached_page.push(e.key);
		document.addEventListener('keydown', page_listener);
		try {
			for (const key of ['Enter', ' ']) {
				for (const name of ['.show_all', '.reset_search']) {
					buttons
						.querySelector(name)
						.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
				}
			}
		} finally {
			document.removeEventListener('keydown', page_listener);
			buttons.remove();
		}
		assert.deepEqual(runs, ['show_all', 'reset', 'show_all', 'reset']);
		assert.deepEqual(reached_page, [], "the page's own Enter never sees it");
	});

	it('Enter in the toolbar meaning search does not reach the page (RDA-1450)', () => {
		const saved = page_globals.ai_capabilities;
		page_globals.ai_capabilities = { ...saved, semantic: true };
		const original_request = data_manager.request;
		data_manager.request = async () => ({ ok: true, data: { groups: [] } });
		const asked = [];
		const reached_page = [];
		const page_listener = (e) => reached_page.push(e.key);
		document.addEventListener('keydown', page_listener);
		const container = build_semantic_quick_input({
			section_tipo,
			filter: {
				target_section_tipo: [section_tipo],
				exec_semantic_search: async (q) => asked.push(q),
			},
		});
		document.body.appendChild(container);
		try {
			const input = container.querySelector('input');
			input.value = 'ships';
			input.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
			);
		} finally {
			document.removeEventListener('keydown', page_listener);
			data_manager.request = original_request;
			page_globals.ai_capabilities = saved;
			container.remove();
		}
		assert.deepEqual(asked, ['ships']);
		assert.deepEqual(reached_page, []);
	});

	it('a remembered typology this view does not offer selects the first one (RDA-1108)', () => {
		const caller = make_caller({}, { model: 'area_thesaurus' });
		const self = make_bound_search(caller);
		self.target_section_tipo = caller.rqo.sqo.section_tipo; // as init: the same list
		self.sections_selector_data = {
			typologies: [{ section_id: 7, label: 'Seven', order: 1 }],
			value: [{ typology_section_id: '7', target_section_tipo: 'test3', target_section_name: 'T' }],
		};
		caller.rqo.sqo.section_tipo.push('test65');
		const key = 'selected_typology_area_thesaurus';
		const saved = localStorage.getItem(key);
		localStorage.setItem(key, '999');
		try {
			const base = self.render_base();
			assert.strictEqual(base.querySelector('.typology_selector').value, '7');
			assert.deepEqual(self.target_section_tipo, ['test3']);
			assert.deepEqual(
				caller.rqo.sqo.section_tipo,
				[section_tipo, 'test65'],
				'the rows on screen keep their own sections',
			);
		} finally {
			if (saved === null) {
				localStorage.removeItem(key);
			} else {
				localStorage.setItem(key, saved);
			}
		}
	});

	it('a browser without local DB opens no panel (RDA-1359)', async () => {
		const original = data_manager.get_local_db_data;
		try {
			for (const answer of [
				async () => false,
				async () => {
					throw new Error('local db read stalled');
				},
			]) {
				data_manager.get_local_db_data = answer;
				assert.strictEqual(await make_search().get_panels_status(), false);
			}
		} finally {
			data_manager.get_local_db_data = original;
		}
	});
}); //end describe SEARCH_TEARDOWN
