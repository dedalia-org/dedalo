// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, after, assert, page_globals */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_NUMISDATA_EPIGRAPHY
 * Client-side coverage for the numismatic-epigraphy transcription tool.
 *
 * The tool's deeper render/open path needs a live host section, a configured
 * ddo_map ontology, and the loaded component instances resolved from
 * self.ar_instances, none of which are guaranteed in the headless harness. This
 * suite therefore asserts the reliable, fixture-free contract that every tool
 * shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {delete_instances, get_instance } from '../../../core/common/js/instances.js'
import {mirror_portal_text_nodes, portal_locators} from '../../../tools/tool_numisdata_epigraphy/js/render_tool_numisdata_epigraphy.js'
import {tool_numisdata_epigraphy} from '../../../tools/tool_numisdata_epigraphy/js/tool_numisdata_epigraphy.js'



describe('TOOL_NUMISDATA_EPIGRAPHY CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_numisdata_epigraphy, 'function', 'expected tool_numisdata_epigraphy to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_numisdata_epigraphy()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common + tool-specific properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.ar_instances, null, 'expected ar_instances null')
		assert.equal(instance.status, null, 'expected status null')
		assert.equal(instance.caller, null, 'expected caller null')
		assert.equal(instance.media_component, null, 'expected media_component null')
		assert.equal(instance.epigraphy, null, 'expected epigraphy null')
		assert.equal(instance.relation_list, null, 'expected relation_list null')
		// events_tokens is seeded as an empty array
		assert.ok(Array.isArray(instance.events_tokens), 'expected events_tokens array')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_numisdata_epigraphy.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_numisdata_epigraphy.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_numisdata_epigraphy.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_numisdata_epigraphy
		assert.equal(typeof tool_numisdata_epigraphy.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_numisdata_epigraphy.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_numisdata_epigraphy.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_numisdata_epigraphy.prototype.get_component, 'function', 'expected get_component defined')
		assert.equal(typeof tool_numisdata_epigraphy.prototype.get_relations, 'function', 'expected get_relations defined')
		assert.equal(typeof tool_numisdata_epigraphy.prototype.get_user_tools, 'function', 'expected get_user_tools defined')
	})

	// RCX-175: the legend / design / symbol / mark text mirrors read the portal's
	// locators from `data.value`, a key the engine never sends (WC-001), so the
	// panel stayed blank and emptied after every save. The reader is checked
	// against a REAL built portal on the suite server (test3 / test80).
	describe('portal_locators (WC-001 entries)', function() {

		after(function() { delete_instances({tipo: 'test80', section_tipo: 'test3', id_variant: 'w12_epigraphy'}) })

		it('reads a real portal\'s entries, which is where the locators are', async function() {
			const portal = await get_instance({
				model: 'component_portal', tipo: 'test80', section_tipo: 'test3', section_id: 1,
				mode: 'edit', lang: page_globals?.dedalo_data_nolan ?? 'lg-nolan', id_variant: 'w12_epigraphy'
			})
			await portal.build(true)
			assert.isArray(portal.data?.entries, 'the served data item carries entries')
			assert.isUndefined(portal.data?.value, 'and no pre-WC-001 value key')
			assert.strictEqual(portal_locators(portal), portal.data.entries)
		})

		it('no instance or no data reads as no locators', function() {
			assert.deepEqual(portal_locators(null), [])
			assert.deepEqual(portal_locators({data: {entries: null}}), [])
			assert.deepEqual(portal_locators({data: {value: [{section_id: '1'}]}}), [], 'a value key is not read')
		})
	})


	// RCZ-209: every locator and every overlapping call shared ONE instance slot, so
	// loading the next text destroyed the instance behind a text already on screen.
	describe('mirror instances live as long as their nodes (RCZ-209)', function() {

		const make_tool = () => Object.assign(new tool_numisdata_epigraphy(), {
			model		: 'tool_numisdata_epigraphy',
			ar_instances	: [],
			tool_config	: {ddo_map: [{role: 'legend_text', model: 'component_input_text', tipo: 'test52', mode: 'edit'}]},
			get_tool_label	: () => 'Used in'
		})
		const portal = (...ids) => ({data: {entries: ids.map((id) => ({section_tipo: 'test3', section_id: String(id)}))}})
		const run = (tool, node, caller) => mirror_portal_text_nodes(tool, {caller, node, role: 'legend_text', name: 'obverse_legend_text'})
		const check = (tool, node, count) => {
			assert.equal(node.children.length, count)
			assert.equal(tool.ar_instances.length, count, 'one live instance per text shown, none left over')
			for (const child of node.children) {
				const instance = tool.ar_instances.find((el) => el.node===child)
				assert.ok(instance, 'the text on screen has its instance')
				assert.notEqual(instance.status, 'destroyed')
				assert.isNotNull(instance.data, 'which can record an edit')
			}
		}

		it('two legends, then overlapping saves, then a removal', async function() {
			const tool = make_tool()
			const node = document.createElement('div')
			try {
				assert.isTrue(await run(tool, node, portal(1, 2)))
				check(tool, node, 2)
				const old = [...tool.ar_instances]

				const applied = await Promise.all([run(tool, node, portal(1, 2)), run(tool, node, portal(1, 2)), run(tool, node, portal(2, 1))])
				assert.deepEqual(applied, [false, false, true])
				check(tool, node, 2)
				assert.isTrue(old.every((el) => el.status==='destroyed'), 'the replaced ones are retired')

				await run(tool, node, portal(2))
				check(tool, node, 1)
			} finally {
				await Promise.all(tool.ar_instances.map((el) => el.destroy(true, true, true)))
			}
		})
	})
})

// @license-end
