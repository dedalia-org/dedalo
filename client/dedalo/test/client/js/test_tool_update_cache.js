// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, beforeEach, afterEach, get_label */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_UPDATE_CACHE
 * Client-side coverage for the bulk cache-regeneration tool.
 *
 * The tool's deeper build/render path needs a host section/caller plus a live
 * server round-trip (get_components_list) to populate components_list, neither of
 * which is guaranteed in the headless harness. This suite therefore asserts the
 * reliable, fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 * Layer 2 (below): following a run whose stream is cut or refused.
 */

import {data_manager} from '../../../core/common/js/data_manager.js'
import {reset_error_dispatch_state, set_relogin_renderer_for_test } from '../../../core/common/js/error_dispatch.js'
import {update_process_status} from '../../../tools/tool_update_cache/js/render_tool_update_cache.js'
import {tool_update_cache} from '../../../tools/tool_update_cache/js/tool_update_cache.js'
import {follow_scripted_job, session_refused_frame} from './acquisition_harness.js'



describe('TOOL_UPDATE_CACHE CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_update_cache, 'function', 'expected tool_update_cache to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_update_cache()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.caller, null, 'expected caller null')
		// tool-specific seeded properties
		assert.deepEqual(instance.selected_tipos, [], 'expected selected_tipos empty array')
		assert.deepEqual(instance.regenerate_options, {}, 'expected regenerate_options empty object')
		assert.deepEqual(instance.components_list, [], 'expected components_list empty array')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_update_cache.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_update_cache.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_update_cache.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_update_cache
		assert.equal(typeof tool_update_cache.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_update_cache.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_update_cache.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_update_cache.prototype.get_components_list, 'function', 'expected get_components_list defined')
		assert.equal(typeof tool_update_cache.prototype.update_cache, 'function', 'expected update_cache defined')
	})

})



/**
* FOLLOWING A REGENERATION (RDA-1016): only the job's own end is reported as the end. A cut
* stream, or one refused for the session, keeps the handle and says the job may be running.
*/
describe('TOOL_UPDATE_CACHE FOLLOWS ITS RUN', function() {

	const LOCAL_ID = 'zz_update_cache_follow_test'
	let restore_relogin

	beforeEach(function() {
		restore_relogin = set_relogin_renderer_for_test(() => { throw new Error('test: no relogin overlay') })
	})
	afterEach(async function() {
		restore_relogin()
		reset_error_dispatch_state()
		await data_manager.delete_local_db_data(LOCAL_ID, 'status')
	})

	const follow = async (frames) => {
		const container = document.createElement('div')
		const button = document.createElement('button')
		await follow_scripted_job(frames, () => update_process_status({
			pid							: 4242,
			pfile						: 'zz_update_cache_job.json',
			local_db_id					: LOCAL_ID,
			container,
			button,
			components_list_container	: document.createElement('div'),
			self						: new tool_update_cache()
		}))
		const handle = await data_manager.get_local_db_data(LOCAL_ID, 'status')
		return {container, button, pfile : handle?.value?.pfile ?? null}
	}

	it('a cut stream and a refused session keep the handle, say so, and report no end', async function() {
		for (const frames of [[{is_running : true, data : {msg : 'Regenerating'}}], [session_refused_frame()]]) {
			const {container, button, pfile} = await follow(frames)
			assert.equal(pfile, 'zz_update_cache_job.json')
			assert.include(container.textContent, get_label.process_may_be_running || 'The process may still be running on the server.')
			assert.notInclude(container.textContent, 'Process completed')
			assert.equal(button.classList.contains('loading'), false, 'expected the submit button free')
		}
	})

	it('the end of the run deletes it', async function() {
		const {pfile} = await follow([{is_running : false, total_time : 2, errors : [], data : {ok : true, data : {summary : 'Done'}}}])
		assert.equal(pfile, null)
	})
})

// @license-end
