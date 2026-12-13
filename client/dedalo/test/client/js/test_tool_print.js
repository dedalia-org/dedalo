// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_PRINT
 * Client-side coverage for the visual print-layout tool.
 *
 * The tool's deeper render/open path needs a live caller section (to build its
 * rqo / sqo), a resolved preview record and the lazily-imported flow/canvas
 * engine, none of which is guaranteed in the headless harness. This suite
 * therefore asserts the reliable, fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {clear_create_holds} from '../../../core/common/js/unknown_outcome.js'
import {create_new_layout, LAYOUTS_SECTION_TIPO} from '../../../tools/tool_print/js/print_layout_presets.js'
import {create_feedback} from '../../../tools/tool_print/js/render_tool_print.js'
import {tool_print} from '../../../tools/tool_print/js/tool_print.js'



describe('TOOL_PRINT CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_print, 'function', 'expected tool_print to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_print()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common + tool-specific properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.source, null, 'expected source null')
		assert.equal(instance.sqo, null, 'expected sqo null')
		assert.equal(instance.target_section_tipo, null, 'expected target_section_tipo null')
		assert.equal(instance.preview_section_id, null, 'expected preview_section_id null')
		assert.equal(instance.layout, null, 'expected layout null')
		assert.equal(instance.print_root, null, 'expected print_root null')
		assert.equal(instance.canvas_container, null, 'expected canvas_container null')
		assert.equal(instance.current_template_id, null, 'expected current_template_id null')
		// documented non-null seeds
		assert.equal(instance.fill_mode, false, 'expected fill_mode false')
		assert.equal(instance.dirty, false, 'expected dirty false')
		assert.equal(instance.zoom, 1, 'expected zoom 1')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_print.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_print.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_print.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_print
		assert.equal(typeof tool_print.prototype.edit, 'function', 'expected edit wired')
		// reused common helpers
		assert.equal(typeof tool_print.prototype.get_section_elements_context, 'function', 'expected get_section_elements_context wired')
		assert.equal(typeof tool_print.prototype.calculate_component_path, 'function', 'expected calculate_component_path wired')
		assert.equal(typeof tool_print.prototype.on_dragstart, 'function', 'expected on_dragstart wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_print.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_print.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_print.prototype.get_section_id, 'function', 'expected get_section_id defined')
		assert.equal(typeof tool_print.prototype.get_record_ids, 'function', 'expected get_record_ids defined')
		assert.equal(typeof tool_print.prototype.mark_dirty, 'function', 'expected mark_dirty defined')
		assert.equal(typeof tool_print.prototype.on_close_actions, 'function', 'expected on_close_actions defined')
	})

})



// RCY-288 review: a creating door that goes on to WRITE this gesture's data
// into the created record must never write it into an EARLIER attempt's record
// (a replayed hold, answered by the ledger): the operator may have used that
// record since, and the notice says this action created nothing. The print
// layout door stands for the class (census: client_unknown_outcome_save).
describe('TOOL_PRINT create_new_layout: an EARLIER creation is never written into', function() {

	this.timeout(15000)

	const envelope = (status, body) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
	const parse = (init) => {
		try { return JSON.parse(init?.body ?? 'null') } catch (_e) { return null }
	}
	const fake_self = { target_section_tipo : ['test3'] }

	it('a replay the ledger answers from the earlier call writes NOTHING into that record', async function() {

		const original_fetch = window.fetch
		const creates = []
		const writes = []
		window.fetch = async (url, init) => {
			const body = parse(init)
			if (body?.action==='create' && body?.source?.section_tipo===LAYOUTS_SECTION_TIPO) {
				// the automatic settle's probe: still running, the hold stays
				if (body.idempotency_probe===true) {
					return envelope(409, {ok: false, request_id: 'rq-lp', ledger_generation: 'gen-l', error: {code: 'idempotency.in_progress', message: 'in_progress', retryable: false}})
				}
				creates.push(body)
				return creates.length===1
					? envelope(409, {ok: false, request_id: 'rq-l1', ledger_generation: 'gen-l', error: {code: 'idempotency.in_progress', message: 'in_progress', retryable: false}})
					: envelope(200, {ok: true, request_id: 'rq-l2', ledger_generation: 'gen-l', idempotent_replay: true, data: 987654})
			}
			if (body?.action==='save') {
				writes.push(body)
				return envelope(200, {ok: true, request_id: 'rq-lw', data: null})
			}
			// a read of the earlier record (the door building its component) is
			// recorded and served for real, as the CONTROL's read is
			if (JSON.stringify(body ?? '').includes('987654')) {
				writes.push(body)
			}
			return original_fetch(url, init)
		}
		try {
			assert.isFalse(await create_new_layout({ self: fake_self, name: 'rcy288 earlier', layout: {} }), 'unknown outcome: held')
			assert.isNull(await create_new_layout({ self: fake_self, name: 'rcy288 later', layout: {} }), 'the earlier record is not this gesture\'s: null, not the false of a failure (no \u2715 Error)')
			assert.lengthOf(creates, 2)
			assert.strictEqual(creates[1].idempotency_key, creates[0].idempotency_key, 'replayed under its key')
			assert.deepEqual(writes, [], 'nothing read for, or written into, the earlier record')
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
		}
	})

	it('the Save button says nothing for the earlier record (the page notice does), an error for a failure, saved for a record', function() {
		assert.strictEqual(create_feedback(null), 'none', 'no \u2715 Error beside the earlier-record notice')
		assert.strictEqual(create_feedback(false), 'error')
		assert.strictEqual(create_feedback('876543'), 'ok')
	})

	it('CONTROL: a fresh creation writes its layout into its own record', async function() {

		const original_fetch = window.fetch
		const writes = []
		window.fetch = async (url, init) => {
			const body = parse(init)
			if (body?.action==='create' && body?.source?.section_tipo===LAYOUTS_SECTION_TIPO) {
				return envelope(200, {ok: true, request_id: 'rq-l3', ledger_generation: 'gen-l', data: 876543})
			}
			if (body?.action==='save') {
				writes.push(body)
				return envelope(200, {ok: true, request_id: 'rq-l4', data: null})
			}
			return original_fetch(url, init)
		}
		try {
			assert.strictEqual(await create_new_layout({ self: fake_self, name: 'rcy288 fresh', layout: {} }), 876543)
			assert.lengthOf(writes, 1, 'the layout blob is saved')
			assert.include(JSON.stringify(writes[0]), '876543', 'into its own record')
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
		}
	})
})

// @license-end
