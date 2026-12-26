// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

import {
	elements
} from './elements.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {is_empty} from '../../../core/component_common/js/component_common.js'
import {ui} from '../../../core/common/js/ui.js'
import {render_running_build, is_own_job} from '../../../core/component_av/js/view_default_edit_av.js'
import { assert_same_items, assert_saved, saved_entries, stored_entries } from './save_outcome.js'



// element options for component_av
	const element = elements.find(el => el.model==='component_av')
	if (!element) {
		console.error('Error: component_av not found in elements');
	}

	const section_tipo	= element.section_tipo
	const section_id	= element.section_id
	const tipo			= element.tipo
	const lang			= element.lang



// DOM containers
	const container = document.getElementById('content');

	const component_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'component_container',
		parent			: container
	})



// mode/view matrix for component_av
// edit: default, line, print, player, viewer
// list: default, mini, text
// search: default
	const mode_view_pairs = [
		{ mode: 'edit',	view: 'default'	},
		{ mode: 'edit',	view: 'line'	},
		{ mode: 'edit',	view: 'print'	},
		{ mode: 'edit',	view: 'player'	},
		{ mode: 'edit',	view: 'viewer'	},
		{ mode: 'list',	view: 'default'	},
		{ mode: 'list',	view: 'mini'	},
		{ mode: 'list',	view: 'text'	},
		{ mode: 'search',view: 'default'	}
	]



describe(`COMPONENT_AV LIFECYCLE`, function() {

	this.timeout(10000);



	// LIFECYCLE TESTS: init, build, render, destroy across all mode/view pairs
	for (let i = 0; i < mode_view_pairs.length; i++) {

		const pair = mode_view_pairs[i]

		describe(`${pair.mode} / ${pair.view}`, function() {

			let instance = null
			let node	 = null

			it(`init → build → render`, async function() {

				const options = {
					model			: 'component_av',
					tipo			: tipo,
					section_tipo	: section_tipo,
					section_id		: section_id,
					lang			: lang,
					mode			: pair.mode,
					view			: pair.view,
					id_variant		: pair.mode + '_' + pair.view + '_' + Math.random()
				}

				// init
					instance = await get_instance(options)

					assert.equal(instance.model, 'component_av', 'model expected component_av')
					assert.equal(instance.tipo, tipo, `tipo expected ${tipo}`)
					assert.equal(instance.section_tipo, section_tipo, `section_tipo expected ${section_tipo}`)
					assert.equal(instance.section_id, section_id, `section_id expected ${section_id}`)
					assert.equal(instance.mode, pair.mode, `mode expected ${pair.mode}`)
					assert.equal(instance.lang, lang, `lang expected ${lang}`)

				// build
					await instance.build(true)
					assert.equal(instance.status, 'built', 'status expected built after build')
					assert.isOk(instance.datum, 'datum expected after build')
					assert.isOk(instance.context, 'context expected after build')

				// render
					node = await instance.render()
					assert.equal(instance.status, 'rendered', 'status expected rendered after render')
					assert.isOk(node instanceof Element, 'node expected DOM Element')
			});



			it(`render output structure for ${pair.mode}/${pair.view}`, async function() {

				// insert in DOM for search mode
					if (pair.mode==='search') {
						const search_component = ui.create_dom_element({
							element_type	: 'div',
							class_name		: 'search_component',
							parent			: component_container
						})
						search_component.appendChild(node)
					}else{
						component_container.appendChild(node)
					}

				// mode-specific assertions
					if (pair.mode==='edit' && pair.view==='default') {
						// edit default: content_data with av player
						const content_data = node.querySelector('.content_data')
						assert.isOk(content_data, 'expected content_data in edit/default')
						// media_wrapper class (edit uses add_styles: ['media_wrapper'])
						assert.isOk(node.classList.contains('media_wrapper'), 'expected media_wrapper class in edit/default')
					}

					if (pair.mode==='edit' && pair.view==='line') {
						// edit line: content_data exists, no label
						const content_data = node.querySelector('.content_data')
						assert.isOk(content_data, 'expected content_data in edit/line')
					}

					if (pair.mode==='edit' && pair.view==='print') {
						// edit print: permissions forced to 1, wrapper gets disabled_component class
						assert.isOk(node.classList.contains('disabled_component'), 'expected disabled_component class in edit/print')
					}

					if (pair.mode==='edit' && pair.view==='player') {
						// edit player: wrapper with player view
						const content_data = node.querySelector('.content_data')
						assert.isOk(content_data, 'expected content_data in edit/player')
					}

					if (pair.mode==='edit' && pair.view==='viewer') {
						// edit viewer: wrapper_component with view_viewer class
						assert.isOk(node.classList.contains('view_viewer'), 'expected view_viewer class in edit/viewer')
					}

					if (pair.mode==='list' && pair.view==='default') {
						// list default: wrapper with list mode class
						assert.isOk(node.classList.contains('list'), 'expected list class in list/default')
						// media + media_wrapper classes (list adds both)
						assert.isOk(node.classList.contains('media'), 'expected media class in list/default')
						assert.isOk(node.classList.contains('media_wrapper'), 'expected media_wrapper class in list/default')
					}

					if (pair.mode==='list' && pair.view==='mini') {
						// list mini: mini wrapper
						assert.isOk(node.classList.contains('mini'), 'expected mini class in list/mini')
					}

					if (pair.mode==='list' && pair.view==='text') {
						// list text: span element
						assert.equal(node.nodeName, 'SPAN', 'expected SPAN node in list/text')
					}

					if (pair.mode==='search') {
						// search: content_data with search container
						const content_data = node.querySelector('.content_data')
						assert.isOk(content_data, 'expected content_data in search/default')
					}
			});



			it(`destroy`, async function() {

				if (instance) {
					await instance.destroy(true)
				}

				assert.equal(instance.status, 'destroyed', 'status expected destroyed after destroy')
				assert.equal(instance.node, null, 'node expected null after destroy')
			});
		});
	}//end for (mode_view_pairs)
});



describe(`COMPONENT_AV DATA OPERATIONS`, function() {

	this.timeout(10000);

	let instance	= null
	let node		= null



	it(`init → build → render (edit mode, permissions=2)`, async function() {

		const options = {
			model			: 'component_av',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'data_ops_' + Math.random()
		}

		instance = await get_instance(options)
		await instance.build(true)
		node = await instance.render()

		component_container.appendChild(node)

		assert.equal(instance.model, 'component_av', 'model expected component_av')
		assert.equal(instance.status, 'rendered', 'status expected rendered')
		assert.isOk(instance.datum, 'datum expected')
		assert.isOk(instance.context, 'context expected')
		assert.isOk(instance.data, 'data expected')
		assert.isOk(Array.isArray(instance.data.entries), 'data.entries expected array')
	});



	it(`data structure has files_info`, async function() {

		const entries = instance.data.entries || []

		if (entries.length > 0) {
			const entry = entries[0]
			assert.isOk(entry.files_info, 'entry expected files_info property')
			assert.isOk(Array.isArray(entry.files_info), 'files_info expected array')

			// each file_info should have quality
			for (const file_info of entry.files_info) {
				assert.isOk(file_info.quality, 'file_info expected quality property')
				assert.isOk(file_info.extension, 'file_info expected extension property')
			}
		}
	});



	it(`add data via change_value (set_data)`, async function() {

		// backup original data
		const original_entries = instance.data.entries || []

		// new av data value
		const new_value = element.new_value(element.new_value_params)

		const changed_data = [Object.freeze({
			action	: 'set_data',
			value	: new_value
		})]

		const response = await instance.change_value({
			changed_data	: changed_data,
			refresh			: false
		})

		assert_saved(response, 'set_data')
		assert_same_items(saved_entries(response, instance.tipo), new_value, 'the server echo')
		const stored = await stored_entries(instance)
		assert.isAbove(stored.length, 0, 'the server holds the new item')
		assert_same_items(stored, new_value, 'the stored record')
	});



	it(`change data via change_value (update)`, async function() {

		const entries = instance.data.entries || []

		// the previous case left one, so an empty array here is a failure
		assert.isAbove(entries.length, 0, 'a stored entry expected')

		// modify existing entry
		const updated_entry = {...entries[0]}
		updated_entry.original_file_name = 'updated_test_file.mp4'

		const changed_data = [Object.freeze({
			action	: 'update',
			id		: updated_entry.id || 1,
			value	: updated_entry
		})]

		const response = await instance.change_value({
			changed_data	: changed_data,
			refresh			: false
		})

		assert_saved(response, 'update')
		assert.strictEqual(
			(await stored_entries(instance))[0]?.original_file_name,
			'updated_test_file.mp4',
			'the stored record holds the updated name'
		)
	});



	it(`remove data via change_value (remove)`, async function() {

		const entries = instance.data.entries || []

		// the previous case left one, so an empty array here is a failure
		assert.isAbove(entries.length, 0, 'a stored entry expected')

		const entry_to_remove = entries[entries.length - 1]

		const changed_data = [Object.freeze({
			action	: 'remove',
			id		: entry_to_remove.id || 1,
			value	: null
		})]

		const response = await instance.change_value({
			changed_data	: changed_data,
			refresh			: false,
			remove_dialog 	: () => true
		})

		assert_saved(response, 'remove')
		assert.isFalse(
			(await stored_entries(instance)).some(el => el.id===entry_to_remove.id),
			'the stored record no longer holds the removed entry'
		)
	});



	it(`refresh rebuilds component from saved state`, async function() {

		const result = await instance.refresh()

		assert.equal(result, true, 'refresh expected true')
		assert.equal(instance.status, 'rendered', 'status expected rendered after refresh')
		assert.isOk(instance.data, 'data expected after refresh')
	});



	it(`is_empty returns boolean`, async function() {

		const result = is_empty(instance)

		assert.equal(typeof result, 'boolean', 'is_empty expected boolean')
	});



	it(`instance id is set`, async function() {

		assert.isOk(instance.id, 'instance id expected to be set')
		assert.equal(typeof instance.id, 'string', 'instance id expected string')
	});



	it(`quality available via context`, async function() {

		// quality is not always set as direct property, fallback to context.features.quality
		const quality = instance.quality || instance.context?.features?.quality
		assert.isOk(quality, 'quality expected to be available via instance or context.features')
	});



	it(`destroy after data operations`, async function() {

		if (instance) {
			await instance.destroy(true)
		}

		assert.equal(instance.status, 'destroyed', 'status expected destroyed')
		assert.equal(instance.node, null, 'node expected null after destroy')

		// clean DOM
			while (component_container.firstChild) {
				component_container.removeChild(component_container.firstChild)
			}
	});
});



describe(`COMPONENT_AV SEARCH DATA OPERATIONS`, function() {

	this.timeout(10000);

	let instance	= null
	let node		= null



	it(`init → build → render (search mode)`, async function() {

		const options = {
			model			: 'component_av',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'search',
			view			: 'default',
			id_variant		: 'search_ops_' + Math.random()
		}

		instance = await get_instance(options)
		await instance.build(true)
		node = await instance.render()

		const search_component = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'search_component',
			parent			: component_container
		})
		search_component.appendChild(node)

		assert.equal(instance.model, 'component_av', 'model expected component_av')
		assert.equal(instance.status, 'rendered', 'status expected rendered')
	});



	it(`search mode data structure`, async function() {

		assert.isOk(instance.data, 'data expected in search mode')
		assert.isOk(Array.isArray(instance.data.entries), 'data.entries expected array in search mode')
	});



	it(`destroy search instance`, async function() {

		if (instance) {
			await instance.destroy(true)
		}

		assert.equal(instance.status, 'destroyed', 'status expected destroyed')

		// clean DOM
			while (component_container.firstChild) {
				component_container.removeChild(component_container.firstChild)
			}
	});
});



describe(`COMPONENT_AV RUNNING BUILD readout (RCY-289 / RCY-293)`, function() {

	this.timeout(15000)

	const envelope = (body) => new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}})

	// a real instance; only get_record_jobs (and a stream attempt, counted) are answered here
	const with_jobs = async function(jobs, fn) {
		const instance = await get_instance({
			model: 'component_av', tipo, section_tipo, section_id, mode: 'edit', lang,
			id_variant: 'rcy289_' + Date.now() + '_' + Math.random().toString(36).slice(2)
		})
		await instance.build(true)
		instance.status = 'rendered'
		const original_fetch		= window.fetch
		const original_interval		= window.setInterval
		const original_clear		= window.clearInterval
		const live					= new Set()
		const calls					= {record_jobs: 0, job_events: 0, refresh: 0}
		window.setInterval = function(...args) {
			const id = original_interval.apply(window, args)
			live.add(id)
			return id
		}
		window.clearInterval = function(id) {
			live.delete(id)
			return original_clear.call(window, id)
		}
		window.fetch = async (url, init) => {
			let body = null
			try { body = JSON.parse(init?.body ?? 'null') } catch (_e) { body = null }
			if (body?.action === 'get_record_jobs') {
				calls.record_jobs++
				return envelope({ok: true, request_id: 'rq-289', data: true, jobs})
			}
			if (body?.action === 'get_job_events') {
				calls.job_events++
			}
			return original_fetch(url, init)
		}
		instance.refresh = async () => { calls.refresh++ }
		try {
			return await fn(instance, calls, live)
		} finally {
			window.fetch			= original_fetch
			window.setInterval		= original_interval
			window.clearInterval	= original_clear
			clearTimeout(instance.build_recheck_timer)
			if (instance.status !== 'destroyed') {
				await instance.destroy(true, true, true)
			}
			for (const id of live) original_clear.call(window, id)
		}
	}

	const running = (extra) => [{
		source: 'media', job_id: 'job_rcy289', label: 'transcode', status: 'running', progress: 10,
		started_at: new Date().toISOString(), scope: 'component',
		record: {section_tipo, section_id: Number(section_id), component_tipo: tipo, lang: null},
		...extra
	}]

	it('ownership is the explicit field, else the KEY of owner_name, never its value', function() {
		assert.isTrue(is_own_job({own: true, owner_name: 'X'}))
		assert.isFalse(is_own_job({own: false}))
		assert.isTrue(is_own_job({}), 'no owner_name key: the reader\'s own (current server contract)')
		assert.isFalse(is_own_job({owner_name: null}), 'a foreign owner whose name did not resolve is still foreign')
		assert.isFalse(is_own_job({owner_name: 'Ana'}))
	})

	it('a FOREIGN build with an unresolvable owner name takes the timed recheck: no stream, no refresh loop', async function() {
		await with_jobs(running({owner_name: null}), async (instance, calls) => {
			const node = document.createElement('div')
			await render_running_build(instance, node, () => {})
			await new Promise(r => setTimeout(r, 300))
			assert.strictEqual(calls.job_events, 0, 'the owner-only stream is never asked for')
			assert.strictEqual(calls.refresh, 0, 'no immediate re-render')
			assert.ok(instance.build_recheck_timer, 'the 10 s recheck is armed')
			assert.ok(node.querySelector('.job_progress_owner') === null, 'no name to show (null), the readout stays')
		})
	})

	it('an OWN build whose stream ends while it still runs takes the timed recheck, never an immediate refresh', async function() {
		// the owner-only stream refused or lost (a not-found frame, no frame):
		// its end is not the job's (RCY-293 — an immediate refresh re-rendered
		// straight into the same running job, a tight loop)
		await with_jobs(running({}), async (instance, calls) => {
			const followed = []
			const original_follow = instance.job_followers.follow
			instance.job_followers.follow = (job_id, handlers) => {
				followed.push(job_id)
				handlers.on_done() // the stream ended at once
			}
			try {
				await render_running_build(instance, document.createElement('div'), () => {})
				await new Promise(r => setTimeout(r, 300))
			} finally {
				instance.job_followers.follow = original_follow
			}
			assert.deepEqual(followed, ['job_rcy289'], 'the own build is followed through its stream')
			assert.strictEqual(calls.refresh, 0, 'no immediate re-render into the same running job')
			assert.strictEqual(calls.record_jobs, 2, 'the stream end asked the job list again')
			assert.ok(instance.build_recheck_timer, 'still running: the 10 s recheck is armed')
		})
	})

	it('an OWN build gone when its stream ends refreshes once', async function() {
		const jobs = running({})
		await with_jobs(jobs, async (instance, calls) => {
			const original_follow = instance.job_followers.follow
			instance.job_followers.follow = (_job_id, handlers) => {
				jobs.length = 0 // the job finished: the list no longer has it
				handlers.on_done()
			}
			try {
				await render_running_build(instance, document.createElement('div'), () => {})
				await new Promise(r => setTimeout(r, 300))
			} finally {
				instance.job_followers.follow = original_follow
			}
			assert.strictEqual(calls.refresh, 1, 'the finished build re-renders the component')
		})
	})

	it('the readout ticker is stopped by a re-render and by destroy (no interval outlives its render)', async function() {
		await with_jobs(running({owner_name: 'Ana'}), async (instance, calls, live) => {
			const before = live.size
			await render_running_build(instance, document.createElement('div'), () => {})
			assert.strictEqual(live.size, before + 1, 'one ticker')
			const first = [...live].pop()
			const first_recheck = instance.build_recheck_timer
			const original_clear_timeout = window.clearTimeout
			const cleared = []
			window.clearTimeout = (id) => { cleared.push(id); return original_clear_timeout.call(window, id) }
			try {
				await render_running_build(instance, document.createElement('div'), () => {})
			} finally {
				window.clearTimeout = original_clear_timeout
			}
			assert.ok(first_recheck && cleared.includes(first_recheck), 'the re-render cleared the previous recheck timer')
			assert.isFalse(live.has(first), 'the re-render stopped the previous ticker')
			assert.strictEqual(live.size, before + 1)
			clearTimeout(instance.build_recheck_timer)
			await instance.destroy(true, true, true)
			assert.strictEqual(live.size, before, 'destroy stopped the last one')
		})
	})
})



// @license-end
