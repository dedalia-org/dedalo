// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, beforeEach, afterEach, get_label */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_TOOL_IMPORT_FILES
 * Client-side coverage for the batch media-file import tool.
 *
 * The tool's deeper build/render path needs a live caller component with a
 * configured ddo_map (target_component, input_component) plus the service_upload
 * (multi-file queue mode) and service_tmp_section sub-instances and a host
 * section, none of which is
 * guaranteed in the headless harness. This suite therefore asserts the reliable,
 * fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {data_manager} from '../../../core/common/js/data_manager.js'
import {reset_error_dispatch_state, set_relogin_renderer_for_test } from '../../../core/common/js/error_dispatch.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {render_configuration_options, render_matching_options, render_target_field_selector, update_process_status} from '../../../tools/tool_import_files/js/render_tool_import_files.js'
import {tool_import_files} from '../../../tools/tool_import_files/js/tool_import_files.js'
import {follow_scripted_job, session_refused_frame} from './acquisition_harness.js'



describe('TOOL_IMPORT_FILES CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_import_files, 'function', 'expected tool_import_files to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_import_files()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.status, null, 'expected status null')
		assert.equal(instance.type, null, 'expected type null')
		assert.equal(instance.caller, null, 'expected caller null')
		// tool-specific null-seeded properties
		assert.equal(instance.key_dir, null, 'expected key_dir null')
		assert.equal(instance.tool_contanier, null, 'expected tool_contanier null')
		assert.equal(instance.service_upload, null, 'expected service_upload null')
		assert.equal(instance.service_tmp_section, null, 'expected service_tmp_section null')
		// files_data is seeded to an empty array
		assert.ok(Array.isArray(instance.files_data), 'expected files_data to be an array')
		assert.equal(instance.files_data.length, 0, 'expected files_data to be empty')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_import_files.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_import_files.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_import_files.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_import_files
		assert.equal(typeof tool_import_files.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_import_files.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_import_files.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_import_files.prototype.import_files, 'function', 'expected import_files defined')
	})

	// RCX-170: the "suffix indicates field" switch routes a queued file by the
	// SERVER's '-<letter>' grammar, at the call site (through the
	// real checkbox handler): '15-img_b.jpg' names no field, '15-img-B.jpg' names B.
	it('suffix-indicates-field routes by the server grammar (RCX-170)', function() {
		const options = [
			{ role : 'component_option', tipo : 'tipo_a', map_name : 'A', label : 'A', default : true },
			{ role : 'component_option', tipo : 'tipo_b', map_name : 'B', label : 'B' }
		]
		const queued = (name) => {
			const preview = document.createElement('div')
			const select = document.createElement('select')
			select.className = 'option_component_select'
			for (const option of options) {
				const node = document.createElement('option')
				node.value = option.tipo
				select.appendChild(node)
			}
			preview.appendChild(select)
			return { name, previewElement : preview, select }
		}
		const files = [queued('15-img_b.jpg'), queued('15-img-B.jpg'), queued('15-b.jpg')]
		const self = {
			tool_config		: { import_mode : 'section', ddo_map : options },
			files_data		: files,
			events_tokens	: [],
			get_tool_label	: () => null
		}
		const options_container = document.createElement('div')
		const content_data = { template_container : document.createElement('div') }
		const tokens_before = self.events_tokens.length
		try {
			const node = render_configuration_options(self, options_container, content_data, options)
			assert.ok(node, 'rendered the configuration options')
			const box = options_container.control_field_check_box
			options_container.name_with_id_match_check_box ??= { checked : false }
			options_container.free_name_match_check_box ??= { checked : false }
			box.checked = true
			box.dispatchEvent(new Event('change'))
			assert.equal(files[0].select.value, 'tipo_a', "'15-img_b.jpg' names no field: the row keeps its choice")
			assert.equal(files[1].select.value, 'tipo_b', "'15-img-B.jpg' names field B")
			assert.equal(files[2].select.value, 'tipo_b', "'15-b.jpg' names field B")
		} finally {
			for (const token of self.events_tokens.slice(tokens_before)) {
				event_manager.unsubscribe(token)
			}
		}
	})

	// RDA-063: 'Target field' is chosen BEFORE the files are dropped (the manual's order),
	// and a row the operator corrected keeps its choice when another file is dropped.
	it('an added file takes the global choice and leaves the other rows alone (RDA-063)', function() {
		const options = [
			{ role : 'component_option', tipo : 'tipo_a', map_name : 'A', label : 'A', default : true },
			{ role : 'component_option', tipo : 'tipo_b', map_name : 'B', label : 'B' }
		]
		const queued = (name) => {
			const preview = document.createElement('div')
			const select = document.createElement('select')
			select.className = 'option_component_select'
			for (const option of options) {
				select.appendChild(new Option(option.label, option.tipo, option.default || false, false))
			}
			preview.appendChild(select)
			return { name, previewElement : preview, select }
		}
		const self = {
			tool_config		: { import_mode : 'section', ddo_map : options },
			files_data		: [],
			events_tokens	: [],
			get_tool_label	: () => null
		}
		const options_container = document.createElement('div')
		const content_data = document.createElement('div')
		content_data.template_container = document.createElement('div')
		const add = (entry) => {
			self.files_data.push(entry)
			event_manager.publish('drop_zone_addedfile', { file : entry })
		}
		try {
			render_target_field_selector(self, options_container, options, content_data)
			render_configuration_options(self, options_container, content_data, options)

			options_container.select_options.value = 'tipo_b'
			options_container.select_options.dispatchEvent(new Event('change'))
			const first = queued('one.jpg')
			add(first)
			assert.equal(first.select.value, 'tipo_b', 'choose, then drop: the row takes the global field')

			first.select.value = 'tipo_a'
			const second = queued('two.jpg')
			add(second)
			assert.equal(first.select.value, 'tipo_a', 'a later file does not touch the corrected row')
			assert.equal(second.select.value, 'tipo_b')

			const foreign = queued('other_tool.jpg')
			event_manager.publish('drop_zone_addedfile', { file : foreign })
			assert.equal(foreign.select.value, 'tipo_a', "another importer's row is not ours")
		} finally {
			for (const token of self.events_tokens) {
				event_manager.unsubscribe(token)
			}
		}
	})

	// RDA-1052: matching writes into records that exist, and a value of the Values form
	// replaces the field in each of them: said beside the options, only while it is true.
	it('a matching option with a value in the Values form warns that it replaces (RDA-1052)', function() {
		const form_component = { data : { entries : [] } }
		const self = {
			tool_config			: { import_mode : 'section' },
			files_data			: [],
			events_tokens		: [],
			service_tmp_section	: { ar_instances : [form_component] },
			get_tool_label		: () => null
		}
		const options_container = document.createElement('div')
		const content_data = { template_container : document.createElement('div') }
		try {
			options_container.appendChild(render_matching_options(self, options_container, content_data))
			options_container.appendChild(render_configuration_options(self, options_container, content_data, []))
			const notice = options_container.querySelector('.match_values_notice')
			const hidden = () => notice.classList.contains('hide')
			const toggle = (box) => {
				box.checked = !box.checked
				box.dispatchEvent(new Event('change', { bubbles : true }))
			}
			assert.isTrue(hidden(), 'nothing chosen: no notice')
			toggle(options_container.name_with_id_match_check_box)
			assert.isTrue(hidden(), 'Matching ID with an empty form: no notice')
			form_component.data.entries = [{ value : 'A credit' }]
			event_manager.publish('save', { instance : form_component })
			assert.isFalse(hidden(), 'a value typed: the notice is shown')
			form_component.data.entries = [{ value : '' }]
			event_manager.publish('save', { instance : form_component })
			assert.isTrue(hidden(), 'the value deleted: no notice')
			form_component.data.entries = [{ value : '' }, { value : 0 }]
			event_manager.publish('save', { instance : form_component })
			assert.isFalse(hidden(), 'a second entry, or a zero, is written too: shown')
			toggle(options_container.control_section_id_check_box)
			assert.isTrue(hidden(), 'another naming option switches matching off, and the notice with it')
			toggle(options_container.free_name_match_check_box)
			assert.isFalse(hidden(), 'Matching name: shown')
		} finally {
			for (const token of self.events_tokens) {
				event_manager.unsubscribe(token)
			}
		}
	})

	// RDA-1067: the upload queue is emptied only by the job's own end. A cut stream or a
	// session refusal says nothing about the files, so their rows and options stay.
	describe('following the import', function() {

		let restore_relogin
		beforeEach(function() {
			restore_relogin = set_relogin_renderer_for_test(() => { throw new Error('test: no relogin overlay') })
		})
		afterEach(function() {
			restore_relogin()
			reset_error_dispatch_state()
		})

		const follow = async (frames) => {
			const resets	= []
			const container	= document.createElement('div')
			const start_block = document.createElement('div')
			start_block.className = 'buttons_bottom_container'
			const form = document.createElement('div')
			const self = {
				node			: document.createElement('div'),
				get_tool_label	: () => null,
				service_upload	: { reset_queue : (keep) => { resets.push(keep) } }
			}
			await follow_scripted_job(frames, () => update_process_status({
				pid			: 4242,
				pfile		: 'zz_import_files_job.json',
				local_db_id	: 'zz_import_files_follow_test',
				container,
				lock_items	: [form, start_block],
				self
			}))
			return {
				resets,
				container,
				form_locked		: form.classList.contains('loading'),
				start_locked	: start_block.classList.contains('loading') && self.import_unsettled===true
			}
		}
		const may_be_running = () => get_label.process_may_be_running || 'The process may still be running on the server.'

		it('a cut stream and a refused session keep the queue', async function() {
			for (const frames of [[{is_running : true, data : {msg : 'Importing', counter : 1, total : 9}}], [session_refused_frame()], []]) {
				const {resets, container, form_locked, start_locked} = await follow(frames)
				assert.deepEqual(resets, [], 'the queue is not touched')
				assert.isFalse(form_locked, 'the form is given back')
				assert.isTrue(start_locked, 'IMPORT stays locked: a second click would import the files twice')
				assert.include(container.textContent, may_be_running())
				assert.notInclude(container.textContent, 'Process completed')
			}
		})

		// RDA-955: a job whose stream never opened runs all the same: its handle is kept, so
		// opening the tool again follows it.
		it('a stream that never opens keeps the handle and locks IMPORT', async function() {
			await data_manager.delete_local_db_data('zz_import_files_follow_test', 'status')
			const {resets, container, start_locked} = await follow(new Error('zz no stream'))
			assert.deepEqual(resets, [])
			assert.isTrue(start_locked)
			assert.include(container.textContent, may_be_running())
			const stored = await data_manager.get_local_db_data('zz_import_files_follow_test', 'status')
			assert.equal(stored?.value?.pid, 4242)
			assert.equal(stored?.value?.pfile, 'zz_import_files_job.json')
			await data_manager.delete_local_db_data('zz_import_files_follow_test', 'status')
		})

		it('the end of the job empties it, except the files not reached', async function() {
			const {resets, container, form_locked, start_locked} = await follow([{
				is_running	: false,
				total_time	: 3,
				errors		: [],
				data		: {ok : true, data : {
					summary				: 'Imported 1 of 2',
					files_not_reached	: ['two.jpg'],
					errors				: ['plain line', {code : 'internal.unexpected', category : 'internal', message : 'Unexpected', subject : 'one.jpg', request_id : 'req-zz1'}]
				}}
			}])
			assert.deepEqual(resets, [['two.jpg']])
			assert.isFalse(form_locked || start_locked, 'the run is settled: everything is given back')
			const errors = container.querySelector('.container.error').textContent
			assert.include(errors, 'plain line')
			assert.include(errors, 'one.jpg: ', 'a report issue names its file')
			assert.include(errors, '(request req-zz1)', 'and its request')
		})
	})

})

// @license-end
