// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_POSTERFRAME
 * Client-side coverage for the posterframe extraction tool.
 *
 * The tool's deeper render/build path needs a host section with a configured
 * component_av / component_3d main_element (resolved from tool_config.ddo_map),
 * plus a live AV player and the server-side FFmpeg pipeline, none of which is
 * guaranteed in the headless harness. This suite therefore asserts the reliable,
 * fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {tool_posterframe} from '../../../tools/tool_posterframe/js/tool_posterframe.js'



describe('TOOL_POSTERFRAME CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_posterframe, 'function', 'expected tool_posterframe to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_posterframe()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common + tool-specific properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.main_element, null, 'expected main_element null')
		assert.equal(instance.caller, null, 'expected caller null')
		// tool-specific allowed-models allow-list seeded in the constructor
		assert.ok(Array.isArray(instance.ar_allowed), 'expected ar_allowed array')
		assert.ok(instance.ar_allowed.includes('component_av'), 'expected component_av allowed')
		assert.ok(instance.ar_allowed.includes('component_3d'), 'expected component_3d allowed')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_posterframe.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_posterframe.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_posterframe.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_posterframe
		assert.equal(typeof tool_posterframe.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_posterframe.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_posterframe.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_posterframe.prototype.create_posterframe, 'function', 'expected create_posterframe defined')
		assert.equal(typeof tool_posterframe.prototype.delete_posterframe, 'function', 'expected delete_posterframe defined')
		assert.equal(typeof tool_posterframe.prototype.get_ar_identifying_image, 'function', 'expected get_ar_identifying_image defined')
		assert.equal(typeof tool_posterframe.prototype.create_identifying_image, 'function', 'expected create_identifying_image defined')
	})

	it('a capture that did not happen leaves the posterframe preview as it is (RDA-310)', async function() {
		const tool = new tool_posterframe()
		tool.main_element = {model: 'component_3d', data: {posterframe_url: '/zz/still.jpg'}}
		tool.get_ar_identifying_image = async () => []
		tool.get_tool_label = () => null
		const content_data	= await tool.edit({render_level: 'content'})
		tool.node			= {content_data}
		const image		= content_data.querySelector('.image_posterframe')
		const button	= content_data.querySelector('.create_posterframe')
		const press		= async (result) => {
			tool.create_posterframe = async () => result
			button.click()
			await new Promise(resolve => setTimeout(resolve, 0))
		}

		const before = image.src
		await press(false)
		assert.equal(image.src, before, 'cancelled or failed: the same still')
		await press(true)
		assert.notEqual(image.src, before, 'replaced: the new still is asked for')
		assert.ok(image.src.includes('/zz/still.jpg'), 'never the placeholder')
	})

	it('an identifying image without a player says so and leaves the panel usable (RDA-737)', async function() {
		const tool = new tool_posterframe()
		tool.main_element = {model: 'component_av', data: {posterframe_url: '/zz/still.jpg'}}
		tool.get_ar_identifying_image = async () => [{section_id: 1, label: 'zz'}]
		tool.get_tool_label = () => null
		const asked = []
		tool.create_identifying_image = async (item, time) => asked.push(time)
		const content_data	= await tool.edit({render_level: 'content'})
		tool.node			= {content_data}
		await new Promise(resolve => setTimeout(resolve, 0))
		const press = async () => {
			content_data.querySelector('.create_identifying_image').click()
			await new Promise(resolve => setTimeout(resolve, 0))
		}
		const messages		= []
		const real_alert	= window.alert
		window.alert		= (text) => messages.push(text)
		try {
			await press()
			assert.equal(messages.length, 1, 'the operator is told')
			assert.deepEqual(asked, [], 'nothing is sent')
			assert.equal(content_data.classList.contains('loading'), false, 'no player: not locked')
		} finally {
			window.alert = real_alert
		}
	})

})

// @license-end
