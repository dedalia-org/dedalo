// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert */
/*eslint no-undef: 'error'*/
/**
 * TEST_TS_OBJECT_CONFIG_MARKER
 * The tree marker of an ontology node whose machine-name configuration is
 * incomplete (staged config, WC-2026-11-04-ontology-machine-names): the node
 * data keys `config_defects` (kinds, present only when non-empty) and
 * `config_held` (true only when the ontology still holds a previous row).
 *
 * Asserted:
 *  - render: class 'config_invalid' on the '.term' node + ONE warning icon whose
 *    title is the heading, one TRANSLATED line per kind (unknown kind → its own
 *    name) and the held sentence only when config_held;
 *  - a node without the keys / with [] renders unmarked;
 *  - a hostile kind is TEXT in the title (no element is parsed);
 *  - refresh_element re-reads the node: marker cleared when the server stops
 *    sending config_defects, set again when it sends them;
 *  - the inline term editor's save path re-reads the node too: the marker
 *    follows the saved record. Driven THROUGH THE EVENT: a published
 *    'save_<id_base>' reaches subscribe_term_save's handler → apply_term_save →
 *    refresh_element (mutants: the handler back to an inline label update →
 *    the event leg reds; refresh dropped in apply_term_save → the event and
 *    direct legs red), and show_component_in_ts_object (type 'term') wires
 *    subscribe_term_save for the component it builds (mutant: the call dropped
 *    → the wiring leg reds). The direct apply_term_save legs stay as unit pins.
 *
 * Situation BUILT here, never ambient: data_manager.request is replaced by a
 * fixture answering get_node_data from a mutable node state (the same pattern as
 * test_ts_object.js), and the labels the title reads are pinned on get_label for
 * the run and restored after. Backend-free; nothing is written.
 */

// (!) ts_object FIRST: the module graph is circular and loading data_manager / ui
// before it leaves this suite with zero tests (it reports no mocha count).
// biome-ignore-all assist/source/organizeImports: load order is load-bearing (above)
import { ts_object } from '../../../core/ts_object/js/ts_object.js';

import {
	config_marker_title,
	mark_config_invalid,
} from '../../../core/ts_object/js/render_ts_line.js';

import { ApiError, client_skipped } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
import {
	deregister_unsaved_instance,
	get_unsaved_instances,
	register_unsaved_instance,
} from '../../../core/common/js/events.js';
import { ui } from '../../../core/common/js/ui.js';

describe('TS_OBJECT CONFIG MARKER : ', () => {
	// DOM container
	const container = document.getElementById('content');
	const node_container = ui.create_dom_element({
		element_type: 'div',
		class_name: 'container',
		parent: container,
	});

	// pinned labels (restored in after)
	const pinned_labels = {
		ontology_config_incomplete: 'PIN incomplete',
		ontology_config_held: 'PIN held sentence',
		ontology_config_kind_flag_mismatch: 'PIN flag mismatch',
		ontology_config_kind_required: 'PIN required',
	};
	const original_labels = globalThis.get_label;
	const original_request = data_manager.request;

	// node identity (fixture only: no record is read)
	const section_tipo = 'test0';
	const section_id = '9701';

	// mutable node state the mocked get_node_data answers from
	const node_state = {
		config_defects: null, // null → key absent
		config_held: false,
	};
	let get_node_data_calls = 0;

	const build_node_data = () => {
		const data = {
			ts_id: `${section_tipo}_${section_id}`,
			ts_parent: null,
			section_tipo: section_tipo,
			section_id: section_id,
			order: 1,
			is_descriptor: true,
			is_indexable: false,
			has_descriptor_children: false,
			permissions_button_new: 3,
			permissions_button_delete: 3,
			ar_elements: [
				{
					type: 'term',
					tipo: ['test0_term'],
					value: `Config node test ${section_id}`,
					model: 'component_input_text',
				},
			],
		};
		if (node_state.config_defects !== null) {
			data.config_defects = node_state.config_defects;
		}
		if (node_state.config_held === true) {
			data.config_held = true;
		}
		return data;
	};

	// the area_ontology caller: the real context of an ontology node record
	const caller = {
		filter: {},
		build_options: {},
		id: 'area_ontology_dd5_dd5_list_lg-eng',
		id_base: 'dd5__dd5',
		model: 'area_ontology',
	};

	let instance = null;

	const term_node = () => instance.node.querySelector('.content_data .term');
	const icons = () => instance.node.querySelectorAll('.content_data .term > .config_invalid_icon');

	before(async () => {
		globalThis.get_label = Object.assign({}, original_labels || {}, pinned_labels);

		data_manager.request = async (options) => {
			const body = options?.body;
			if (
				body?.action === 'get_node_data' &&
				body?.source?.section_tipo === section_tipo &&
				String(body?.source?.section_id) === section_id
			) {
				get_node_data_calls++;
				return { ok: true, data: build_node_data() };
			}
			// nothing else is expected; a benign answer keeps a stray call harmless
			return { ok: true, data: true };
		};

		node_state.config_defects = ['flag_mismatch', 'required'];
		node_state.config_held = true;

		instance = await ts_object.get_instance({
			area_model: 'area_ontology',
			caller: caller,
			children_tipo: 'ontology14',
			is_ontology: true,
			is_root_node: true,
			linker: undefined,
			section_id: section_id,
			section_tipo: section_tipo,
			thesaurus_mode: 'default',
			thesaurus_view_mode: null,
		});
		await instance.build(true);
		const wrapper = await instance.render({ render_level: 'full' });
		node_container.appendChild(wrapper);
	});

	after(async () => {
		if (instance) {
			await instance.destroy(true, true, true);
		}
		data_manager.request = original_request;
		globalThis.get_label = original_labels;
	});

	describe('title (pure)', () => {
		it('heading + one translated line per kind, held sentence only when held', () => {
			const title = config_marker_title(['flag_mismatch', 'required'], true);
			assert.deepEqual(title.split('\n'), [
				'PIN incomplete:',
				'- PIN flag mismatch',
				'- PIN required',
				'PIN held sentence',
			]);
			const not_held = config_marker_title(['required'], false);
			assert.deepEqual(not_held.split('\n'), ['PIN incomplete:', '- PIN required']);
		});

		it('an unknown or prototype-named kind falls back to its own name', () => {
			const title = config_marker_title(['zz_unknown', 'toString', '__proto__'], false);
			assert.deepEqual(title.split('\n'), [
				'PIN incomplete:',
				'- zz_unknown',
				'- toString',
				'- __proto__',
			]);
		});
	});

	describe('mark_config_invalid (detached node)', () => {
		it('absent / empty / non-string kinds leave the node unmarked', () => {
			const cases = [
				undefined,
				{},
				{ config_defects: [] },
				{ config_defects: [null, '', 7] },
				{ config_defects: 'required' },
			];
			cases.forEach((node_data) => {
				const node = document.createElement('div');
				assert.equal(mark_config_invalid(node, node_data), false);
				assert.equal(node.classList.contains('config_invalid'), false);
				assert.equal(node.children.length, 0);
			});
		});

		it('a hostile kind is TEXT in the title, never parsed', () => {
			const hostile = '<img src=x onerror="window.__cfg_xss=1">';
			const node = document.createElement('div');
			assert.equal(mark_config_invalid(node, { config_defects: [hostile] }), true);
			assert.equal(node.querySelector('img'), null);
			const icon = node.querySelector('.config_invalid_icon');
			assert.equal(icon.title, 'PIN incomplete:\n- ' + hostile);
			assert.equal(icon.getAttribute('aria-label'), icon.title);
			assert.equal(icon.textContent, '');
			assert.equal(window.__cfg_xss, undefined);
		});
	});

	describe('rendered node', () => {
		it('marked from the node data: class + one icon with the kinds and the held sentence', () => {
			assert.equal(term_node().classList.contains('config_invalid'), true);
			assert.equal(icons().length, 1);
			assert.equal(
				icons()[0].title,
				'PIN incomplete:\n- PIN flag mismatch\n- PIN required\nPIN held sentence',
			);
			// the term text itself is untouched (render_ontology_term shows the
			// label part of "label tld id"; the marker adds nothing to it)
			assert.equal(term_node().querySelector('.term_text').textContent, 'Config node');
		});

		it('refresh_element without config_defects clears the marker', async () => {
			node_state.config_defects = null;
			node_state.config_held = false;
			const calls_before = get_node_data_calls;
			const result = await instance.refresh_element(false);
			assert.equal(result, true);
			assert.equal(get_node_data_calls, calls_before + 1, 'refresh re-reads the node');
			assert.equal(term_node().classList.contains('config_invalid'), false);
			assert.equal(icons().length, 0);
		});

		it('refresh_element with config_defects (not held) sets it again, without the held sentence', async () => {
			node_state.config_defects = ['required'];
			node_state.config_held = false;
			await instance.refresh_element(false);
			assert.equal(term_node().classList.contains('config_invalid'), true);
			assert.equal(icons().length, 1);
			assert.equal(icons()[0].title, 'PIN incomplete:\n- PIN required');
		});
	});

	describe('inline term save (apply_term_save)', () => {
		it('the save re-reads the node: a fixed configuration clears the marker', async () => {
			assert.equal(term_node().classList.contains('config_invalid'), true, 'precondition: marked');
			node_state.config_defects = null;
			node_state.config_held = false;
			const calls_before = get_node_data_calls;
			await instance.apply_term_save('Saved <b>text</b>');
			assert.equal(get_node_data_calls, calls_before + 1, 'the save re-reads the node');
			assert.equal(term_node().classList.contains('config_invalid'), false);
			assert.equal(icons().length, 0);
		});

		it('the save re-reads the node: a staged defect sets the marker', async () => {
			node_state.config_defects = ['flag_mismatch'];
			node_state.config_held = true;
			await instance.apply_term_save('Saved again');
			assert.equal(term_node().classList.contains('config_invalid'), true);
			assert.equal(icons().length, 1);
			assert.equal(icons()[0].title, 'PIN incomplete:\n- PIN flag mismatch\nPIN held sentence');
		});

		it('the cached term keeps the escaped wire form (text, never HTML)', async () => {
			node_state.config_defects = null;
			// the fixture answers the server term, so read the cache BEFORE the refresh lands
			const pending = instance.apply_term_save('A <i>b</i>');
			const term = instance.data.ar_elements.find((el) => el.type === 'term');
			assert.equal(term.value, 'A &lt;i&gt;b&lt;/i&gt;');
			assert.equal(term.render_class, 'html');
			await pending;
		});
	});

	describe('inline term save through the save_<id_base> event (subscribe_term_save)', () => {
		/** A stand-in term editor component: only what the handler reads. */
		const fake_component = (id_base, value) => ({
			id_base: id_base,
			model: 'component_input_text',
			tipo: 'test0_term',
			data: { entries: [{ value: value }] },
			destroy: async () => true,
		});

		/** Resolve once get_node_data was called more than `count` times (bounded wait). */
		const node_read_after = async (count) => {
			for (let i = 0; i < 100 && get_node_data_calls <= count; i++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			// let the refresh's render land
			await new Promise((resolve) => setTimeout(resolve, 20));
		};

		it('a published save re-reads the node: the marker follows the saved record', async () => {
			node_state.config_defects = ['required'];
			node_state.config_held = false;
			await instance.refresh_element(false);
			assert.equal(term_node().classList.contains('config_invalid'), true, 'precondition: marked');

			const component = fake_component('zz_cfg_marker_term_a', 'Event saved');
			const token = instance.subscribe_term_save(component, [component]);
			try {
				node_state.config_defects = null;
				const calls_before = get_node_data_calls;
				event_manager.publish('save_' + component.id_base, {});
				await node_read_after(calls_before);
				assert.equal(get_node_data_calls, calls_before + 1, 'the published save re-reads the node');
				assert.equal(term_node().classList.contains('config_invalid'), false);
				assert.equal(icons().length, 0);
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		it('RDA-1484: a term held by a portal: the re-read brings the text, and the editor closes after the portal drew', async () => {
			await instance.refresh_element(false);
			const label = instance.term_text.textContent;
			const destroyed = [];
			// what a standalone portal holds when its save is published: the linked
			// record's fields as they were BEFORE it, payload key `entries`
			const portal = {
				id: 'zz_cfg_marker_portal',
				id_base: 'zz_cfg_marker_portal_base',
				model: 'component_portal',
				tipo: 'test0_term',
				data: { entries: [{ section_tipo: 'test3', section_id: '1' }] },
				datum: {
					data: [
						{ tipo: 'test0_term', entries: [{ section_tipo: 'test3', section_id: '1' }] },
						{ tipo: 'test52', entries: [{ value: 'the replaced record' }] },
					],
				},
				destroy: async () => destroyed.push('portal'),
			};
			const components = [portal];
			const token = instance.subscribe_term_save(portal, components);
			try {
				const calls_before = get_node_data_calls;
				event_manager.publish('save_' + portal.id_base, {});
				assert.equal(instance.term_text.textContent, label, 'no text the browser made up');
				await node_read_after(calls_before);
				assert.equal(get_node_data_calls, calls_before + 1, 'the node is read again');
				await new Promise((resolve) => setTimeout(resolve, 150));
				assert.deepEqual(destroyed, [], 'the portal has not refreshed itself yet');

				event_manager.publish('render_' + portal.id, null);
				await new Promise((resolve) => setTimeout(resolve, 150));
				assert.deepEqual(destroyed, ['portal'], 'drawn: the editor closes');
				assert.equal(components.length, 0);
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		it('RDA-918: a save that was not stored leaves the label, the editor and its edit', async () => {
			await instance.refresh_element(false);
			const label = instance.term_text.textContent;
			const destroyed = [];
			const component = fake_component('zz_cfg_marker_term_f', 'Typed, never stored');
			component.destroy = async () => destroyed.push('main');
			const second = fake_component('zz_cfg_marker_term_g', 'other field');
			second.destroy = async () => destroyed.push('second');
			const components = [component, second];
			const token = instance.subscribe_term_save(component, components);
			register_unsaved_instance(component);
			const publish = async (api_response) => {
				event_manager.publish('save_' + component.id_base, { instance: component, api_response });
				await new Promise((resolve) => setTimeout(resolve, 150));
			};
			try {
				const calls_before = get_node_data_calls;
				const failed = {
					ok: false,
					error: new ApiError({ code: 'client.network', message: 'zz connection lost' }),
				};
				for (const envelope of [failed, client_skipped('zz')]) {
					await publish(envelope);
					assert.equal(instance.term_text.textContent, label);
					assert.deepEqual(destroyed, []);
					assert.lengthOf(components, 2);
				}
				assert.equal(get_node_data_calls, calls_before, 'nothing to re-read');
				assert.include(get_unsaved_instances(), component, 'the leave-page guard stays');

				// one field stored, another still holding an edit: the editor stays for it
				deregister_unsaved_instance(component);
				register_unsaved_instance(second);
				second.db_data = { entries: [{ value: 'stored field' }] };
				const editor = document.createElement('div');
				editor.instance = second;
				instance.data_container.appendChild(editor);
				const labels = [];
				instance.apply_term_save = (value) => {
					labels.push(value);
					return ts_object.prototype.apply_term_save.call(instance, value);
				};
				await publish({ ok: true, data: {} });
				assert.deepEqual(destroyed, []);
				assert.isTrue(instance.node.contains(editor), 'on screen after the node refresh');
				assert.deepEqual(labels, ['Typed, never stored stored field'], 'no unsaved text');

				// control: everything stored closes the editor
				deregister_unsaved_instance(second);
				await publish({ ok: true, data: {} });
				assert.deepEqual(destroyed, ['main', 'second']);
				assert.isFalse(instance.node.contains(editor));
			} finally {
				deregister_unsaved_instance(component);
				deregister_unsaved_instance(second);
				Reflect.deleteProperty(instance, 'apply_term_save'); // the prototype method again
				event_manager.unsubscribe(token);
			}
		});

		it('show_component_in_ts_object (type term) subscribes the component it builds', async () => {
			const subscribed = [];
			// instance-level stand-in over the prototype method (removed below)
			instance.subscribe_term_save = (current_component, components) => {
				subscribed.push({ tipo: current_component?.tipo, components: components });
				return 'zz_cfg_marker_token';
			};
			try {
				await instance
					.show_component_in_ts_object({
						tipo: 'test0_term',
						type: 'term',
						model: 'component_input_text',
					})
					.catch(() => null); // the fixture answers no component read: only the wiring matters
				assert.equal(subscribed.length, 1, 'the term component is subscribed');
				assert.equal(subscribed[0].tipo, 'test0_term');
				assert.ok(Array.isArray(subscribed[0].components));
			} finally {
				Reflect.deleteProperty(instance, 'subscribe_term_save'); // the prototype method again
				for (const component of subscribed.flatMap((el) => el.components)) {
					await component?.destroy?.(true, true, true);
				}
				if (instance.data_container) {
					instance.data_container.replaceChildren();
				}
			}
		});
	});
});

// @license-end
