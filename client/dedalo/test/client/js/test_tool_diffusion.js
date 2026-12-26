// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_DIFFUSION
 * Client-side coverage for the diffusion tool.
 *
 * The tool's deeper build/render path fires live API requests to the Bun
 * diffusion server (get_diffusion_info / get_engine_advisory / list_processes)
 * and needs a host section with diffusion targets, neither of which is available
 * in the headless harness. This suite therefore asserts the reliable, fixture-free
 * contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {data_manager} from '../../../core/common/js/data_manager.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {render_container_bottom, render_skip_publication_state_check} from '../../../tools/tool_diffusion/js/render_tool_diffusion.js'
import {tool_diffusion} from '../../../tools/tool_diffusion/js/tool_diffusion.js'



describe('TOOL_DIFFUSION CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_diffusion, 'function', 'expected tool_diffusion to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_diffusion()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.caller, null, 'expected caller null')
		// tool-specific null-seeded state
		assert.equal(instance.diffusion_info, null, 'expected diffusion_info null')
		assert.equal(instance.bun_status, null, 'expected bun_status null')
		// optional options object seeded by the constructor
		assert.equal(typeof instance.additions_options, 'object', 'expected additions_options object')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_diffusion.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_diffusion.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_diffusion.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_diffusion
		assert.equal(typeof tool_diffusion.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_diffusion.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_diffusion.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_diffusion.prototype.get_diffusion_info, 'function', 'expected get_diffusion_info defined')
		assert.equal(typeof tool_diffusion.prototype.export, 'function', 'expected export defined')
		assert.equal(typeof tool_diffusion.prototype.get_active_processes, 'function', 'expected get_active_processes defined')
		assert.equal(typeof tool_diffusion.prototype.on_close_actions, 'function', 'expected on_close_actions defined')
		// get_engine_advisory, NOT the PHP-era `get_diffusion_status`: WC-076 moved
		// the engine INSIDE the server process, and the advisory replaced the
		// daemon-status call. No client method ever carried the old name.
		assert.equal(typeof tool_diffusion.prototype.get_engine_advisory, 'function', 'expected get_engine_advisory defined')
		assert.equal(typeof tool_diffusion.prototype.retry_pending_deletions, 'function', 'expected retry_pending_deletions defined')
	})

	describe('skip_publication_state_check is a one-run strict boolean (RCX-039)', function() {

		it('a new instance starts disarmed (false, not undefined, not 1)', function() {
			const instance = new tool_diffusion()
			assert.strictEqual(instance.skip_publication_state_check, false)
		})

		it('take_ sends true only for true, then disarms the state and the box', function() {
			const instance	= new tool_diffusion()
			const box		= document.createElement('input')
			box.type		= 'checkbox'
			box.checked		= true
			instance.skip_publication_state_check_node	= box
			instance.skip_publication_state_check		= true

			assert.strictEqual(instance.take_skip_publication_state_check(), true, 'armed run sends true')
			assert.strictEqual(instance.skip_publication_state_check, false, 'state disarmed after the send')
			assert.strictEqual(box.checked, false, 'box unchecked after the send')
			assert.strictEqual(instance.take_skip_publication_state_check(), false, 'second run is not armed')
		})

		it('a legacy number / string / restored value never arms a run', function() {
			const instance = new tool_diffusion()
			for (const legacy of [1, '1', 'true', {}, undefined, null]) {
				instance.skip_publication_state_check = legacy
				assert.strictEqual(instance.take_skip_publication_state_check(), false, `value ${JSON.stringify(legacy)} must not arm`)
			}
		})

		it('export sends exactly true once, then false on the next run', async function() {
			const instance = new tool_diffusion()
			instance.caller = { mode: 'edit', section_tipo: 'test3', section_id: 1, rqo: {}, id: 'w12_diffusion_caller', model: 'section' }
			const sent = []
			const original = data_manager.request_stream
			// capture the rqo; nothing reaches the server (no run is started)
			data_manager.request_stream = async function(options) {
				sent.push(options.body.options.skip_publication_state_check)
				return null
			}
			try {
				instance.skip_publication_state_check = true
				await instance.export({ item: { element_tipo: 'test3', diffusion_tipo: 'test3' } })
				await instance.export({ item: { element_tipo: 'test3', diffusion_tipo: 'test3' } })
			} finally {
				data_manager.request_stream = original
			}
			assert.deepEqual(sent, [true, false], 'armed once: first run true, second run false')
		})

		it('the box: only a global admin sees it, the legacy memory is purged, checking arms a strict true', function() {
			const original_admin = page_globals.is_global_admin
			const LEGACY = 'diffusion_skip_publication_state'
			const original_legacy = window.localStorage.getItem(LEGACY)
			try {
				// non-admin: no box, legacy key gone, disarmed
				page_globals.is_global_admin = false
				window.localStorage.setItem(LEGACY, '1')
				const plain = new tool_diffusion()
				plain.get_tool_label = () => null
				plain.skip_publication_state_check = true
				const parent_plain = document.createElement('div')
				assert.strictEqual(render_skip_publication_state_check(plain, parent_plain), null)
				assert.strictEqual(parent_plain.querySelector('.skip_publication_state_check_input'), null, 'no box for a non-admin')
				assert.strictEqual(window.localStorage.getItem(LEGACY), null, 'legacy key purged')
				assert.strictEqual(plain.skip_publication_state_check, false, 'disarmed on open')

				// admin: box offered unchecked, legacy key purged, checking arms TRUE
				page_globals.is_global_admin = true
				window.localStorage.setItem(LEGACY, '1')
				const admin = new tool_diffusion()
				admin.get_tool_label = () => null
				const parent_admin = document.createElement('div')
				const box = render_skip_publication_state_check(admin, parent_admin)
				assert.ok(parent_admin.querySelector('.skip_publication_state_check_input'), 'box offered to a global admin')
				assert.strictEqual(box.checked, false, 'starts unchecked')
				assert.strictEqual(window.localStorage.getItem(LEGACY), null, 'legacy key purged')
				box.checked = true
				box.dispatchEvent(new Event('change'))
				assert.strictEqual(admin.skip_publication_state_check, true, 'armed as the boolean true')
				box.checked = false
				box.dispatchEvent(new Event('change'))
				assert.strictEqual(admin.skip_publication_state_check, false)
			} finally {
				page_globals.is_global_admin = original_admin
				if (original_legacy===null) {
					window.localStorage.removeItem(LEGACY)
				} else {
					window.localStorage.setItem(LEGACY, original_legacy)
				}
			}
		})
	})



	// WC-2026-12-18-diffusion-follow-stream-lifetime-and-cap. The REAL panel and data_manager;
	// only the wire (window.fetch) answers here.
	describe('a followed run outlives its stream', function() {

		const PROCESS = 'zz_run_1'
		const frame = (extra) => ({ process_id: PROCESS, is_running: true, started_at: 1, data: { msg: 'zz step', counter: 1, total: 9 }, total_time: '1 sec', errors: [], ...extra })
		const stream_of = (...frames) => new Response(
			new Blob(frames.map(el => `data:\n${JSON.stringify(el)}\n\n`)).stream(),
			{ status: 200, headers: { 'Content-Type': 'text/event-stream' } }
		)
		const refusal = () => new Response(JSON.stringify({
			ok: false, request_id: 'zz', error: { code: 'diffusion.too_many_streams', label_key: 'error_diffusion_too_many_streams', message: 'zz too many', category: 'limit', details: { limit: 4 } }
		}), { status: 429, headers: { 'Content-Type': 'application/json' } })

		/** Opens the panel of a running process; `answers` are the streams' responses, in order. */
		const follow = async function(answers, {connected=true, processes=[{ process_id: PROCESS, started_at: 1 }]}={}) {
			const instance = new tool_diffusion()
			instance.get_tool_label = () => null
			instance.active_processes = processes
			const followed = []
			const original_fetch = window.fetch
			window.fetch = async function(url, init) {
				const body = JSON.parse(init?.body ?? '{}')
				if (body.action!=='get_process_status') {
					return original_fetch.call(window, url, init)
				}
				followed.push(body.process_id)
				return answers[followed.length-1]?.() ?? refusal()
			}
			const lock_items = []
			const panel = render_container_bottom(instance, { tipo: 'test3', element_tipo: 'test3', section_tipo: 'test3', type: 'sql', label: 'zz' }, lock_items, PROCESS)
			if (connected) {
				document.body.appendChild(panel)
			}
			const button = panel.querySelector('.publication_button')
			assert.isTrue(button.classList.contains('loading'), 'locked while following')
			for (let i = 0; i < 100 && (button.classList.contains('loading') || followed.length < answers.length); i++) {
				await new Promise(resolve => setTimeout(resolve, 10))
			}
			window.fetch = original_fetch
			panel.remove()
			return { followed, button, panel }
		}

		it('a reconnect frame reopens the stream of the same run until the run ends', async function() {
			const { followed, button, panel } = await follow([
				() => stream_of(frame(), frame({ reconnect: true })),
				() => stream_of(frame({ reconnect: true })),
				() => stream_of(frame({ is_running: false, data: { msg: 'zz finished', counter: 9, total: 9 } }))
			])
			assert.deepEqual(followed, [PROCESS, PROCESS, PROCESS])
			assert.isFalse(button.classList.contains('loading'), 'unlocked at the end of the run')
			assert.include(panel.textContent, 'zz finished')
			assert.lengthOf(panel.querySelectorAll('.msg_node'), 1, 'one panel, not one per stream')
		})

		it('a panel opened again follows the run the server says is running (RDA-1306)', async function() {
			const original_fetch = window.fetch
			const running = { process_id: PROCESS, is_running: true, started_at: 1 }
			window.fetch = async () => new Response(JSON.stringify({ ok: true, request_id: 'zz', data: { processes: [running] } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
			let processes = null
			try {
				processes = await new tool_diffusion().get_active_processes()
			} finally {
				window.fetch = original_fetch
			}
			assert.deepEqual(processes, [running], 'what list_processes answered')
			const { followed } = await follow([() => stream_of(frame({ is_running: false }))], { processes })
			assert.deepEqual(followed, [PROCESS])
		})

		it('runs that already ended show their last report: no stream, no error announced', async function() {
			const instance = new tool_diffusion()
			instance.get_tool_label = () => null
			const ids = [1, 2, 3, 4, 5].map(n => 'zz_ended_' + n)
			instance.active_processes = ids.map((process_id, i) => frame({
				process_id,
				is_running	: false,
				data		: { msg: 'zz ended ' + process_id, counter: 1, total: 9 },
				error		: i===0 ? { code: 'diffusion.too_many_streams', message: 'zz failed', category: 'limit', details: {} } : undefined
			}))
			const requests	= []
			const announced	= []
			const token		= event_manager.subscribe('notification', (msg) => announced.push(msg))
			const original_fetch = window.fetch
			window.fetch = async function(url, init) {
				requests.push(JSON.parse(init?.body ?? '{}').action)
				return refusal()
			}
			const panels = []
			try {
				for (const process_id of ids) {
					const panel = render_container_bottom(instance, { tipo: 'test3', element_tipo: 'test3', section_tipo: 'test3', type: 'sql', label: 'zz' }, [], process_id)
					document.body.appendChild(panel)
					panels.push(panel)
				}
				await new Promise(resolve => setTimeout(resolve, 100))
				assert.notInclude(requests, 'get_process_status', 'nothing to follow')
				assert.deepEqual(announced, [], 'an old failure is not announced again')
				for (const [i, panel] of panels.entries()) {
					assert.include(panel.textContent, 'zz ended ' + ids[i], 'its own report')
					assert.isFalse(panel.querySelector('.publication_button').classList.contains('loading'), 'free to publish')
				}
			} finally {
				window.fetch = original_fetch
				event_manager.unsubscribe(token)
				panels.forEach(panel => { panel.remove() })
			}
		})

		it('a stream cut while the run goes on says the run may still be running, and keeps Stop (RDF-39)', async function() {
			const { button, panel } = await follow([() => stream_of(frame())])
			assert.isFalse(button.classList.contains('loading'), 'unlocked')
			assert.lengthOf(panel.querySelectorAll('.stream_not_opened'), 1, 'said once')
			const stop = panel.querySelector('.button_stop_process')
			assert.isNotNull(stop)
			assert.isFalse(stop.classList.contains('hide'), 'the run can still be stopped')
			assert.isNull(panel.querySelector('.spinner'))
		})

		it('a refused stream unlocks the panel and says why', async function() {
			const { followed, button, panel } = await follow([refusal])
			assert.lengthOf(followed, 1, 'a refusal is not retried')
			assert.isFalse(button.classList.contains('loading'), 'unlocked')
			const message = panel.querySelector('.stream_not_opened')
			assert.isNotNull(message, 'the refusal is in the panel')
			assert.isAbove(message.textContent.length, 10)
			assert.include(message.textContent, '4', 'the limit is named')
			assert.lengthOf(panel.querySelectorAll('.stream_not_opened'), 2, 'and that the run may still be running')
		})

		it('a panel that is gone is not followed any more', async function() {
			const { followed } = await follow([() => stream_of(frame({ reconnect: true }))], { connected: false })
			assert.lengthOf(followed, 1)
		})
	})

})

// @license-end
