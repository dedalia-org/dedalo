// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert, get_label */
/*eslint no-undef: 'error'*/
import {ts_object,key_instances_builder} from '../../../core/ts_object/js/ts_object.js'
import {ui} from '../../../core/common/js/ui.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {ApiError} from '../../../core/common/js/api_error.js'
import {same_section_id} from '../../../core/common/js/utils/index.js'
import {add_instance, delete_instance, get_instance_by_id} from '../../../core/common/js/instances.js'
import {register_term_link_guard, term_drop_kind} from '../../../core/ts_object/js/drag_and_drop.js'
import {render_id_column} from '../../../core/ts_object/js/render_ts_id_column.js'
import {render_link_children} from '../../../core/ts_object/js/view_default_edit_ts_object.js'
import * as touch_pick from '../../../core/common/js/touch_pick.js'
import {clear_create_holds, settle_pending} from '../../../core/common/js/unknown_outcome.js'

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}


describe('TS_OBJECT : ', function() {

	// DOM container
	const container = document.getElementById('content');

	const component_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'container',
		parent			: container
	})

	const message_label_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'container',
		inner_html		: '<hr>',
		parent			: container
	})

	// Fixture node identities. These are deliberately DECOUPLED from live DB
	// records: this is a unit test of the ts_object build/render/destroy pipeline,
	// not an integration test of the thesaurus data. Earlier revisions hardcoded
	// real records (e.g. 'ts1/1') which vanished when the install changed, making
	// the suite fail for reasons unrelated to ts_object. The node data is now
	// supplied by the mock below (see before()), so any identity is stable.
	const items = [
		{
			section_tipo : 'ts1',
			section_id : '1'
		},
		{
			section_tipo : 'lg1',
			section_id : '283'
		},
		{
			section_tipo : 'es1',
			section_id : '8131'
		}
	]

	// Mock data_manager.request so build()/get_node_data resolve against
	// deterministic fixtures instead of the live server. Keyed by
	// `${action}_${section_tipo}_${section_id}` (same convention as
	// test_ts_object_extended.js). Restored in after().
	const original_request = data_manager.request

	// Fixture responses, keyed `${action}_${section_tipo}_${section_id}`. Declared
	// at describe scope so later blocks (the model badge below) can register their
	// own node without a second mock.
	const responses = new Map()

	before(function() {

		// Build one get_node_data fixture per item
		items.forEach(el => {
			const key = `get_node_data_${el.section_tipo}_${el.section_id}`
			responses.set(key, {
				ok : true,
				data : {
					ts_id						: `${el.section_tipo}_${el.section_id}`,
					ts_parent					: null,
					section_tipo				: el.section_tipo,
					section_id					: el.section_id,
					order						: 1,
					is_descriptor				: true,
					is_indexable				: true,
					has_descriptor_children		: false,
					permissions_button_new		: 3,
					permissions_button_delete	: 3,
					ar_elements					: [
						{
							type	: 'term',
							tipo	: `${el.section_tipo}_term`,
							value	: `Term ${el.section_tipo} ${el.section_id}`,
							model	: 'component_input_text'
						}
					]
				}
			})
		})

		data_manager.request = async (options) => {
			const body		= options.body
			const action	= body?.action
			const source	= body?.source || {}
			const key		= `${action}_${source.section_tipo || ''}_${source.section_id || ''}`

			if (responses.has(key)) {
				return responses.get(key)
			}

			// Node with no children fixtures: the test never expands, so
			// get_children_data is not expected. Any other call gets a benign
			// success so an unrelated stray request cannot break the pipeline.
			return { ok : true, data : true }
		}
	})

	after(function() {
		data_manager.request = original_request
	})

	items.forEach(el => {

		const section_tipo	= el.section_tipo
		const section_id	= el.section_id

		// Simulates a real caller
		const caller = {
			filter			: {},
			build_options	: {},
			id				: 'area_thesaurus_dd100_dd100_list_lg-eng',
			id_base			: 'dd100__dd100',
			model			: 'area_thesaurus'
		}

		// OPtions to init the ts_object
		const instance_options = {
			area_model		: 'area_thesaurus',
			caller			: caller,
			children_tipo	: 'hierarchy49',
			is_ontology		: false,
			is_root_node	: true,
			linker			: undefined,
			section_id		: section_id, // '1',
			section_tipo	: section_tipo, // 'ts1',
			thesaurus_mode	: 'default',
			thesaurus_view_mode : null
		}

		let instance

		describe(`Instance ${section_tipo} - ${section_id}`, async function() {
			it(`INIT`, async function() {

				// get_instance
				instance = await ts_object.get_instance(instance_options)
				if(SHOW_DEBUG===true) {
					console.log('ts_object instance:', instance);
				}

				message_label_container.innerHTML += `Instance init ${section_tipo}${section_id}<br>`

				assert.deepEqual(
					instance.status,
					'initialized',
					'Expected initialized'
				);

				const expected_id = `ts_object_${section_tipo}_${section_id}_hierarchy49_default`

				// Check the main instance properties with a reference value
				const to_compare = {
					ar_instances				: [],
					area_model					: "area_thesaurus",
					caller						: caller,
					children_data				: undefined,
					children_tipo				: "hierarchy49",
					data						: undefined,
					events_tokens				: [],
					id							: expected_id,
					is_ontology					: false,
					is_open						: false,
					is_root_node				: true,
					linker						: undefined,
					mode						: "edit",
					model						: "ts_object",
					permissions_button_delete	: undefined,
					permissions_button_new		: undefined,
					section_id					: section_id, // "1",
					section_tipo				: section_tipo, // "ts1",
					status						: "initialized",
					thesaurus_mode				: "default",
					thesaurus_view_mode			: null,
					ts_id						: undefined,
					ts_parent					: undefined,
					virtual_order				: null // ts_object init sets `options.virtual_order || null`
				}
				for(const key in to_compare) {
					// section_id crosses as number or string: assert identity, not type
					if (key==='section_id') {
						assert.deepEqual(
							same_section_id(instance[key], to_compare[key]),
							true,
							'Expected section_id - ' + to_compare[key]
						);
						continue;
					}
					assert.deepEqual(
						instance[key],
						to_compare[key],
						'Expected ' + key + ' - ' + to_compare[key]
					);
				}

				// key_instances_builder
				const instance_key = key_instances_builder(instance_options)
				assert.deepEqual(
					instance_key,
					expected_id,
					'Expected ' +expected_id
				);
			});//end it(`INIT`, async function

			// describe(`Build instance ${section_tipo}${section_id}`, () => {
			it(`BUILD`, async function() {

				const autoload = false
				const result = await instance.build(autoload)

				message_label_container.innerHTML += `Instance build ${section_tipo}${section_id}<br>`

				assert.deepEqual(
					instance.status,
					'built',
					'Expected built'
				);

				assert.deepEqual(
					result,
					true,
					'Expected true'
				);
			});//end it(`BUILD`, async function

			// describe(`Render instance ${section_tipo}${section_id}`, () => {
			it(`RENDER`, async function() {

				const render_options = {
					render_level : 'full'
				}
				const wrapper = await instance.render(render_options)

				message_label_container.innerHTML += `Instance render ${section_tipo}${section_id}<br>`

				// Place into the DOM
				component_container.appendChild(wrapper)

				assert.deepEqual(
					instance.status,
					'rendered',
					'Expected rendered'
				);

				assert.deepEqual(
					wrapper instanceof HTMLElement,
					true,
					'Expected true'
				);

				assert.deepEqual(
					wrapper.classList.contains('wrap_ts_object'),
					true,
					'Expected true'
				);

				assert.deepEqual(
					wrapper.dataset.section_tipo === instance.section_tipo,
					true,
					'Expected true'
				);

				assert.deepEqual(
					// dataset reads are always strings; the instance id may be int or string
					same_section_id(wrapper.dataset.section_id, instance.section_id),
					true,
					'Expected true'
				);

				assert.deepEqual(
					wrapper.dataset.id === instance.id,
					true,
					'Expected true'
				);

				// Render as content
				const wrapper2 = await instance.render({
					render_level : 'content'
				})

				assert.deepEqual(
					wrapper2 instanceof HTMLElement,
					true,
					'Expected true'
				);

				const content_data = wrapper2.querySelector('.content_data')

				assert.deepEqual(
					content_data instanceof HTMLElement,
					true,
					'Expected true'
				);
			});//end it(`BUILD`, async function

			// describe(`Destroy instance ${section_tipo}${section_id}`, () => {
			it(`DESTROY`, async function() {

				await delay(1200);

				const result = await instance.destroy(
					true, // delete_self
					true, // delete_dependencies
					true // remove_dom
				);

				message_label_container.innerHTML += `Instance destroyed ${section_tipo}${section_id}<hr>`

				assert.deepEqual(
					result,
					{
						delete_dependencies : true,
						delete_self : true
					},
					'Expected true'
				);

				assert.deepEqual(
					instance.node === null,
					true,
					'Expected true'
				);

				assert.deepEqual(
					instance.ar_instances,
					[],
					'Expected true'
				);

				instance = null
			});//end it(`DESTROY`, async function
		});//end describe(`Instance ${section_tipo}${section_id}`

	});//end forEach


	// MODEL BADGE ('M' icon)
	// The server stamps `model_value` on the element whose value is 'M'
	// (src/core/ts_object/ts_object.ts). render_ts_line appends it as a
	// `.model_value` div, hidden unless page_globals.show_models is true —
	// area_thesaurus toggles that flag with Ctrl+M.
	describe('Model badge (model_value)', function() {

		const section_tipo	= 'ts1'
		const section_id	= '900'
		let show_models_backup

		before(function() {
			show_models_backup = window.page_globals.show_models
			responses.set(`get_node_data_${section_tipo}_${section_id}`, {
				ok : true,
				data : {
					ts_id						: `${section_tipo}_${section_id}`,
					ts_parent					: null,
					section_tipo				: section_tipo,
					section_id					: section_id,
					order						: 1,
					is_descriptor				: true,
					is_indexable				: true,
					has_descriptor_children		: false,
					permissions_button_new		: 3,
					permissions_button_delete	: 3,
					ar_elements					: [
						{
							type	: 'term',
							tipo	: `${section_tipo}_term`,
							value	: 'Processes',
							model	: 'component_input_text'
						},
						{
							type		: 'icon',
							tipo		: 'ontology6',
							value		: 'M',
							model_value	: 'area_tool',
							model		: 'component_portal'
						}
					]
				}
			})
		})

		after(function() {
			window.page_globals.show_models = show_models_backup
		})

		const build_instance = async function() {
			const instance = await ts_object.get_instance({
				area_model		: 'area_thesaurus',
				caller			: {
					filter			: {},
					build_options	: {},
					id				: 'area_thesaurus_dd100_dd100_list_lg-eng',
					id_base			: 'dd100__dd100',
					model			: 'area_thesaurus'
				},
				children_tipo	: 'hierarchy49',
				is_ontology		: false,
				is_root_node	: true,
				section_id		: section_id,
				section_tipo	: section_tipo,
				thesaurus_mode	: 'default',
				thesaurus_view_mode : null
			})
			await instance.build(false)
			return instance
		}

		it('renders the model name next to the M icon, hidden by default', async function() {

			window.page_globals.show_models = false

			const instance	= await build_instance()
			const wrapper	= await instance.render({ render_level : 'full' })
			const badge		= wrapper.querySelector('.model_value')

			assert.deepEqual(
				badge instanceof HTMLElement,
				true,
				'Expected a .model_value node for the M element'
			);

			assert.deepEqual(
				badge.textContent,
				'area_tool',
				'Expected the model name as badge text'
			);

			assert.deepEqual(
				badge.classList.contains('hide'),
				true,
				'Expected the badge hidden while show_models is false'
			);

			await instance.destroy(true, true, true)
		});

		it('shows the badge when show_models is on (Ctrl+M state)', async function() {

			window.page_globals.show_models = true

			const instance	= await build_instance()
			const wrapper	= await instance.render({ render_level : 'full' })
			const badge		= wrapper.querySelector('.model_value')

			assert.deepEqual(
				badge.classList.contains('hide'),
				false,
				'Expected the badge visible while show_models is true'
			);

			await instance.destroy(true, true, true)
		});

		it('never renders a badge for an element without model_value', async function() {

			// The first fixture item carries a term element only.
			const instance	= await ts_object.get_instance({
				area_model		: 'area_thesaurus',
				caller			: {
					filter			: {},
					build_options	: {},
					id				: 'area_thesaurus_dd100_dd100_list_lg-eng',
					id_base			: 'dd100__dd100',
					model			: 'area_thesaurus'
				},
				children_tipo	: 'hierarchy49',
				is_ontology		: false,
				is_root_node	: true,
				section_id		: items[0].section_id,
				section_tipo	: items[0].section_tipo,
				thesaurus_mode	: 'default',
				thesaurus_view_mode : null
			})
			await instance.build(false)
			const wrapper = await instance.render({ render_level : 'full' })

			assert.deepEqual(
				wrapper.querySelector('.model_value'),
				null,
				'Expected no .model_value node'
			);

			await instance.destroy(true, true, true)
		});

	});//end describe Model badge


	// TERM TEXT IS ESCAPED UNLESS THE SERVER SAYS HTML (T1-18,
	// WC-2026-11-12-tree-term-escaped). The server escapes every record piece
	// before the `<mark>` untranslated wrap and stamps render_class 'html' on the
	// term element; render_ts_line renders through render_value, so a term
	// WITHOUT that class (any producer that forgets) is escaped as text — markup
	// typed into a thesaurus term never runs in the tree, in either branch.
	describe('Term text render class (T1-18)', function() {

		const section_tipo = 'ts1'

		const node_response = (section_id, term) => ({
			ok : true,
			data : {
				ts_id						: `${section_tipo}_${section_id}`,
				ts_parent					: null,
				section_tipo				: section_tipo,
				section_id					: section_id,
				order						: 1,
				is_descriptor				: true,
				is_indexable				: true,
				has_descriptor_children		: false,
				permissions_button_new		: 3,
				permissions_button_delete	: 3,
				ar_elements					: [
					Object.assign({ type : 'term', tipo : [`${section_tipo}_term`], model : 'component_input_text' }, term)
				]
			}
		})

		before(function() {
			responses.set(`get_node_data_${section_tipo}_920`, node_response('920', { value : '<img src=x id=t118_probe>' }))
			responses.set(`get_node_data_${section_tipo}_921`, node_response('921', { value : '<mark>&lt;b&gt;</mark>', render_class : 'html' }))
			responses.set(`get_node_data_${section_tipo}_922`, node_response('922', { value : '<img src=x id=t118_onto> dd 1' }))
		})

		const render_node = async function(section_id, caller_model) {
			const instance = await ts_object.get_instance({
				area_model		: caller_model,
				caller			: {
					filter			: {},
					build_options	: {},
					id				: `${caller_model}_dd100_dd100_list_lg-eng`,
					id_base			: 'dd100__dd100',
					model			: caller_model
				},
				children_tipo	: 'hierarchy49',
				is_ontology		: caller_model==='area_ontology',
				is_root_node	: true,
				section_id		: section_id,
				section_tipo	: section_tipo,
				thesaurus_mode	: 'default',
				thesaurus_view_mode : null
			})
			await instance.build(false)
			const wrapper = await instance.render({ render_level : 'full' })
			return {instance, wrapper}
		}

		it('a term without render_class renders as TEXT (no element is created)', async function() {

			const {instance, wrapper} = await render_node('920', 'area_thesaurus')

			assert.equal(wrapper.querySelector('#t118_probe'), null, 'markup in the term must not become an element')
			assert.equal(
				wrapper.querySelector('.term_text').textContent,
				'<img src=x id=t118_probe>',
				'the term shows its characters literally'
			)

			await instance.destroy(true, true, true)
		});

		it('render_class html: the server-built <mark> renders, its escaped text stays text', async function() {

			const {instance, wrapper} = await render_node('921', 'area_thesaurus')
			const marks = wrapper.querySelectorAll('.term_text mark')

			assert.equal(marks.length, 1, 'expected the untranslated <mark>')
			assert.equal(marks[0].textContent, '<b>', 'the escaped term text is shown literally')
			assert.equal(wrapper.querySelector('.term_text b'), null, 'no element from the term text')

			await instance.destroy(true, true, true)
		});

		it('ontology branch: a term without render_class renders as TEXT', async function() {

			const {instance, wrapper} = await render_node('922', 'area_ontology')

			assert.equal(wrapper.querySelector('#t118_onto'), null, 'markup in the ontology term must not become an element')
			assert.equal(
				wrapper.querySelector('.term_text').textContent,
				'<img src=x id=t118_onto>',
				'the parsed label shows its characters literally'
			)

			await instance.destroy(true, true, true)
		});

	});//end describe Term text render class


	// A CUT SEARCH LEVEL (RCY-224). The tree search cuts a level at 300 siblings
	// (or at the node budget) and says so in level_pagination[ts_id]
	// ({total, limit: leading positions covered, offset: 0}); the hit's own path
	// node may ride past the cut. The opened level must carry that page so
	// "Show more" reaches the rest — pagination:null left it unreachable — the
	// operator is told, and the next page does not show the hit twice.
	describe('Cut search level (level_pagination)', function() {

		const section_tipo = 'ts1'
		const row = (section_id, ts_parent, order) => ({
			ts_id						: `${section_tipo}_${section_id}`,
			ts_parent					: ts_parent,
			section_tipo				: section_tipo,
			section_id					: section_id,
			children_tipo				: 'hierarchy49',
			order						: order,
			is_descriptor				: true,
			is_indexable				: true,
			has_descriptor_children		: false,
			permissions_button_new		: 3,
			permissions_button_delete	: 3,
			ar_elements					: [
				{ type : 'term', tipo : `${section_tipo}_term`, value : `Term ${section_id}`, model : 'component_input_text' }
			]
		})
		const root_ts_id = `${section_tipo}_950`
		// the notice in whatever language the page runs (the label), else the fallback
		const is_cut_notice = (n) => n?.type==='warning' && (
			(typeof get_label!=='undefined' && get_label.thesaurus_search_truncated && n.msg===get_label.thesaurus_search_truncated)
			|| /some opened levels are cut/.test(String(n?.msg))
		)

		it('the opened level carries its page, the cut is said, and Show more adds the rest once', async function() {

			// the level of 950: 5 children; the answer covers the leading 2 (951,
			// 952) and the hit 953 (position 4) past the cut
			const data = [
				row('950', 'root', 1),
				row('951', root_ts_id, 1),
				row('952', root_ts_id, 2),
				row('953', root_ts_id, 4)
			]
			// the next page (from offset 2, the door's own page size): positions 3
			// and 4 — the hit again
			responses.set(`get_children_data_${section_tipo}_950`, {
				ok : true,
				data : {
					ar_children_data	: [row('954', root_ts_id, 3), row('953', root_ts_id, 4)],
					pagination			: { total : 5, limit : 300, offset : 2 }
				}
			})
			const notifications = []
			const token = event_manager.subscribe('notification', (n) => notifications.push(n))
			// what Show more ASKS (the page it sends)
			const asked_pages = []
			const mocked_request = data_manager.request
			data_manager.request = (options) => {
				if (options?.body?.action==='get_children_data') {
					asked_pages.push(options.body.options?.pagination ?? null)
				}
				return mocked_request(options)
			}

			const area_level = await ts_object.get_instance({
				section_tipo	: 'dd100',
				section_id		: 'rcy224',
				thesaurus_mode	: 'default',
				caller			: {
					filter			: {},
					build_options	: {},
					id				: 'area_thesaurus_dd100_dd100_list_lg-eng',
					id_base			: 'dd100__dd100',
					model			: 'area_thesaurus'
				},
				is_root_node	: true,
				area_model		: 'area_thesaurus',
				is_ontology		: false
			})
			let root = null
			try {
				await area_level.parse_search_result(
					data,
					[{ section_tipo, section_id : '953' }],
					{
						level_pagination	: { [root_ts_id] : { total : 5, limit : 2, offset : 0 } },
						truncated			: true
					}
				)
				// the root the parse built (the same key build_search_instances uses)
				root = get_instance_by_id(key_instances_builder({ ...data[0], thesaurus_mode : 'default' }))
				assert.ok(root, 'the parse built the root term')

				assert.deepEqual(
					root.children_data.pagination,
					{ total : 5, limit : 2, offset : 0, cut : true },
					'the cut level carries its page, marked cut (its limit counts covered positions)'
				)
				assert.isTrue(
					notifications.some(is_cut_notice),
					'the operator is told the answer is cut'
				)

				// the Show more control (scheduled after idle + a frame)
				const get_show_more = () => root.children_container.querySelector(':scope > .button.show_more')
				const until = Date.now() + 5000
				while (!get_show_more() && Date.now() < until) {
					await new Promise(r => setTimeout(r, 50))
				}
				const button = get_show_more()
				assert.ok(button, 'a cut level offers Show more')
				button.dispatchEvent(new MouseEvent('mousedown', { bubbles : true }))
				const until_more = Date.now() + 5000
				while (!root.children_data.ar_children_data.some(c => c.ts_id===`${section_tipo}_954`) && Date.now() < until_more) {
					await new Promise(r => setTimeout(r, 50))
				}

				const ids = root.children_data.ar_children_data.map(c => c.ts_id)
				assert.deepEqual(
					ids,
					['ts1_951', 'ts1_952', 'ts1_954', 'ts1_953'],
					'the rest of the level is added in STORED order, the hit once and at its own position (RCZ-060)'
				)
				assert.deepEqual(
					asked_pages,
					[{ total : 5, offset : 2 }],
					'Show more asks from the first position not covered, at the DOOR\'s page size — never pages by the covered count (RCY-224 review)'
				)
				assert.deepEqual(root.children_data.pagination, { total : 5, limit : 300, offset : 2 })
			} finally {
				data_manager.request = mocked_request
				event_manager.unsubscribe(token)
				responses.delete(`get_children_data_${section_tipo}_950`)
				if (root) await root.destroy(true, true, true).catch(() => {})
				await area_level.destroy(true, true, true).catch(() => {})
			}
		});

		it('a level the node budget cut BEFORE its first sibling (covered 0) still offers Show more, from position 0', async function() {

			// two bounded waits (5 s each) below: the leg must fail on its own
			// assertion, never on mocha's 2 s default
			this.timeout(15000)

			// the level of 970: 4 children; the budget refused every sibling but
			// the hit's own path node 973 (position 3): limit 0 covered
			const level_root = `${section_tipo}_970`
			// the SERVER's level_pagination limit: positions the answer covered (none
			// here) — a received count, never a page size the client sends
			const covered_none = 0
			const data = [
				row('970', 'root', 1),
				row('973', level_root, 3)
			]
			responses.set(`get_children_data_${section_tipo}_970`, {
				ok : true,
				data : {
					ar_children_data	: [row('971', level_root, 1), row('972', level_root, 2), row('973', level_root, 3), row('974', level_root, 4)],
					pagination			: { total : 4, limit : 300, offset : 0 }
				}
			})
			const asked_pages = []
			const mocked_request = data_manager.request
			data_manager.request = (options) => {
				if (options?.body?.action==='get_children_data') {
					asked_pages.push(options.body.options?.pagination ?? null)
				}
				return mocked_request(options)
			}
			const area_level = await ts_object.get_instance({
				section_tipo	: 'dd100',
				section_id		: 'rcy224z',
				thesaurus_mode	: 'default',
				caller			: { filter : {}, build_options : {}, id : 'area_thesaurus_dd100_dd100_list_lg-eng', id_base : 'dd100__dd100', model : 'area_thesaurus' },
				is_root_node	: true,
				area_model		: 'area_thesaurus',
				is_ontology		: false
			})
			let root = null
			try {
				await area_level.parse_search_result(
					data,
					[{ section_tipo, section_id : '973' }],
					{ level_pagination : { [level_root] : { total : 4, limit : covered_none, offset : 0 } }, truncated : true }
				)
				root = get_instance_by_id(key_instances_builder({ ...data[0], thesaurus_mode : 'default' }))
				assert.ok(root, 'the parse built the root term')
				const get_show_more = () => root.children_container.querySelector(':scope > .button.show_more')
				const until = Date.now() + 5000
				while (!get_show_more() && Date.now() < until) {
					await new Promise(r => setTimeout(r, 50))
				}
				const button = get_show_more()
				assert.ok(button, 'a level that covered NONE of its siblings offers Show more (the notice says to use it)')
				button.dispatchEvent(new MouseEvent('mousedown', { bubbles : true }))
				const until_more = Date.now() + 5000
				while (!root.children_data.ar_children_data.some(c => c.ts_id===`${section_tipo}_974`) && Date.now() < until_more) {
					await new Promise(r => setTimeout(r, 50))
				}
				assert.deepEqual(asked_pages, [{ total : 4, offset : 0 }], 'from position 0, the door\'s page')
				assert.deepEqual(
					root.children_data.ar_children_data.map(c => c.ts_id),
					['ts1_971', 'ts1_972', 'ts1_973', 'ts1_974'],
					'the rest of the level is added in STORED order, the hit once and at its own position (RCZ-060)'
				)
			} finally {
				data_manager.request = mocked_request
				responses.delete(`get_children_data_${section_tipo}_970`)
				if (root) await root.destroy(true, true, true).catch(() => {})
				await area_level.destroy(true, true, true).catch(() => {})
			}
		});

		it('CONTROL: a level shown whole carries no page and nothing is said', async function() {

			const data = [
				row('960', 'root', 1),
				row('961', `${section_tipo}_960`, 1)
			]
			const notifications = []
			const token = event_manager.subscribe('notification', (n) => notifications.push(n))
			const area_level = await ts_object.get_instance({
				section_tipo	: 'dd100',
				section_id		: 'rcy224b',
				thesaurus_mode	: 'default',
				caller			: { filter : {}, build_options : {}, id : 'area_thesaurus_dd100_dd100_list_lg-eng', id_base : 'dd100__dd100', model : 'area_thesaurus' },
				is_root_node	: true,
				area_model		: 'area_thesaurus',
				is_ontology		: false
			})
			let root = null
			try {
				await area_level.parse_search_result(data, [{ section_tipo, section_id : '961' }], { level_pagination : {}, truncated : false })
				root = get_instance_by_id(key_instances_builder({ ...data[0], thesaurus_mode : 'default' }))
				assert.ok(root, 'the parse built the root term')
				assert.strictEqual(root.children_data.pagination, null, 'a whole level has no page')
				assert.isFalse(
					notifications.some(is_cut_notice),
					'nothing cut, nothing said'
				)
			} finally {
				event_manager.unsubscribe(token)
				if (root) await root.destroy(true, true, true).catch(() => {})
				await area_level.destroy(true, true, true).catch(() => {})
			}
		});
	});//end describe Cut search level


	// ORDER CONTROL IN SEARCH MODE (TODO-077)
	// The order number (render_order_form) shows in a search too (the server
	// refuses a sibling list that is not the parent's exact children). A ROOT term
	// keeps no control (its caller is the area, not a ts_object). Distinct
	// section_ids: the instance cache key does not include mode/is_root_node.
	describe('Order control in search mode', function() {

		const section_tipo = 'ts1'

		before(function() {
			for (const section_id of ['910', '911']) {
				responses.set(`get_node_data_${section_tipo}_${section_id}`, {
					ok : true,
					data : {
						ts_id						: `${section_tipo}_${section_id}`,
						ts_parent					: 'ts1_1',
						section_tipo				: section_tipo,
						section_id					: section_id,
						order						: 2,
						is_descriptor				: true,
						is_indexable				: true,
						has_descriptor_children		: false,
						permissions_button_new		: 3,
						permissions_button_delete	: 3,
						ar_elements					: [
							{
								type	: 'term',
								tipo	: `${section_tipo}_term`,
								value	: `Term ${section_id}`,
								model	: 'component_input_text'
							}
						]
					}
				})
			}
		})

		const render_search_node = async function(section_id, is_root_node) {
			const instance = await ts_object.get_instance({
				area_model		: 'area_thesaurus',
				caller			: {
					filter			: {},
					build_options	: {},
					id				: 'area_thesaurus_dd100_dd100_list_lg-eng',
					id_base			: 'dd100__dd100',
					model			: 'area_thesaurus'
				},
				children_tipo	: 'hierarchy49',
				is_ontology		: false,
				is_root_node	: is_root_node,
				mode			: 'search',
				virtual_order	: 2,
				section_id		: section_id,
				section_tipo	: section_tipo,
				thesaurus_mode	: 'default',
				thesaurus_view_mode : null
			})
			await instance.build(false)
			const wrapper = await instance.render({ render_level : 'full' })
			return { instance, wrapper }
		}

		it('renders the order number on a non-root search node', async function() {

			const { instance, wrapper } = await render_search_node('910', false)

			assert.deepEqual(instance.mode, 'search', 'Expected search mode');
			const order_link = wrapper.querySelector('.ts_object_order_number')
			assert.deepEqual(
				order_link instanceof HTMLElement,
				true,
				'Expected the order control in search mode'
			);
			assert.deepEqual(order_link.textContent.trim(), '2','Expected the virtual order as text');
			assert.deepEqual(
				instance.order_number_link === order_link,
				true,
				'Expected the pointer render_order_form reads'
			);

			await instance.destroy(true, true, true)
		});

		it('renders no order number on a root search node', async function() {

			const { instance, wrapper } = await render_search_node('911', true)

			assert.deepEqual(
				wrapper.querySelector('.ts_object_order_number'),
				null,
				'Expected no order control on a root node'
			);

			await instance.destroy(true, true, true)
		});

		// a refused save (resource.conflict) restores the local order and answers
		// false, so render_order_form leaves the DOM as it was
		it('restores the local order when the server refuses the save', async function() {

			const conflict_message = 'The order was not saved: the list of terms is out of date. Reload the tree and try again'
			responses.set(`save_order_${section_tipo}_`, {
				ok		: false,
				// the transport hands callers an ApiError (request_failed tests for it)
				error	: new ApiError({
					code		: 'resource.conflict',
					status		: 409,
					label_key	: 'error_resource_conflict',
					message		: conflict_message
				})
			})
			const notifications = []
			const token = event_manager.subscribe('notification', (n) => notifications.push(n))

			const items = ['920', '921', '922'].map(id => ({ section_tipo, section_id: id, ts_id: `${section_tipo}_${id}` }))
			const parent = {
				section_tipo	: section_tipo,
				section_id		: '919',
				children_data	: { ar_children_data : [...items], pagination : null }
			}
			const self = { section_tipo, section_id: '920', virtual_order: 1, caller: parent }

			try {
				const saved = await ts_object.prototype.save_order.call(self, 3)

				assert.deepEqual(saved, false, 'Expected false when not persisted');
				assert.deepEqual(
					parent.children_data.ar_children_data.map(el => el.section_id),
					['920', '921', '922'],
					'Expected the pre-move order restored'
				);
				assert.deepEqual(
					notifications.some(n => n.type==='error' && n.msg.includes(conflict_message)),
					true,
					'Expected the server sentence in the error notification'
				);
			} finally {
				event_manager.unsubscribe(token)
				responses.delete(`save_order_${section_tipo}_`)
			}
		});

	});//end describe Order control in search mode

	// OPEN_RECORD REFRESH TARGET (RCX-167)
	// One node opens two records in turn through the SAME edit window (add a
	// child, then edit the node itself): the window's refresh must follow the
	// record it shows NOW, never the first record it was opened on.
	describe('open_record refresh target (RCX-167)', function() {

		it('refreshes the node of the record the reused window shows now', async function() {

			const refreshed = []
			const fake_node = (section_id) => ({
				model			: 'ts_object',
				section_tipo	: 'ts1',
				section_id		: section_id,
				refresh_element	: () => { refreshed.push(section_id); return Promise.resolve(true) }
			})
			add_instance('rcx167_a', fake_node('9671'))
			add_instance('rcx167_b', fake_node('9672'))

			const fake_window = {
				closed		: false,
				location	: { href : 'about:blank?none' },
				focus		: () => {},
				resizeTo	: () => {}
			}
			const original_open = window.open
			window.open = () => fake_window

			const self = Object.create(ts_object.prototype)
			self.section_tipo	= 'ts1'
			self.section_id		= '1'
			self.refresh_element = () => { refreshed.push('self'); return Promise.resolve(true) }
			try {
				self.open_record('9671', 'ts1') // opens the window
				self.open_record('9672', 'ts1') // reuses it: navigates to B
				assert.equal(fake_window.location.href.includes('id=9672'), true, 'the window navigated to B')

				// the opener regains focus after the user saved in the child
				window.dispatchEvent(new Event('focus'))
				await new Promise(resolve => setTimeout(resolve, 400))

				assert.deepEqual(refreshed, ['9672'], 'Expected B (the record shown now) refreshed, not A')
			} finally {
				window.open = original_open
				fake_window.closed = true // the watch tears itself down on its next poll
				delete_instance('rcx167_a')
				delete_instance('rcx167_b')
			}
		});

		// final review #11: the window and its target belong to the PAGE. Two nodes
		// share the one named window and its one watch (one watch per window name):
		// a per-instance target let the last opener's watch refresh its own stale
		// record after another node reopened the window on a different one.
		it('two nodes share the one window: open A, open B, reopen A → A is refreshed', async function() {

			const refreshed = []
			const fake_node = (section_id) => ({
				model			: 'ts_object',
				section_tipo	: 'ts1',
				section_id		: section_id,
				refresh_element	: () => { refreshed.push(section_id); return Promise.resolve(true) }
			})
			add_instance('rcx167_c', fake_node('9681'))
			add_instance('rcx167_d', fake_node('9682'))

			const fake_window = {
				closed		: false,
				location	: { href : 'about:blank?none' },
				focus		: () => {},
				resizeTo	: () => {}
			}
			const original_open = window.open
			window.open = () => fake_window

			const node = (id) => {
				const self = Object.create(ts_object.prototype)
				self.section_tipo	= 'ts1'
				self.section_id		= id
				self.refresh_element = () => { refreshed.push('self_' + id); return Promise.resolve(true) }
				return self
			}
			const x = node('1')
			const y = node('2')
			try {
				x.open_record('9681', 'ts1') // X opens the window on A
				y.open_record('9682', 'ts1') // Y shows B in it
				x.open_record('9681', 'ts1') // X shows A again
				assert.equal(fake_window.location.href.includes('id=9681'), true, 'the window shows A')

				window.dispatchEvent(new Event('focus'))
				await new Promise(resolve => setTimeout(resolve, 400))

				assert.deepEqual(refreshed, ['9681'], 'Expected A (the record shown now) refreshed, not B')
			} finally {
				window.open = original_open
				fake_window.closed = true
				delete_instance('rcx167_c')
				delete_instance('rcx167_d')
			}
		});

	});//end describe open_record refresh target

	// TERM DROP SHAPES (RCX-169)
	// A term births a record only for its two known payloads: a tree move, or a
	// tool row naming a SUBSCRIBED caller. A portal row, a bare locator, a caller
	// nobody listens to — refused before add_child. The touch tap peeks first and
	// leaves a foreign pick for its own receiver. A linked drop shows the new
	// term even when the caller's handler never calls back.
	describe('term drop shapes (RCX-169)', function() {

		const section_tipo	= 'ts1'
		const section_id	= '930'
		const caller_name	= 'rcx169_tool'
		const locator		= { section_tipo : 'test3', section_id : '1' }
		const portal_row	= JSON.stringify({ kind : 'dedalo_portal_row', locator : locator, index : 0 })
		const linked_row	= JSON.stringify({ locator : locator, caller : caller_name })

		let term = null
		let term_node = null
		let requests = []
		let inner_request = null

		before(async function() {
			responses.set(`get_node_data_${section_tipo}_${section_id}`, {
				ok : true,
				data : {
					ts_id						: `${section_tipo}_${section_id}`,
					ts_parent					: 'ts1_1',
					section_tipo				: section_tipo,
					section_id					: section_id,
					order						: 1,
					is_descriptor				: true,
					is_indexable				: true,
					has_descriptor_children		: false,
					children_tipo				: 'hierarchy49',
					permissions_button_new		: 3,
					permissions_button_delete	: 3,
					ar_elements					: [
						{ type : 'term', tipo : `${section_tipo}_term`, value : 'Term 930', model : 'component_input_text' }
					]
				}
			})
			inner_request = data_manager.request
			data_manager.request = async (options) => {
				const action = options.body?.action
				requests.push(action)
				if (action==='add_child') {
					return { ok : true, data : 900169 }
				}
				return inner_request(options)
			}
			term = await ts_object.get_instance({
				area_model		: 'area_thesaurus',
				caller			: {
					filter			: {},
					build_options	: {},
					id				: 'rcx169_area_caller',
					id_base			: 'ts1__ts1',
					model			: 'area_thesaurus'
				},
				children_tipo	: 'hierarchy49',
				is_ontology		: false,
				is_root_node	: false,
				section_id		: section_id,
				section_tipo	: section_tipo,
				thesaurus_mode	: 'default',
				thesaurus_view_mode : null
			})
			await term.build(true)
			term_node = await term.render()
			component_container.appendChild(term_node)
		})

		after(async function() {
			data_manager.request = inner_request
			touch_pick.cancel()
			if (term) {
				await term.destroy(true, true, true)
			}
			term_node?.remove()
		})

		const drop_on_term = async function(json) {
			requests = []
			const data_transfer = new DataTransfer()
			data_transfer.setData('text/plain', json)
			term_node.dispatchEvent(new DragEvent('drop', { bubbles : true, cancelable : true, dataTransfer : data_transfer }))
			await new Promise(resolve => setTimeout(resolve, 300))
			return requests
		}

		it('classifies only the two known shapes', function() {
			const token = event_manager.subscribe(`ts_add_child_${caller_name}`, () => {})
			const release = register_term_link_guard(caller_name, () => true)
			try {
				assert.equal(term_drop_kind({ source_type : 'default' }), 'move')
				assert.equal(term_drop_kind(JSON.parse(linked_row)), 'link')
				assert.equal(term_drop_kind(JSON.parse(portal_row)), null, 'a portal row')
				assert.equal(term_drop_kind({ ...JSON.parse(linked_row), kind : 'dedalo_portal_row' }), null, 'a typed payload')
				assert.equal(term_drop_kind({ locator : locator }), null, 'no caller')
				assert.equal(term_drop_kind({ caller : caller_name }), null, 'no locator')
				assert.equal(term_drop_kind({ caller : caller_name, locator : { section_tipo : 'test3' } }), null, 'no section_id')
				assert.equal(term_drop_kind(null), null)
				assert.equal(term_drop_kind([]), null)
			} finally {
				release()
				event_manager.unsubscribe(token)
			}
			assert.equal(term_drop_kind(JSON.parse(linked_row)), null, 'a caller nobody subscribes to')
		});

		it('a link the caller cannot make is refused before add_child (RCX-169 class)', async function() {
			const token = event_manager.subscribe(`ts_add_child_${caller_name}`, () => {})
			try {
				// subscribed, but no guard: it cannot link
				assert.equal(term_drop_kind(JSON.parse(linked_row)), null, 'a caller with no link guard')
				let can_link = false
				const seen = []
				const release = register_term_link_guard(caller_name, (link) => { seen.push(link); return can_link })
				try {
					assert.equal(term_drop_kind(JSON.parse(linked_row)), null, 'the guard says it cannot link')
					assert.deepEqual(seen[0].locator, JSON.parse(linked_row).locator, 'the guard sees the locator')
					const sent = await drop_on_term(linked_row)
					assert.equal(sent.includes('add_child'), false, 'no empty term is born for a link that cannot be made')
					assert.equal(seen.at(-1).target.section_tipo, term_node.dataset.section_tipo, 'and where the term would be created (RCZ-228)')
					can_link = true
					assert.equal(term_drop_kind(JSON.parse(linked_row)), 'link')
				} finally {
					release()
				}
				assert.equal(term_drop_kind(JSON.parse(linked_row)), null, 'released: no guard again')
			} finally {
				event_manager.unsubscribe(token)
			}
		});

		it('a portal row dropped on a term creates nothing', async function() {
			const sent = await drop_on_term(portal_row)
			assert.equal(sent.includes('add_child'), false, 'a portal row reorder birthed a term')
		});

		it('a bare locator or an unsubscribed caller creates nothing', async function() {
			assert.equal((await drop_on_term(JSON.stringify({ locator : locator }))).includes('add_child'), false, 'no caller')
			assert.equal((await drop_on_term(linked_row)).includes('add_child'), false, 'nobody would link the record')
		});

		it('a linked tool row creates the child and refreshes the node even if the handler never calls back', async function() {
			const published = []
			const token = event_manager.subscribe(`ts_add_child_${caller_name}`, (data) => { published.push(data) })
			const release = register_term_link_guard(caller_name, () => true)
			try {
				const sent = await drop_on_term(linked_row)
				assert.equal(sent.includes('add_child'), true, 'the linked drop did not create the child')
				assert.equal(published.length, 1)
				assert.equal(published[0].new_ts_section.section_id, 900169)
				// the refresh rides an idle callback: wait for the outcome (bounded),
				// never a fixed delay a busy page can outlast
				const refreshed = () => sent.slice(sent.indexOf('add_child') + 1).includes('get_children_data')
				const until = Date.now() + 3000
				while (!refreshed() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
				const after_add = sent.slice(sent.indexOf('add_child') + 1)
				assert.equal(after_add.includes('get_children_data'), true, 'the node was not refreshed (callback never called)')

				// RCZ-228: the handler could not link — the term this drop created goes, and only it
				const deletes = []
				const passing = data_manager.request
				let refuse = false
				data_manager.request = async (options) => {
					if (options.body?.action!=='delete') return passing(options)
					deletes.push(options.body)
					return refuse
						? { ok : false, error : new ApiError({code : 'perm.denied', source : 'server', message : 'no delete'}) }
						: { ok : true, data : [900169] }
				}
				try {
					requests = []
					assert.ok(await published[0].discard())
					assert.equal(deletes.length, 1)
					assert.equal(deletes[0].source.section_tipo, published[0].new_ts_section.section_tipo)
					assert.equal(deletes[0].source.delete_mode, 'delete_record')
					assert.equal(deletes[0].sqo.limit, 1)
					assert.deepEqual(deletes[0].sqo.filter_by_locators, [{
						section_tipo	: published[0].new_ts_section.section_tipo,
						section_id		: 900169
					}])
					assert.include(requests, 'get_children_data', 'the node is shown again')
					refuse = true
					assert.notOk(await published[0].discard(), 'a refused delete is not a done one')
				} finally {
					data_manager.request = passing
				}
			} finally {
				release()
				event_manager.unsubscribe(token)
			}
		});

		it('touch: a foreign pick tapped onto a term is left picked and creates nothing', async function() {
			touch_pick.cancel()
			requests = []
			touch_pick.pick(portal_row, '1')
			try {
				term_node.dispatchEvent(new MouseEvent('click', { bubbles : true, cancelable : true }))
				await new Promise(resolve => setTimeout(resolve, 300))
				assert.equal(touch_pick.active(), true, 'the term consumed a foreign pick')
				assert.equal(requests.includes('add_child'), false, 'a tapped portal row birthed a term')
			} finally {
				touch_pick.cancel()
			}
		});

		// a finger cannot drag: tap the move handle, then tap the target term
		it('touch: the move handle picks the term; the arrow does not place it, the term text does', async function() {
			const real_match_media = window.matchMedia
			const swaps = []
			const opened = []
			touch_pick.cancel()
			window.matchMedia = (query) => query==='(pointer: coarse)' ? { matches : true } : real_match_media.call(window, query)
			const {swap_parent, show_component_in_ts_object, set_open} = term
			const arrow = render_link_children(term) // the fixture term has no children, so no arrow
			term_node.appendChild(arrow)
			term.swap_parent = async (options) => { swaps.push(options); return true }
			term.show_component_in_ts_object = async (options) => { opened.push(options) }
			term.set_open = async () => {}
			add_instance('touch_moving', { id : 'touch_moving' })
			add_instance('touch_parent', { id : 'touch_parent' })
			const tap = (selector) => term_node.querySelector(selector)
				.dispatchEvent(new MouseEvent('click', { bubbles : true, cancelable : true }))
			try {
				render_id_column(term).querySelector('.ts_object_drag').click() // rendered on a touch screen
				assert.equal(touch_pick.active(), true, 'the handle picks the term')
				assert.equal(JSON.parse(touch_pick.peek()).moving_instance_id, term.id)

				// another term is carried and this one is the target
				touch_pick.pick(JSON.stringify({
					source_type : 'default', moving_instance_id : 'touch_moving', parent_instance_id : 'touch_parent'
				}), 'x')
				tap('.link_children')
				assert.equal(touch_pick.active(), true, 'opening a branch must not place the term')
				assert.equal(swaps.length, 0)

				tap('.term_text')
				await delay(50)
				assert.equal(swaps.length, 1, 'a tap on the term text places it')
				assert.equal(swaps[0].moving_instance.id, 'touch_moving')
				assert.equal(opened.length, 0, 'and does not open the editor')
				assert.equal(touch_pick.active(), false)

				tap('.term_text')
				assert.equal(opened.length, 1, 'nothing carried: the term text opens the editor')

				touch_pick.pick(JSON.stringify({
					source_type : 'default', moving_instance_id : 'touch_moving', parent_instance_id : 'touch_parent'
				}), 'x')
				term_node.querySelector('.term_text')
					.dispatchEvent(new KeyboardEvent('keydown', { key : 'Enter', bubbles : true, cancelable : true }))
				await delay(50)
				assert.equal(swaps.length, 2, 'Enter on the term text places it too')
				assert.equal(opened.length, 1)
			} finally {
				window.matchMedia = real_match_media
				Object.assign(term, {swap_parent, show_component_in_ts_object, set_open})
				arrow.remove()
				delete_instance('touch_moving')
				delete_instance('touch_parent')
				touch_pick.cancel()
			}
		});

	});//end describe term drop shapes

});//describe build


// RCY-288 owner ruling (2026-12-13): a lost add_child answer is settled by
// itself; when the ledger had created the term, the TREE shows it (the parent
// re-reads its children) with no click — the notice names a term the operator
// can see.
describe('TS_OBJECT add_child: the automatic settle of a lost answer refreshes the children', function() {

	this.timeout(15000)

	it('reload_children_after_add: the positions held are read again from 0 (by value), a CUT level asks the door\'s page, no answer updates nothing', async function() {
		const make = (pagination, answer) => {
			const node = Object.create(ts_object.prototype)
			node.children_data = pagination ? { pagination } : null
			node.asked = []
			node.updated = []
			node.get_children_data = async (options) => { node.asked.push(options); return answer }
			node.update_children_state = async (options) => { node.updated.push(options); return true }
			return node
		}
		const held = { total: 900, limit: 50, offset: 100 }
		const paged = make(held, { ar_children_data: [] })
		assert.isTrue(await paged.reload_children_after_add())
		assert.deepEqual(paged.asked[0].pagination, { limit: 150, offset: 0 }, 'every position loaded, not page 1 (RDA-1220)')
		assert.strictEqual(paged.asked[0].cache, false, 'a fresh read')
		assert.deepEqual(held, { total: 900, limit: 50, offset: 100 }, 'the cached page is never mutated')
		assert.isTrue(paged.updated[0].render && paged.updated[0].show_children)

		const cut = make({ total: 5, limit: 2, offset: 0, cut: true }, { ar_children_data: [] })
		await cut.reload_children_after_add()
		assert.deepEqual(cut.asked[0].pagination, { offset: 0 }, 'a cut level: the door\'s own page')

		const none = make(null, null)
		assert.isFalse(await none.reload_children_after_add())
		assert.isNull(none.asked[0].pagination)
		assert.lengthOf(none.updated, 0, 'no answer: nothing updated')
	})

	it('the settle found the term: reload_children_after_add runs, with no second +', async function() {
		const envelope = (status, body) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
		const original_fetch = window.fetch
		const adds = []
		const probes = []
		window.fetch = async (url, init) => {
			let body = null
			try { body = JSON.parse(init?.body ?? 'null') } catch (_e) { body = null }
			if (body?.action==='add_child') {
				if (body.idempotency_probe===true) {
					probes.push(body)
					return envelope(200, {ok: true, request_id: 'rq-ts-p', ledger_generation: 'gen-ts', idempotent_replay: true, data: 900777})
				}
				adds.push(body)
				return envelope(409, {ok: false, request_id: 'rq-ts-1', ledger_generation: 'gen-ts', error: {code: 'idempotency.in_progress', message: 'in_progress', retryable: false}})
			}
			return original_fetch(url, init)
		}
		const node = Object.create(ts_object.prototype)
		node.section_tipo	= 'test3'
		node.section_id		= 'rcy288ts'
		node.node			= document.createElement('div')
		node.status			= 'rendered'
		let reloads = 0
		node.reload_children_after_add = async () => { reloads++; return true }
		try {
			const first = await node.add_child()
			assert.isFalse(first.ok, 'the answer was lost')
			const door_key = 'ts.add_child|test3|rcy288ts'
			if (settle_pending(door_key)) await settle_pending(door_key)
			await new Promise((resolve) => setTimeout(resolve, 0))
			assert.lengthOf(adds, 1)
			assert.lengthOf(probes, 1)
			assert.strictEqual(reloads, 1, 'the children re-read: the tree shows the term')
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
		}
	})
})




// @license-end
