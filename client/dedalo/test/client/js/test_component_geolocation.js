// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals, L, DEDALO_CORE_URL */
/*eslint no-undef: "error"*/

import { elements } from './elements.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {is_empty, component_common} from '../../../core/component_common/js/component_common.js'
import {ui} from '../../../core/common/js/ui.js'
import {get_unsaved_instances} from '../../../core/common/js/events.js'

// what change_value publishes for a pick: the caller's last entry was just added
const PICK = [{ action : 'insert', id : null }]

// (!) a stubbed ui.confirm left behind by a FAILED test (its restore() never ran) would
// answer every later dialog of the page: put the real one back after every test
const original_ui_confirm = ui.confirm
afterEach(function() {
	ui.confirm = original_ui_confirm
})



// element options for component_geolocation
	const element = elements.find(el => el.model==='component_geolocation')
	if (!element) {
		console.error('Error: component_geolocation not found in elements');
	}

	const section_tipo	= element.section_tipo
	const section_id	= element.section_id
	const tipo			= element.tipo  // test100
	const lang			= element.lang



// DOM containers
	const container = document.getElementById('content');

	const component_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'component_container',
		parent			: container
	})



// mode/view matrix for component_geolocation
// edit: default, line, print
// list: default, mini, text
// search: default
	const mode_view_pairs = [
		{ mode: 'edit',	view: 'default'	},
		{ mode: 'edit',	view: 'line'	},
		{ mode: 'edit',	view: 'print'	},
		{ mode: 'list',	view: 'default'	},
		{ mode: 'list',	view: 'mini'	},
		{ mode: 'list',	view: 'text'	},
		{ mode: 'search',view: 'default'	}
	]



// HELPERS (shared by the empty-record suites)

	/**
	* BUILD_EMPTY_INSTANCE
	* Builds an edit instance and forces the engine's empty shape (WC-001 `entries: []`)
	* so the suites below assert the "record has no stored geolocation" contract on a
	* real element (test100) without depending on a second, unstored fixture record.
	* @param {string} id_variant
	* @returns {Promise<Object>} built (not rendered) instance with data.entries = []
	*/
	const build_empty_instance = async function(id_variant) {

		const instance = await get_instance({
			model			: 'component_geolocation',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: id_variant + '_' + Math.random()
		})
		await instance.build(true)

		// the engine's empty shape: a record with no stored geolocation
		instance.data.entries	= []
		instance.permissions	= 2

		return instance
	}//end build_empty_instance


	/**
	* STUB_CHANGE_VALUE
	* Replaces change_value with a counting stub. Keeps the interaction tests
	* client-only: no save request, no write to the shared test3 record.
	* @param {Object} instance
	* @returns {Object} spy: {calls:Array, restore:Function}
	*/
	const stub_change_value = function(instance) {

		const original	= instance.change_value
		const calls		= []

		instance.change_value = function(options) {
			calls.push(options)
			return Promise.resolve(true)
		}

		return {
			calls	: calls,
			restore	: () => { instance.change_value = original }
		}
	}//end stub_change_value


	/**
	* Replaces ui.confirm with a recorded answer: `true` is the user's Replace, `false`
	* their Keep. `null` means the dialog must NOT open: a call fails the test (and
	* answers false, so nothing is saved by mistake).
	*/
	const stub_confirm = function(answer) {

		const original	= ui.confirm
		const calls		= []

		ui.confirm = function(options) {
			calls.push(options)
			if (answer===null) {
				throw new Error('ui.confirm expected NOT to be called')
			}
			return Promise.resolve(answer)
		}

		return {
			calls	: calls,
			restore	: () => { ui.confirm = original }
		}
	}//end stub_confirm


	/** Flush pending microtasks/timers so click handlers settle before asserting. */
	const tick = () => new Promise(resolve => setTimeout(resolve, 0))


	/** Explicit, sized map container — lazy_in_viewport is not deterministic under the runner. */
	const create_map_holder = function(parent, key=0) {

		const map_holder = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'leaflet_map',
			dataset			: { key : key },
			parent			: parent
		})
		map_holder.style.width	= '400px'
		map_holder.style.height	= '300px'

		return map_holder
	}//end create_map_holder



describe(`COMPONENT_GEOLOCATION LIFECYCLE`, function() {

	this.timeout(15000);



	// LIFECYCLE TESTS: init, build, render, destroy across all mode/view pairs
	for (let i = 0; i < mode_view_pairs.length; i++) {

		const pair = mode_view_pairs[i]

		describe(`${pair.mode} / ${pair.view}`, function() {

			let instance = null
			let node	 = null

			it(`init → build → render`, async function() {

				const options = {
					model			: 'component_geolocation',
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

					assert.equal(instance.model, 'component_geolocation', 'model expected component_geolocation')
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
						// edit default: content_value, map_inputs, leaflet_map
						assert.isOk(node.querySelector('.content_value'), 'expected content_value in edit/default')
						assert.isOk(node.querySelector('.map_inputs'), 'expected map_inputs in edit/default')
						assert.isOk(node.querySelector('.leaflet_map'), 'expected leaflet_map in edit/default')
						// inputs: lat, lon, zoom, alt
						assert.isOk(node.querySelector('.geo_active_input.lat'), 'expected lat input in edit/default')
						assert.isOk(node.querySelector('.geo_active_input.lon'), 'expected lon input in edit/default')
						assert.isOk(node.querySelector('.geo_active_input.zoom'), 'expected zoom input in edit/default')
						assert.isOk(node.querySelector('.altitude'), 'expected alt input in edit/default')
						// buttons: save, fullscreen, refresh
						assert.isOk(node.querySelector('.buttons_container'), 'expected buttons_container in edit/default')
					}

					if (pair.mode==='edit' && pair.view==='line') {
						// edit line: content_data exists, view_line class
						assert.isOk(node.querySelector('.content_data'), 'expected content_data in edit/line')
						assert.isOk(node.classList.contains('view_line'), 'expected view_line class')
					}

					if (pair.mode==='edit' && pair.view==='print') {
						// edit print: permissions forced to 1, read_only content
						const read_only = node.querySelector('.read_only')
						assert.isOk(read_only, 'expected read_only element in edit/print')
					}

					if (pair.mode==='list' && pair.view==='default') {
						// list default: wrapper with list mode class
						assert.isOk(node.classList.contains('list'), 'expected list class in list/default')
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
						// search: content_data (q_operator not created by geolocation search render - under construction)
						assert.isOk(node.querySelector('.content_data'), 'expected content_data in search/default')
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



describe(`COMPONENT_GEOLOCATION DATA OPERATIONS`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null

	// The canonical single entry of test100 on this suite's own record (test3/14,
	// manifest.ts SUITE_ISOLATION_RECORDS[14]).
	const canonical_entry = {
		alt		: 0,
		lat		: 39.45952823913757,
		lon		: -0.3274998574173816,
		zoom	: 16
	}

	/**
	* SET_SINGLE_ENTRY
	* Puts the component back to EXACTLY one entry via 'set_data'.
	* The write cases below address key 0, and a save whose target key holds no id
	* APPENDS while a remove leaves a null hole — so without this the geo array
	* grows [null,{…},null,…] across runs and key 0 eventually reads null. Used as
	* both the precondition of the write chain and its teardown.
	*/
	async function set_single_entry(target, value) {
		await target.change_value({
			changed_data	: [Object.freeze({
				action	: 'set_data',
				value	: [ {...value} ]
			})],
			refresh			: false
		})
	}

	after(async function() {
		this.timeout(15000)
		// on its OWN instance: the last case of this block destroys `instance`, so
		// a teardown reusing it would silently no-op and leave the record holding
		// the cleared slot the remove case wrote.
		const cleaner = await get_instance({
			model			: 'component_geolocation',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'data_ops_teardown_' + Math.random()
		})
		await cleaner.build(true)
		cleaner.permissions = 2
		await set_single_entry(cleaner, canonical_entry)
		await cleaner.destroy(true, true, true)
	})



	it(`init → build → render (edit mode, permissions=2)`, async function() {

		const options = {
			model			: 'component_geolocation',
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
		instance.permissions = 2
		node = await instance.render()

		component_container.appendChild(node)

		assert.equal(instance.model, 'component_geolocation', 'model expected component_geolocation')
		assert.equal(instance.status, 'rendered', 'status expected rendered')
		assert.isOk(instance.datum, 'datum expected')
		assert.isOk(instance.context, 'context expected')
		assert.isOk(instance.data, 'data expected')
		// entries may be undefined/null when component has no stored data
		const entries = instance.data?.entries
		assert.isOk(entries === undefined || entries === null || Array.isArray(entries), 'data.entries expected array, null, or undefined')
	});



	it(`data structure`, async function() {

		const entries = instance.data.entries || []

		// geolocation entries have lat, lon, zoom, alt (no 'value' key)
		if (entries.length > 0) {
			const entry = entries[0]
			assert.isOk('lat' in entry, 'expected lat property in entry')
			assert.isOk('lon' in entry, 'expected lon property in entry')
			assert.isOk('zoom' in entry, 'expected zoom property in entry')
			assert.isOk('alt' in entry, 'expected alt property in entry')
			// geolocation data does NOT have a 'value' key
			assert.isUndefined(entry.value, 'geolocation entry should NOT have value key')
		}
	});



	it(`get_stored_entry / get_view on a record WITH data`, async function() {

		const entries = instance.data.entries || []

		if (entries.length > 0) {
			// stored entry read: the raw entry, no fallback
			assert.deepEqual(instance.get_stored_entry(0), entries[0], 'get_stored_entry expected the stored entry')
			// view read: the stored framing (lat/lon/zoom), not the camera default
			const view = instance.get_view(0)
			assert.equal(view.lat, entries[0].lat, 'get_view.lat expected the stored lat')
			assert.equal(view.lon, entries[0].lon, 'get_view.lon expected the stored lon')
			assert.equal(view.zoom, entries[0].zoom, 'get_view.zoom expected the stored zoom')
		}else{
			assert.isNull(instance.get_stored_entry(0), 'get_stored_entry expected null with no stored entry')
			assert.deepEqual(instance.get_view(0), instance.default_view, 'get_view expected default_view with no stored entry')
		}

		// out-of-range key is absence, never a throw
		assert.isNull(instance.get_stored_entry(99), 'get_stored_entry expected null for an absent key')
		assert.deepEqual(instance.get_view(99), instance.default_view, 'get_view expected default_view for an absent key')
	});



	it(`add data via change_value (set_data)`, async function() {

		// start from EXACTLY one entry, so key 0 addresses a real slot: an update
		// against a key that holds no id appends instead, and the case would then
		// assert key 0 while the value landed at the end of the array.
		await set_single_entry(instance, canonical_entry)

		const key	= 0
		const entries = instance.data.entries || []
		assert.isOk(entries[key], 'setup: exactly one stored entry expected at key 0')

		const new_value = {
			lat		: 40.416775,
			lon		: -3.703790,
			zoom	: 10,
			alt		: 650
		}

		const changed_data_item = Object.freeze({
			action	: 'update',
			id		: entries[key]?.id || null,
			value	: new_value
		})

		await instance.change_value({
			changed_data	: [changed_data_item],
			refresh			: false
		})

		// verify entries updated
		const updated_entries = instance.data.entries
		assert.isOk(updated_entries, 'entries expected after change_value')
		assert.equal(updated_entries.length, 1, 'an update must REPLACE the entry, never append a second one')
		assert.equal(updated_entries[0].lat, 40.416775, 'expected lat 40.416775 after change')
		assert.equal(updated_entries[0].lon, -3.703790, 'expected lon -3.703790 after change')
	});



	it(`change data via change_value (update)`, async function() {

		const key	= 0
		const entries = instance.data.entries || []
		assert.isOk(entries[key], 'setup: the previous case must have left one entry at key 0')

		const item = JSON.parse(JSON.stringify(entries[key]))
		item.lat = 41.3851
		item.lon = 2.1734

		const changed_data_item = Object.freeze({
			action	: 'update',
			id		: entries[key]?.id || null,
			value	: item
		})

		await instance.change_value({
			changed_data	: [changed_data_item],
			refresh			: false
		})

		const updated_entries = instance.data.entries
		assert.equal(updated_entries.length, 1, 'an update must REPLACE the entry, never append a second one')
		assert.equal(updated_entries[0].lat, 41.3851, 'expected lat 41.3851 after update')
		assert.equal(updated_entries[0].lon, 2.1734, 'expected lon 2.1734 after update')
	});



	it(`remove data via change_value (remove)`, async function() {

		const key	= 0
		const entries = instance.data.entries || []
		assert.isOk(entries[key], 'setup: the previous case must have left one entry at key 0')

		// A remove NAMES the stored item. (This case used to send `update` with a
		// null value, which the save door now refuses — a null is not an item,
		// WC-2026-10-03-save-refuses-malformed-value-shape — while the client
		// model applied it locally, so the case stayed green with nothing saved.)
		assert.isOk(entries[key].id, 'setup: the stored entry must carry its item id')
		const changed_data_item = Object.freeze({
			action	: 'remove',
			id		: entries[key].id,
			value	: null
		})

		const response = await instance.change_value({
			changed_data	: [changed_data_item],
			refresh			: false,
			remove_dialog	: false
		})
		assert.isTrue(response?.ok, 'the server expected to accept the remove (envelope ok)')

		// the case used to assert NOTHING: the stored coordinate must be gone —
		// not merely "the call returned".
		assert.isNotOk(
			(instance.data.entries || []).some(el => el && el.lat!==undefined),
			'no stored coordinate expected after the remove'
		)
	});



	it(`refresh rebuilds component`, async function() {

		await instance.refresh()

		assert.equal(instance.status, 'rendered', 'status expected rendered after refresh')
		assert.isOk(instance.node, 'node expected after refresh')
	});



	it(`is_empty returns boolean`, async function() {

		const result = is_empty(instance)
		assert.isOk(typeof result === 'boolean', 'is_empty expected boolean return')
	});



	it(`instance id is set`, async function() {

		assert.isOk(instance.id, 'instance.id expected to be set')
		assert.isOk(instance.id.length > 0, 'instance.id expected non-empty string')
	});



	it(`component-specific properties`, async function() {

		// geolocation has default_view: a CAMERA (opening map position), never a value.
		// It replaces the old default_value: no alt (a camera has no altitude) and no
		// magic sentinel — the stored value and the view are different things.
		assert.isOk(instance.default_view, 'default_view expected')
		assert.isOk('lat' in instance.default_view, 'default_view.lat expected')
		assert.isOk('lon' in instance.default_view, 'default_view.lon expected')
		assert.isOk('zoom' in instance.default_view, 'default_view.zoom expected')
		assert.isUndefined(instance.default_view.alt, 'default_view.alt expected undefined (camera has no altitude)')
		assert.isUndefined(instance.default_value, 'default_value expected removed (replaced by default_view)')

		// no fabricated value: the Valencia sentinel must not survive anywhere
		assert.notEqual(instance.default_view.lat, 39.462571, 'default_view.lat must not be the Valencia sentinel')
		assert.notEqual(instance.default_view.lon, -0.376295, 'default_view.lon must not be the Valencia sentinel')

		// geolocation has current_value array
		assert.isOk(Array.isArray(instance.current_value), 'current_value expected array')

		// no geo_provider (retired, WC-2026-12-07-map-sources-delivery): OpenStreetMap is the
		// one built-in base map, every other provider an ontology map-source default
		assert.isFalse('geo_provider' in (instance.context?.features || {}), 'geo_provider expected gone from context.features')
	});



	it(`handle_coord_change updates current_value and is_data_changed`, async function() {

		instance.handle_coord_change(0, 'lat', 39.468)

		assert.equal(instance.current_value[0].lat, 39.468, 'lat expected 39.468 after handle_coord_change')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true after handle_coord_change')
	});



	it(`build_changed_data_item creates frozen object`, async function() {

		const changed_data_item = instance.build_changed_data_item(0)

		assert.isOk(Object.isFrozen(changed_data_item), 'changed_data_item expected frozen')
		assert.equal(changed_data_item.action, 'update', 'action expected update')
		assert.isOk(changed_data_item.value, 'value expected in changed_data_item')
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



// EMPTY RECORD — ABSENCE IS STRUCTURAL
// The engine ALWAYS emits an array for data.entries — `[]` where the PHP oracle
// emitted null (WC-001). A record with no stored geolocation has NO value, and the
// client must not invent one: the four inputs render empty, current_value[0] stays
// undefined and the save button sends nothing. Opening a record and pressing save
// used to store the Valencia sentinel (39.462571 / -0.376295), which the diffusion
// parsers then had to hardcode as "no location" — a magic coordinate in the data.
//
// The map's opening position is a CAMERA (self.default_view: lat/lon/zoom, no alt,
// from context.features.default_view, hard fallback {20, 0, 2}). Resolving it
// stores nothing: the FIRST user action (drag, zoom, typing, drawing) is what
// creates the value, and only an explicit save commits it.
// Reported against numisdata6/564 (component numisdata264).
describe(`COMPONENT_GEOLOCATION EMPTY RECORD (no stored value)`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null
	let map_holder	= null



	it(`default_view is the camera; get_stored_entry reports absence`, async function() {

		instance = await build_empty_instance('empty_entries')

		assert.isOk(is_empty(instance), 'instance expected empty with entries: []')

		// camera shape: lat/lon/zoom, NO alt
		const default_view = instance.default_view
		assert.isOk(default_view, 'default_view expected')
		assert.isUndefined(default_view.alt, 'default_view.alt expected undefined (camera has no altitude)')

		// The camera is SERVER-configured: the full edit context always carries
		// features.default_view (structure_context.ts; gate:
		// test/unit/structure_context_geolocation_features.test.ts), and the
		// instance takes it verbatim. Asserted unconditionally — a branch on the
		// key's presence would pass whether or not the server emits it.
		const context_default_view = instance.context?.features?.default_view
		assert.isOk(context_default_view, 'context.features.default_view expected from the server')
		assert.equal(default_view.lat, context_default_view.lat, 'default_view.lat expected from context.features.default_view')
		assert.equal(default_view.lon, context_default_view.lon, 'default_view.lon expected from context.features.default_view')
		assert.equal(default_view.zoom, context_default_view.zoom, 'default_view.zoom expected from context.features.default_view')

		// absence, not a fabricated entry
		assert.isNull(instance.get_stored_entry(0), 'get_stored_entry(0) expected null with no stored value')
		assert.deepEqual(instance.get_view(0), default_view, 'get_view(0) expected default_view with no stored value')

		// get_entries is REPLACED — it existed only to fabricate the fallback entry
		assert.isUndefined(instance.get_entries, 'get_entries expected removed (replaced by get_stored_entry/get_view)')
	});



	it(`renders the four inputs EMPTY and fabricates no value`, async function() {

		node = await instance.render()
		component_container.appendChild(node)

		assert.equal(instance.status, 'rendered', 'status expected rendered')
		assert.isOk(node.querySelector('.leaflet_map'), 'expected leaflet_map container')

		const lat_node	= node.querySelector('.geo_active_input.lat')
		const lon_node	= node.querySelector('.geo_active_input.lon')
		const zoom_node	= node.querySelector('.geo_active_input.zoom')
		const alt_node	= node.querySelector('.altitude')
		assert.isOk(lat_node, 'expected lat input')
		assert.isOk(lon_node, 'expected lon input')
		assert.isOk(zoom_node, 'expected zoom input')
		assert.isOk(alt_node, 'expected alt input')

		assert.equal(lat_node.value, '', 'lat input expected empty on a record with no value')
		assert.equal(lon_node.value, '', 'lon input expected empty on a record with no value')
		assert.equal(zoom_node.value, '', 'zoom input expected empty on a record with no value')
		assert.equal(alt_node.value, '', 'alt input expected empty on a record with no value')

		// (!) the defect: the view seeded current_value[0] at render time
		assert.isUndefined(instance.current_value[0], 'current_value[0] expected undefined until the user acts')
	});



	it(`build_changed_data_item(0) returns null on an untouched empty record`, async function() {

		assert.isNull(instance.build_changed_data_item(0), 'build_changed_data_item expected null with no value to send')
	});



	it(`the save button is a NO-OP on an untouched empty record`, async function() {

		const spy = stub_change_value(instance)

		const save_node = node.querySelector('.button.save')
		assert.isOk(save_node, 'expected save button (permissions=2, show_interface.button_save)')

		save_node.click()
		await tick()

		assert.equal(spy.calls.length, 0, 'save expected to send nothing when there is no value')

		spy.restore()
	});



	it(`get_map opens the map on default_view (camera, not a value)`, async function() {

		// explicit container: the view defers get_map until the node enters the
		// viewport (lazy_in_viewport), which is not deterministic under the runner
		map_holder = create_map_holder(component_container, 0)

		await instance.get_map(map_holder, 0)

		assert.isOk(instance.map, 'Leaflet map expected after get_map on an empty record')
		assert.equal(instance.map.getCenter().lat, instance.default_view.lat, 'map centre lat expected default_view.lat')
		assert.equal(instance.map.getCenter().lng, instance.default_view.lon, 'map centre lon expected default_view.lon')
		assert.equal(instance.map.getZoom(), instance.default_view.zoom, 'map zoom expected default_view.zoom')
		assert.isOk(map_holder.children.length > 0, 'expected Leaflet DOM inside the map container')

		// opening the map is not editing: still no value, still nothing to send
		assert.isUndefined(instance.current_value[0], 'current_value[0] expected still undefined after get_map')
		assert.isNull(instance.build_changed_data_item(0), 'build_changed_data_item expected still null after get_map')
	});



	it(`typing a coordinate creates the value (first user action)`, async function() {

		instance.handle_coord_change(0, 'lat', 41.6523)

		assert.isOk(instance.current_value[0], 'current_value[0] expected created by the first coordinate entry')
		assert.equal(instance.current_value[0].lat, 41.6523, 'lat expected 41.6523')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true')

		const changed_data_item = instance.build_changed_data_item(0)
		assert.isNotNull(changed_data_item, 'build_changed_data_item expected non-null once a value exists')
		assert.equal(changed_data_item.value.lat, 41.6523, 'changed_data_item.value.lat expected 41.6523')
	});



	it(`0 is a legal coordinate, not absence`, async function() {

		instance.handle_coord_change(0, 'lat', 0)
		instance.handle_coord_change(0, 'lon', 0)

		const changed_data_item = instance.build_changed_data_item(0)
		assert.isNotNull(changed_data_item, 'build_changed_data_item expected non-null with 0/0 (Gulf of Guinea)')
		assert.strictEqual(changed_data_item.value.lat, 0, 'lat 0 expected preserved')
		assert.strictEqual(changed_data_item.value.lon, 0, 'lon 0 expected preserved')
	});



	it(`map_update_coordinates ignores a caller with empty entries`, async function() {

		// the update_value observer (e.g. numisdata585 → numisdata264): an empty
		// caller portal emits `[]`, which must be a no-op, not a TypeError
		const caller = {
			data					: { entries: [] },
			datum					: { data: [] },
			request_config_object	: {}
		}

		await instance.map_update_coordinates({ changed_data : PICK, caller : caller })
	});



	it(`refresh restores absence and stays absent after the map animation window`, async function() {

		// state carried from the tests above: current_value[0] holds 0/0
		assert.isOk(instance.current_value[0], 'precondition: a value exists before refresh')

		const refresh_node = node.querySelector('.map_reload')
		assert.isOk(refresh_node, 'expected refresh button')

		refresh_node.click()

		assert.isUndefined(instance.current_value[0], 'current_value[0] expected deleted by refresh (the record stores nothing)')
		assert.isFalse(instance.is_data_changed, 'is_data_changed expected false right after refresh')

		// (!) THE REGRESSION THIS PINS: the camera used to be moved with
		// panTo + setZoom. setZoom fires zoomend ASYNCHRONOUSLY (~250ms) and that
		// handler calls update_input_values, which re-creates current_value[0] from
		// the map CENTRE and re-marks the component dirty — AFTER fn_refresh has
		// returned. The camera (20/0) silently became a saveable value again.
		await new Promise(resolve => setTimeout(resolve, 700))

		assert.isUndefined(instance.current_value[0], 'current_value[0] expected STILL undefined after the zoom animation window')
		assert.isFalse(instance.is_data_changed, 'is_data_changed expected STILL false after the zoom animation window')
		assert.isNull(instance.build_changed_data_item(0), 'build_changed_data_item expected null after refresh')
		assert.equal(node.querySelector('.geo_active_input.lat').value, '', 'lat input expected blank after refresh')
	});



	it(`destroy empty-record instance`, async function() {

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



// FIRST-VALUE CREATION ON AN EMPTY RECORD
// Every path below writes into current_value[key] on a record that has NO value yet.
// With the fabricated render-time seed gone, current_value[key] is undefined here and
// each of these paths needs its own creation guard. These are the exact call sites:
// update_draw_data (drawing/create_point), layer_data_change (geo-tag insert), and
// map_update_coordinates from a POPULATED caller.
describe(`COMPONENT_GEOLOCATION REBUILD AFTER destroy(delete_self=false) (refresh)`, function() {

	this.timeout(15000);

	let instance = null

	// a stored point: the marker is what crashed (_initIcon on a pane-less map)
	const point_layer = () => ({
		layer_id	: 1,
		layer_data	: {
			type		: 'FeatureCollection',
			features	: [{type:'Feature', geometry:{type:'Point', coordinates:[0, 0]}, properties:{}}]
		}
	})

	const open_map = async function() {
		const holder = create_map_holder(component_container, 0)
		const built = await instance.get_map(holder, 0)
		instance.ar_layer_loaded = [point_layer()]
		instance.layers_loader({load:'full'})
		return built
	}



	it(`the rebuilt map gets its OWN layer control (the old one is bound to the removed map)`, async function() {

		instance = await build_empty_instance('rebuild')
		await open_map()
		const old_map = instance.map
		assert.strictEqual(instance.layer_control._map, old_map, 'precondition: control bound to the first map')

		// what common.refresh does
		await instance.destroy(false, true, false)
		assert.isFalse(instance.layer_control, 'layer_control expected reset by destroy')

		// (!) THE REGRESSION: the stale control's overlay click added the new FeatureGroup
		// to the removed map → marker._initIcon: getPane() undefined → appendChild throws
		await open_map()
		assert.notStrictEqual(instance.map, old_map, 'expected a new map')
		assert.strictEqual(instance.layer_control._map, instance.map, 'layer_control expected bound to the NEW map')
		assert.isOk(instance.map.hasLayer(instance.FeatureGroup[1]), 'drawing layer expected on the NEW map')
	});



	it(`get_map on a DETACHED container (refreshed mid-load) builds nothing`, async function() {

		const live_map		= instance.map
		const live_control	= instance.layer_control

		const stale_holder = create_map_holder(component_container, 0)
		stale_holder.remove()

		const built = await instance.get_map(stale_holder, 0)

		assert.isFalse(built, 'get_map expected false on a detached container')
		assert.strictEqual(instance.map, live_map, 'self.map expected untouched by the stale call')
		assert.strictEqual(instance.layer_control, live_control, 'layer_control expected untouched by the stale call')
		assert.equal(stale_holder.children.length, 0, 'no Leaflet DOM expected in the stale container')
	});



	it(`destroy rebuild instance`, async function() {

		await instance.destroy(true)
		assert.equal(instance.status, 'destroyed', 'status expected destroyed')

		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});
});



// PLAIN RE-RENDER + THE ATTACH-TOOL SURFACE HOOK
// A plain render (no destroy before it) gives the component a new node and a new map
// container; the map on the replaced node must be released, not left alive off-DOM with
// self.map pointing at it until the lazy build runs. And surface_ready() — the caller
// hook tool_common's open_as:'attach' awaits before every attach() — resolves only when
// the map of the CURRENT render exists.
describe(`COMPONENT_GEOLOCATION STALE MAP RELEASE + surface_ready`, function() {

	this.timeout(15000);

	let instance = null

	after(async function() {
		if (instance && instance.status!=='destroyed') {
			await instance.destroy(true)
		}
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	})

	it(`get_map releases a map left on a REPLACED container; a live sibling map is kept`, async function() {

		instance = await build_empty_instance('stale_map')

		const old_holder = create_map_holder(component_container, 0)
		assert.isTrue(await instance.get_map(old_holder, 0))
		const old_map = instance.map
		// (release_map calls map.off() first, so an 'unload' listener cannot observe it:
		// a removed Leaflet map takes its panes out of its container)
		assert.isNotNull(old_holder.querySelector('.leaflet-pane'), 'precondition: the old map is mounted')

		// a plain re-render replaced the node: the old container leaves the page
		old_holder.remove()
		const new_holder = create_map_holder(component_container, 0)
		assert.isTrue(await instance.get_map(new_holder, 0))

		assert.notStrictEqual(instance.map, old_map, 'a new map on the new container')
		assert.isNull(old_holder.querySelector('.leaflet-pane'), 'the off-DOM map was removed (released), not left alive')
		assert.strictEqual(instance.map.getContainer(), new_holder)

		// a container still on the page (a sibling entry) is not released
		const live_map = instance.map
		const sibling_holder = create_map_holder(component_container, 1)
		assert.isTrue(await instance.get_map(sibling_holder, 1))
		assert.isNotNull(new_holder.querySelector('.leaflet-pane'), 'a map whose container is connected is kept')
		live_map.remove() // the sibling's map is this test's own; instance.map is released in after()
	});

	it(`the theme observer is ONE per instance and bound to its map: after a release, a theme toggle touches nothing`, async function() {

		const fresh = await build_empty_instance('theme_observer')
		const errors = []
		const on_error = (event) => { errors.push(event.message || String(event.error)) }
		window.addEventListener('error', on_error)
		const root = document.documentElement
		const theme_before = root.getAttribute('data-theme')
		const holders = []
		try {
			// two maps built by ONE instance, both containers on the page (sibling entries):
			// the second build must drop the first build's observer, not leak it
			holders.push(create_map_holder(component_container, 0), create_map_holder(component_container, 1))
			assert.isTrue(await fresh.get_map(holders[0], 0))
			const first_map = fresh.map
			assert.isTrue(await fresh.get_map(holders[1], 1))
			const second_map = fresh.map
			const tile_count = (map) => { let n = 0; map.eachLayer(layer => { if (layer instanceof L.TileLayer) n++ }); return n }

			// live: a toggle swaps the base of the CURRENT map only, once
			root.setAttribute('data-theme', theme_before==='dark' ? 'light' : 'dark')
			await new Promise(r => setTimeout(r, 20))
			assert.strictEqual(tile_count(second_map), 1, 'one base on the current map after the swap')
			assert.strictEqual(tile_count(first_map), 1, 'the earlier map is not touched by a leaked observer')

			// released: a late toggle finds no map and does nothing (a leaked observer threw here)
			fresh.release_map()
			root.setAttribute('data-theme', theme_before==='dark' ? 'dark' : 'light')
			await new Promise(r => setTimeout(r, 20))
			assert.deepEqual(errors, [], 'no observer ran against a released map')
			first_map.remove()
		} finally {
			window.removeEventListener('error', on_error)
			if (theme_before===null) root.removeAttribute('data-theme')
			else root.setAttribute('data-theme', theme_before)
			for (const holder of holders) holder.remove()
			await fresh.destroy(true)
		}
	});

	it(`surface_ready: at once when the current map is on the page, or when there is no map container`, async function() {

		// the map built above is connected
		const at_once = await Promise.race([instance.surface_ready(), new Promise(r => setTimeout(() => r('pending'), 50))])
		assert.isTrue(at_once, 'resolves at once with a connected map')

		const fresh = await build_empty_instance('surface_no_container')
		try {
			fresh.node = document.createElement('div') // a view without .leaflet_map (list/search)
			const no_container = await Promise.race([fresh.surface_ready(), new Promise(r => setTimeout(() => r('pending'), 50))])
			assert.isTrue(no_container, 'nothing to wait for without a map container')
		} finally {
			await fresh.destroy(true)
		}
	});

	it(`surface_ready: waits for the map of the current render; notify resolves, a failed build rejects`, async function() {

		const fresh = await build_empty_instance('surface_pending')
		try {
			// the current render's container exists, its map is not built yet (lazy)
			fresh.node = document.createElement('div')
			create_map_holder(fresh.node, 0)

			let settled = false
			const waiting = fresh.surface_ready().then(value => { settled = true; return value })
			const second = fresh.surface_ready()
			await new Promise(r => setTimeout(r, 50))
			assert.isFalse(settled, 'pending until the map is built')

			fresh.notify_surface_ready()
			assert.isTrue(await waiting, 'resolved by notify_surface_ready')
			assert.isTrue(await second, 'every pending caller is resolved')

			const failing = fresh.surface_ready()
			const build_error = new Error('map build failed on purpose')
			fresh.notify_surface_ready(build_error)
			let rejected = null
			try {
				await failing
			} catch (error) {
				rejected = error
			}
			assert.strictEqual(rejected, build_error, 'a failed build rejects the wait')
		} finally {
			await fresh.destroy(true)
		}
	});
});



describe(`COMPONENT_GEOLOCATION CHANGED INDICATOR (common .modified line, blocks nothing)`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null

	const stored	= {id:1, lat:10, lon:20, zoom:5}
	const shown		= () => node.classList.contains('modified')



	it(`no line on an untouched record; the map icons carry a tooltip`, async function() {

		instance = await build_empty_instance('changed_indicator')
		instance.data.entries = [structuredClone(stored)]

		node = await instance.render()
		component_container.appendChild(node)

		assert.isFalse(shown(), '.modified expected absent before any edit')
		assert.isFalse(instance.update_changed_indicator(0), 'no change expected')

		assert.isOk(node.querySelector('.map_reload')?.title, 'expected a tooltip on the reload icon')
		assert.isOk(node.querySelector('.map_point')?.title, 'expected a tooltip on the add-point icon')

		// the common (codex) tooltip, not the browser's: its library loads lazily, so wait for it
		const icons = [node.querySelector('.map_reload'), node.querySelector('.map_point')]
		for (let i = 0; i < 40 && !icons.every(el => el.dataset.tooltip_active==='true'); i++) {
			await new Promise(resolve => setTimeout(resolve, 50))
		}
		for (const el of icons) {
			assert.equal(el.dataset.tooltip_active, 'true', `common tooltip expected on .${el.className}`)
		}
	});



	it(`shows on a change and hides when the value returns to the stored one`, async function() {

		instance.handle_coord_change(0, 'lat', 11)
		assert.isTrue(shown(), '.modified expected after changing lat')

		instance.handle_coord_change(0, 'lat', 10)
		assert.isFalse(shown(), '.modified expected removed once lat is back to the stored value')
	});



	it(`fields the buffer writes as null (alt) or stamps (id) are not a change`, async function() {

		const { id, ...without_id } = structuredClone(stored)
		instance.current_value[0] = {...without_id, alt:null}
		assert.isFalse(instance.update_changed_indicator(0), 'alt:null / missing id expected equal to the stored entry')
	});



	it(`does not register the instance as unsaved (no navigation guard)`, async function() {

		instance.handle_coord_change(0, 'zoom', 7)
		assert.isTrue(shown(), 'precondition: .modified shown')
		assert.notEqual(window.unsaved_data, true, 'window.unsaved_data expected not armed by the indicator')
	});



	it(`destroy changed-indicator instance`, async function() {

		await instance.destroy(true)
		assert.equal(instance.status, 'destroyed', 'status expected destroyed')

		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});
});



describe(`COMPONENT_GEOLOCATION EMPTY RECORD FIRST-VALUE CREATION`, function() {

	this.timeout(20000);



	it(`drawing a shape on an empty record creates the value`, async function() {

		const instance	= await build_empty_instance('empty_draw')
		const node		= await instance.render()
		component_container.appendChild(node)

		const map_holder = create_map_holder(component_container, 0)
		await instance.get_map(map_holder, 0)
		assert.isOk(instance.map, 'Leaflet map expected')

		// seed the active FeatureGroup directly: the layer control is provider-dependent
		// and whenReady's layers_loader is not deterministic under the runner
		instance.ar_layer_loaded = [{
			layer_id	: instance.active_layer_id,
			layer_data	: []
		}]
		instance.FeatureGroup[instance.active_layer_id] = new L.FeatureGroup().addTo(instance.map)

		// the geometry path: create_point → update_draw_data
		// (!) update_draw_data writes current_value[key].lib_data — undefined here
		instance.create_point({ lat: 41.7665, lng: -2.4790 })

		assert.isOk(instance.current_value[0], 'current_value[0] expected created by the first drawn geometry')
		assert.isOk(Array.isArray(instance.current_value[0].lib_data), 'lib_data expected array')

		const layer = instance.current_value[0].lib_data.find(item => item.layer_id===instance.active_layer_id)
		assert.isOk(layer, 'expected the active layer in lib_data')
		assert.equal(layer.layer_data.features.length, 1, 'expected one drawn feature')

		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true after drawing')

		const changed_data_item = instance.build_changed_data_item(0)
		assert.isNotNull(changed_data_item, 'build_changed_data_item expected non-null after drawing')
		assert.isOk(changed_data_item.value.lib_data, 'changed_data_item.value.lib_data expected')

		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});



	it(`geo-tag insert on an empty record creates the value`, async function() {

		const instance	= await build_empty_instance('empty_tag')
		const node		= await instance.render()
		component_container.appendChild(node)

		const map_holder = create_map_holder(component_container, 0)
		await instance.get_map(map_holder, 0)

		// layer_data_change('insert') renders the new layer: it needs a layer control
		// and an initialised ar_layer_loaded, both provider/timing dependent here
		instance.ar_layer_loaded	= []
		instance.layer_control		= instance.layer_control || L.control.layers({}).addTo(instance.map)
		// (!) NO db_data STUB. This used to seed `{value:[]}` because the insert
		// branch's `.then()` wrote `db_data.value[key]` — a phantom key that threw
		// on every real run (component data carries `entries`, never `value`).
		// That line is gone: save() owns the baseline, so the stub would only
		// hide the shape from the test.

		const spy = stub_change_value(instance)

		// the component_text_area tag bridge: inserting a geo-tag on an empty record
		// (!) writes current_value[key].lib_data — undefined here
		instance.layer_data_change({
			action	: 'insert',
			tag_id	: 7,
			type	: 'geo'
		})
		await tick()

		assert.isOk(instance.current_value[0], 'current_value[0] expected created by the geo-tag insert')
		assert.isOk(Array.isArray(instance.current_value[0].lib_data), 'lib_data expected array')
		assert.isOk(
			instance.current_value[0].lib_data.find(item => item.layer_id===7),
			'expected the inserted layer 7 in lib_data'
		)
		assert.equal(spy.calls.length, 1, 'expected one change_value call for the inserted layer')

		spy.restore()
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});



	it(`a stored layer_id is TEXT in the layer control, never markup (RCY-290)`, async function() {

		const instance	= await build_empty_instance('layer_id_markup')
		const node		= await instance.render()
		component_container.appendChild(node)

		const map_holder = create_map_holder(component_container, 0)
		await instance.get_map(map_holder, 0)
		instance.ar_layer_loaded	= []
		instance.layer_control		= instance.layer_control || L.control.layers({}).addTo(instance.map)

		// lib_data[].layer_id is record data any editor's save can set
		const hostile = '<img src=x onerror="window.dedalo_layer_xss=1"><b>x</b>'
		window.dedalo_layer_xss = 0
		instance.load_layer({layer_id: hostile, layer_data: {type: 'FeatureCollection', features: []}})
		await tick()

		const container = instance.layer_control.getContainer()
		assert.isNull(container.querySelector('img'), 'the layer name expected to be text, never an element')
		assert.isNull(container.querySelector('b'), 'no markup expected parsed')
		assert.include(container.textContent, hostile, 'expected the stored id shown as the text it is')
		assert.strictEqual(window.dedalo_layer_xss, 0, 'nothing expected to have run')

		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});



	it(`a layer ticked in the control stays its NUMERIC id, so its drawings save (RCY-290)`, async function() {

		const instance	= await build_empty_instance('layer_id_numeric')
		const node		= await instance.render()
		component_container.appendChild(node)

		const map_holder = create_map_holder(component_container, 0)
		await instance.get_map(map_holder, 0)
		instance.ar_layer_loaded	= []
		instance.layer_control		= instance.layer_control || L.control.layers({}).addTo(instance.map)

		// the stored shape: layer_id is a NUMBER, and update_draw_data matches
		// ar_layer_loaded by strict equality — an escaped display name ("1")
		// as the active id would drop every drawing on that layer
		const layer_1 = {layer_id: 1, layer_data: {type: 'FeatureCollection', features: []}}
		const layer_2 = {layer_id: 2, layer_data: {type: 'FeatureCollection', features: []}}
		instance.ar_layer_loaded = [layer_1, layer_2]
		instance.load_layer(layer_1)
		instance.load_layer(layer_2)
		await tick()

		// the operator's gesture: untick layer 1, tick it again in the control
		const container	= instance.layer_control.getContainer()
		const inputs	= [...container.querySelectorAll('input.leaflet-control-layers-selector')]
		const label_of	= (input) => input.closest('label')?.textContent.trim()
		const input_1	= inputs.find(input => label_of(input)==='1')
		assert.isOk(input_1, 'expected the overlay of layer 1 in the control')
		input_1.click()
		input_1.click()
		await tick()

		assert.strictEqual(instance.active_layer_id, 1, 'the active layer expected to be the stored NUMBER 1')
		assert.strictEqual(instance.update_draw_data(1), true, 'control: layer 1 is loaded')
		assert.strictEqual(
			instance.update_draw_data(instance.active_layer_id),
			true,
			'a drawing on the ticked layer expected to be recorded'
		)

		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});



	it(`map_update_coordinates copies a POPULATED caller onto an empty record`, async function() {

		const instance	= await build_empty_instance('empty_observer')
		const node		= await instance.render()
		component_container.appendChild(node)

		// the real view container: map_update_coordinates → update_input_values reads
		// node.content_data[key].map_container and its sibling inputs
		const map_container = node.content_data[0].map_container
		await instance.get_map(map_container, 0)
		assert.isOk(instance.map, 'Leaflet map expected')

		const spy = stub_change_value(instance)
		// an empty record has no position of its own: the place is taken without asking
		const dialog = stub_confirm(null)

		// the numisdata585 → numisdata264 update_value observer shape: the caller portal
		// holds the selected record, its datum carries that record's geolocation data
		const caller = {
			data					: { entries : [ { section_tipo: 'test3', section_id: 2 } ] },
			datum					: { data : [ {
				tipo		: 'hierarchy31', // the default target_geolocation_tipo
				section_id	: 2,
				entries		: [ { lat: 41.6523, lon: -4.7245, zoom: 9, alt: 0 } ]
			} ] },
			request_config_object	: {}
		}

		await instance.map_update_coordinates({ changed_data : PICK, caller : caller })

		assert.isOk(instance.current_value[0], 'current_value[0] expected created by the observer update')
		assert.equal(instance.current_value[0].lat, 41.6523, 'lat expected copied from the caller')
		assert.equal(instance.current_value[0].lon, -4.7245, 'lon expected copied from the caller')
		assert.equal(instance.current_value[0].zoom, 9, 'zoom expected copied from the caller')

		// the map actually MOVED to the borrowed point.
		// (!) THE REGRESSION THIS PINS: the move was panTo + setZoom, and the zoom
		// cancels the pan animation — the map never left the camera. Worse, the
		// map's own zoomend handler then wrote that camera centre back into
		// current_value, so the observer stored 20/0 instead of the borrowed
		// coordinates. One setView({animate:false}), before the value is written.
		assert.closeTo(instance.map.getCenter().lat, 41.6523, 0.0001, 'map centre lat expected the borrowed lat')
		assert.closeTo(instance.map.getCenter().lng, -4.7245, 0.0001, 'map centre lon expected the borrowed lon')
		assert.equal(instance.map.getZoom(), 9, 'map zoom expected the borrowed zoom')

		// inputs reflect the borrowed coordinates
		const lat_node = node.querySelector('.geo_active_input.lat')
		assert.equal(parseFloat(lat_node.value), 41.6523, 'lat input expected updated')

		// and the borrowed value IS a value: it is sent
		assert.equal(spy.calls.length, 1, 'expected one change_value call')
		assert.equal(spy.calls[0].changed_data[0].value.lat, 41.6523, 'changed_data value.lat expected 41.6523')

		dialog.restore()
		assert.equal(dialog.calls.length, 0, 'no dialog expected for an empty record')
		spy.restore()
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});
});



// SETTING THE VIEW IS DATA
// lat/lon/zoom are THE VIEW — the map framing an operator chose — and they are
// savable data, independent of any drawn feature (lib_data). Panning and zooming
// is how the view gets set, and the input fields track it live because reading
// the coordinates while moving the map is how an operator approximates a
// position. So a gesture CREATES the view on an empty record, marks the
// component dirty, and the save button commits it.
//
// The defect this suite pins is the refusal that used to sit here: a previous
// revision classified pan/zoom as "navigation, not data entry" and refused to
// write from it, so on a record with no stored value the view could never be
// created and the save button logged "the record has no value to send". The
// intent parameter and its guard are deleted.
//
// What still stops a FABRICATED value, and is asserted below:
//  a) rendering/opening a record seeds nothing — an untouched record yields null
//     from build_changed_data_item;
//  b) a gesture only marks dirty, it never commits;
//  c) the component's OWN camera moves (move_camera / fit_camera_to_geometry)
//     run under camera_is_moving and write nothing at all.
describe(`COMPONENT_GEOLOCATION SETTING THE VIEW IS DATA`, function() {

	this.timeout(20000);

	/** Leaflet fires zoomend/dragend asynchronously (~250ms) for animated moves. */
	const settle = () => new Promise(resolve => setTimeout(resolve, 700))

	/** Builds a rendered empty instance with a live map on the REAL view container. */
	const build_mapped_instance = async function(id_variant) {

		const instance	= await build_empty_instance(id_variant)
		const node		= await instance.render()
		component_container.appendChild(node)

		const map_container = node.content_data[0].map_container
		await instance.get_map(map_container, 0)
		assert.isOk(instance.map, 'Leaflet map expected')

		return { instance, node, map_container }
	}

	const teardown = async function(instance) {
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	}



	it(`an UNTOUCHED record still stores nothing`, async function() {

		// (a): rendering the component and creating the map is not the operator
		// acting. No gesture ran, so no entry exists and there is nothing to send.
		// Map creation and the lazy init must not fire an UNMASKED dragend/zoomend
		// either — that is what this settle window checks.
		const { instance, node } = await build_mapped_instance('view_untouched')

		await settle()

		assert.isUndefined(instance.current_value[0], 'current_value[0] expected undefined on an untouched record')
		assert.notStrictEqual(instance.is_data_changed, true, 'is_data_changed expected not true without a gesture')
		assert.isNull(instance.build_changed_data_item(0), 'build_changed_data_item expected null on an untouched record')
		assert.equal(node.querySelector('.geo_active_input.lat').value, '', 'lat input expected blank')
		assert.equal(node.querySelector('.geo_active_input.lon').value, '', 'lon input expected blank')
		assert.equal(node.querySelector('.geo_active_input.zoom').value, '', 'zoom input expected blank')

		await teardown(instance)
	});



	it(`a map ZOOM on an empty record CREATES the view`, async function() {

		// THE REPORTED BUG: this used to be refused, so a record with no stored
		// value could never save the framing an operator set by hand.
		const { instance, node } = await build_mapped_instance('view_zoom_empty')

		assert.isUndefined(instance.current_value[0], 'precondition: no value')

		instance.map.setZoom(instance.map.getZoom() + 1)
		await settle()
		// belt and braces: fire the event directly too, in case the runner's
		// headless container swallowed the animated one
		instance.map.fire('zoomend')

		assert.isOk(instance.current_value[0], 'current_value[0] expected CREATED by the zoom')
		assert.strictEqual(instance.current_value[0].zoom, instance.map.getZoom(), 'zoom expected taken from the map')
		assert.closeTo(instance.current_value[0].lat, instance.map.getCenter().lat, 0.0001, 'lat expected taken from the map centre')
		assert.closeTo(instance.current_value[0].lon, instance.map.getCenter().lng, 0.0001, 'lon expected taken from the map centre')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true: setting the view is real work')

		// and it is savable: both save-button gates now pass
		const changed_data_item = instance.build_changed_data_item(0)
		assert.isNotNull(changed_data_item, 'build_changed_data_item expected non-null after a zoom')
		assert.closeTo(changed_data_item.value.lat, instance.map.getCenter().lat, 0.0001, 'the sent value expected to carry the view')

		// the inputs TRACK the map live — that readout is the point of the gesture
		assert.equal(parseFloat(node.querySelector('.geo_active_input.zoom').value), instance.map.getZoom(), 'zoom input expected updated')
		assert.closeTo(parseFloat(node.querySelector('.geo_active_input.lat').value), instance.map.getCenter().lat, 0.0001, 'lat input expected updated')

		// (b) nothing auto-saved: only the save button commits
		assert.isOk(Array.isArray(instance.data.changed_data)===false || instance.data.changed_data.length===0, 'no changed_data expected: a gesture does not commit')

		await teardown(instance)
	});



	it(`a map DRAG on an empty record CREATES the view`, async function() {

		const { instance, node } = await build_mapped_instance('view_drag_empty')

		instance.map.panBy([120, 90], {animate:false})
		instance.map.fire('dragend')
		await settle()

		assert.isOk(instance.current_value[0], 'current_value[0] expected CREATED by the drag')
		assert.closeTo(instance.current_value[0].lat, instance.map.getCenter().lat, 0.0001, 'lat expected taken from the map centre')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true after a drag')
		assert.isNotNull(instance.build_changed_data_item(0), 'build_changed_data_item expected non-null after a drag')
		assert.closeTo(parseFloat(node.querySelector('.geo_active_input.lat').value), instance.map.getCenter().lat, 0.0001, 'lat input expected updated')

		await teardown(instance)
	});



	it(`a PROGRAMMATIC move writes nothing (camera_is_moving)`, async function() {

		// (c): move_camera is the component's own door, not the operator's. Its
		// dragend/zoomend feedback is masked, so it can neither create a view on
		// an empty record nor overwrite one with Leaflet's rounded centre.
		const { instance } = await build_mapped_instance('view_programmatic_move')

		instance.move_camera(41.6523, -4.7245, 9)
		await settle()

		assert.isUndefined(instance.current_value[0], 'current_value[0] expected STILL undefined after a programmatic move')
		assert.notStrictEqual(instance.is_data_changed, true, 'is_data_changed expected not true after a programmatic move')
		assert.isNull(instance.build_changed_data_item(0), 'build_changed_data_item expected null after a programmatic move')
		assert.isFalse(instance.camera_is_moving, 'camera_is_moving expected lowered after the move')

		await teardown(instance)
	});



	it(`a map zoom on a record that HAS a coordinate UPDATES the view`, async function() {

		// the live readout on a populated record: the same gesture, same law
		const { instance, node } = await build_mapped_instance('view_zoom_valued')

		instance.handle_coord_change(0, 'lat', 41.6523)
		instance.handle_coord_change(0, 'lon', -4.7245)
		instance.is_data_changed = false

		instance.map.setZoom(9)
		instance.map.fire('zoomend')
		await settle()

		assert.isOk(instance.current_value[0], 'current_value[0] expected to survive')
		assert.equal(instance.current_value[0].zoom, instance.map.getZoom(), 'zoom expected re-framed from the camera')
		assert.closeTo(instance.current_value[0].lat, instance.map.getCenter().lat, 0.0001, 'lat expected re-framed from the camera')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true: re-framing a value is real work')
		assert.equal(parseFloat(node.querySelector('.geo_active_input.zoom').value), instance.map.getZoom(), 'zoom input expected updated')

		await teardown(instance)
	});



	it(`a map zoom on a record that carries FEATURES sets the view and leaves them alone`, async function() {

		// the view and the features are INDEPENDENT: the gesture writes lat/lon/
		// zoom and does not touch, derive from, or drop lib_data.
		const { instance } = await build_mapped_instance('view_zoom_features')

		const lib_data = [{
			layer_id	: instance.active_layer_id,
			layer_data	: { type:'FeatureCollection', features:[{
				type		: 'Feature',
				properties	: {},
				geometry	: { type:'Point', coordinates:[3.14754, 41.858199] }
			}]}
		}]
		instance.current_value[0] = { lib_data : lib_data }
		instance.is_data_changed = false

		instance.map.setZoom(7)
		instance.map.fire('zoomend')
		await settle()

		assert.isOk(Number.isFinite(instance.current_value[0].lat), 'lat expected written as the view')
		assert.strictEqual(instance.current_value[0].zoom, instance.map.getZoom(), 'zoom expected the map zoom')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true')
		assert.deepEqual(instance.current_value[0].lib_data, lib_data, 'the drawn features expected untouched by a view change')

		await teardown(instance)
	});



	it(`update_input_values writes on a plain 3-argument call`, async function() {

		// the intent parameter is DELETED: there is no caller that may not write.
		// A fourth argument, if any survived somewhere, must change nothing.
		const { instance, map_container } = await build_mapped_instance('view_no_intent_param')

		const written = instance.update_input_values(0, {lat:20, lon:0, zoom:2}, map_container)

		assert.isTrue(written, 'a 3-argument call expected to write')
		assert.equal(instance.current_value[0].lat, 20, 'lat expected written on a record that had no value')
		assert.isTrue(instance.is_data_changed, 'is_data_changed expected true')

		assert.strictEqual(instance.update_input_values.length, 3, 'update_input_values expected exactly three parameters (no intent switch)')

		await teardown(instance)
	});



	it(`typing lat then zoom KEEPS the typed coordinate (no rounded camera write-back)`, async function() {

		const { instance, node } = await build_mapped_instance('nav_typed_coord')

		// the real sequence: the user types into the input, whose change event calls
		// handle_coord_change. The input text must be set here too — it is what the
		// camera write-back used to overwrite, and handle_coord_change never writes
		// it back (the input IS the event source).
		const lat_node	= node.querySelector('.geo_active_input.lat')
		const lon_node	= node.querySelector('.geo_active_input.lon')
		lat_node.value	= '41.6523'
		instance.handle_coord_change(0, 'lat', 41.6523)
		lon_node.value	= '-4.7245'
		instance.handle_coord_change(0, 'lon', -4.7245)
		node.querySelector('.geo_active_input.zoom').value = '9'
		instance.handle_coord_change(0, 'zoom', 9)

		await settle()

		// strict, not closeTo: the defect was Leaflet's PIXEL-ROUNDED getCenter()
		// (41.6523 → 41.65229…) being written back over the exact typed value by an
		// async zoomend. move_camera + camera_is_moving is what makes this hold.
		assert.strictEqual(instance.current_value[0].lat, 41.6523, 'typed lat expected preserved EXACTLY')
		assert.strictEqual(instance.current_value[0].lon, -4.7245, 'typed lon expected preserved EXACTLY')
		assert.strictEqual(instance.current_value[0].zoom, 9, 'typed zoom expected preserved')
		assert.strictEqual(lat_node.value, '41.6523', 'lat input expected untouched by the camera')
		assert.strictEqual(lon_node.value, '-4.7245', 'lon input expected untouched by the camera')

		await teardown(instance)
	});



	it(`build_changed_data_item RECOVERS the id from the stored entry (second save REPLACES)`, async function() {

		// the client half of the append-vs-replace contract: component_geolocation is
		// not translatable, so the server's applyUpdate takes the non-sliced branch —
		// an id-less 'update' APPENDS. The first save's id lands in self.data (the
		// server stamps it), never in the client's current_value buffer, so without
		// this recovery the second save doubled the item and the map reloaded at the
		// stale first position. Server twin: test/unit/save_component_geolocation_item_id.test.ts
		const instance = await build_empty_instance('nav_id_recovery')

		// the shape after a first save: the server returned the item WITH an id
		instance.data.entries	= [ {id:7, lat:41.6523, lon:-4.7245, zoom:9, alt:null} ]
		// the client's own buffer, edited since, still id-less
		instance.current_value[0] = {lat:42.1, lon:-3.9, zoom:10, alt:null}

		const changed_data_item = instance.build_changed_data_item(0)

		assert.isNotNull(changed_data_item, 'changed_data_item expected')
		assert.strictEqual(changed_data_item.id, 7, 'id expected recovered from the stored entry')
		assert.strictEqual(instance.current_value[0].id, 7, 'id expected stamped back into current_value for later saves')
		assert.equal(changed_data_item.value.lat, 42.1, 'the EDITED value expected sent, not the stored one')

		// and a genuinely new value still sends id null — the server owns allocation
		const fresh = await build_empty_instance('nav_id_fresh')
		fresh.current_value[0] = {lat:0, lon:0, zoom:2, alt:null}
		assert.isNull(fresh.build_changed_data_item(0).id, 'a first save expected id null (server allocates)')

		await fresh.destroy(true)
		await instance.destroy(true)
	});
});



// GEOMETRY FRAMES ITSELF
// A record whose value is a drawn shape and NO coordinate is the normal product
// of the new law (update_draw_data creates `{lib_data:[…]}`; the import path's
// geometry-only branch creates the same shape). The old client could not produce
// it: it always fabricated a centre, so a coordinate always rode along.
//
// Two consequences this suite pins:
//  a) the map must OPEN on the drawing. Opening on the world camera put the
//     operator's own work off-screen — it read as lost work (P2-F4). The centre
//     is DERIVED (bbox of every feature across every lib_data layer, the same
//     rule the migration uses) and it is CAMERA ONLY: nothing here is ever
//     stored, sent, or marked dirty.
//  b) absence must RENDER EMPTY. A geometry-only entry has no lat/lon/zoom, and
//     assigning undefined to an input node renders the literal string
//     'undefined' in the VALUE fields, which fn_click_add_point and
//     handle_coord_change read straight back (P2-F10).
//
// The framing law's other half is the server's: when an item carries lib_data
// features, all three publication paths take the GEOMETRY as the record's
// location and the stored centre is framing, never a coordinate claim
// (src/diffusion/resolve/default_value.ts, parsers/parser_misc.ts geoGeojson,
// resolve/ddo_fns.ts buildGeojsonLayers). Server twin:
// test/unit/diffusion_geo_precedence.test.ts.
describe(`COMPONENT_GEOLOCATION GEOMETRY FRAMES ITSELF`, function() {

	this.timeout(20000);

	/** Leaflet fires zoomend/dragend asynchronously (~250ms) for animated moves. */
	const settle = () => new Promise(resolve => setTimeout(resolve, 700))

	/** A drawn single Point — bbox centre IS the point, returned verbatim/unrounded. */
	const POINT_LON = 3.14754
	const POINT_LAT = 41.858199
	const point_geometry = () => [{
		layer_id	: 'geolocation_layer',
		layer_data	: { type:'FeatureCollection', features:[{
			type		: 'Feature',
			properties	: {},
			geometry	: { type:'Point', coordinates:[POINT_LON, POINT_LAT] }
		}]}
	}]

	/** A drawn LineString — a real bbox: centre is neither vertex. */
	const line_geometry = () => [{
		layer_id	: 'geolocation_layer',
		layer_data	: { type:'FeatureCollection', features:[{
			type		: 'Feature',
			properties	: {},
			geometry	: { type:'LineString', coordinates:[[-2.246499, 41.34355], [-1.246381, 41.877469]] }
		}]}
	}]

	/**
	* Builds a rendered instance whose STORED value is `entry` (data.entries), with
	* a live map. Mirrors build_mapped_instance but seeds the stored side.
	*/
	const build_stored_instance = async function(id_variant, entry) {

		const instance = await build_empty_instance(id_variant)
		instance.data.entries = [entry]

		const node = await instance.render()
		component_container.appendChild(node)

		const map_container = node.content_data[0].map_container
		await instance.get_map(map_container, 0)
		assert.isOk(instance.map, 'Leaflet map expected')

		return { instance, node, map_container }
	}

	const teardown = async function(instance) {
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	}



	it(`a GEOMETRY-ONLY record opens ON its geometry, not the world view`, async function() {

		// no map needed: get_view/get_geometry_bounds are pure camera maths
		const instance = await build_empty_instance('geo_frame_view')
		instance.data.entries = [ {id:11, lib_data:point_geometry()} ]

		const view = instance.get_view(0)

		assert.strictEqual(view.lat, POINT_LAT, 'camera lat expected the drawn point (verbatim, unrounded)')
		assert.strictEqual(view.lon, POINT_LON, 'camera lon expected the drawn point (verbatim, unrounded)')
		assert.notStrictEqual(view.lat, instance.default_view.lat, 'camera expected NOT the world view lat')
		assert.notStrictEqual(view.lon, instance.default_view.lon, 'camera expected NOT the world view lon')
		assert.strictEqual(view.zoom, instance.default_view.zoom, 'zoom expected the default: the entry carries none')

		// the bbox of a single point is the point itself, in Leaflet [[S,W],[N,E]]
		assert.deepEqual(
			instance.get_geometry_bounds(0),
			[[POINT_LAT, POINT_LON], [POINT_LAT, POINT_LON]],
			'get_geometry_bounds expected the point own bbox'
		)

		// a real extent: the centre is neither vertex, and it matches the
		// migration script fitViewToGeometry byte-for-byte (tchi1 numbers)
		const line_instance = await build_empty_instance('geo_frame_view_line')
		line_instance.data.entries = [ {id:12, lib_data:line_geometry()} ]
		const line_view = line_instance.get_view(0)
		assert.strictEqual(line_view.lat, 41.61051, 'LineString camera lat expected the bbox centre')
		assert.strictEqual(line_view.lon, -1.74644, 'LineString camera lon expected the bbox centre')

		// and absence is still absence: no geometry, no coordinate → world view
		const empty_instance = await build_empty_instance('geo_frame_view_empty')
		assert.strictEqual(empty_instance.get_view(0), empty_instance.default_view, 'a valueless record expected the world view')
		assert.isNull(empty_instance.get_geometry_bounds(0), 'no entry expected null bounds')

		await empty_instance.destroy(true)
		await line_instance.destroy(true)
		await instance.destroy(true)
	});



	it(`the derived camera is NEVER stored`, async function() {

		// the whole point of deriving in get_view instead of writing a centre:
		// the record must stay geometry-only until the operator decides otherwise
		const { instance } = await build_stored_instance('geo_frame_not_stored', {id:13, lib_data:point_geometry()})

		// get_map already framed it; do it again explicitly
		assert.isTrue(instance.fit_camera_to_geometry(0), 'fit expected to run on a coordinate-less geometry record')
		await settle()

		assert.isUndefined(instance.current_value[0].lat, 'current_value lat expected STILL undefined')
		assert.isUndefined(instance.current_value[0].lon, 'current_value lon expected STILL undefined')
		assert.notStrictEqual(instance.is_data_changed, true, 'is_data_changed expected not true: framing is not an edit')

		const changed_data_item = instance.build_changed_data_item(0)
		assert.isUndefined(changed_data_item?.value?.lat, 'the sent value expected to carry NO lat')
		assert.isUndefined(changed_data_item?.value?.lon, 'the sent value expected to carry NO lon')

		// the stored side is untouched too
		assert.isUndefined(instance.data.entries[0].lat, 'the stored entry expected untouched')

		await teardown(instance)
	});



	it(`fitBounds does not feed itself back as data`, async function() {

		// a fit is the component's OWN move, not the operator's, so it must write
		// nothing. camera_is_moving is what makes it inert, and it must be raised
		// for the whole fit.
		const { instance } = await build_stored_instance('geo_frame_no_feedback', {id:14, lib_data:line_geometry()})

		// move away first, through the component own guarded door, so the fit
		// really changes the view (and so this move writes nothing either)
		instance.move_camera(20, 0, 2)
		await settle()
		instance.is_data_changed = false

		const observed = []
		const record_guard = () => observed.push(instance.camera_is_moving)
		instance.map.on('zoomend', record_guard)
		instance.map.on('moveend', record_guard)

		assert.isTrue(instance.fit_camera_to_geometry(0), 'fit expected to run')

		// a synchronous feedback event fired INSIDE the fit must see the guard up
		assert.isAbove(observed.length, 0, 'expected at least one map event during the fit')
		assert.deepEqual(
			observed.filter(flag => flag!==true),
			[],
			'camera_is_moving expected TRUE for every map event fired during the fit'
		)
		assert.isFalse(instance.camera_is_moving, 'camera_is_moving expected lowered after the fit')

		await settle()
		instance.map.off('zoomend', record_guard)
		instance.map.off('moveend', record_guard)

		assert.isUndefined(instance.current_value[0].lat, 'the fitted centre expected NOT written as data')
		assert.notStrictEqual(instance.is_data_changed, true, 'is_data_changed expected not true after a fit')

		await teardown(instance)
	});



	it(`a stored coordinate on a geometry record WINS over the derived one`, async function() {

		// the D1 framing law, client half: on a geometry record the stored lat/lon
		// is the operator OWN chosen framing (publication reads the geometry as the
		// location), so it is obeyed as-is and never re-derived.
		const { instance } = await build_stored_instance('geo_frame_stored_wins', {
			id			: 15,
			lat			: 40.416775,
			lon			: -3.703790,
			zoom		: 11,
			lib_data	: point_geometry()
		})

		const view = instance.get_view(0)
		assert.strictEqual(view.lat, 40.416775, 'stored lat expected to win over the derived centre')
		assert.strictEqual(view.lon, -3.703790, 'stored lon expected to win over the derived centre')
		assert.strictEqual(view.zoom, 11, 'stored zoom expected to win')
		assert.notStrictEqual(view.lat, POINT_LAT, 'the derived centre expected NOT used')

		assert.isFalse(instance.fit_camera_to_geometry(0), 'fit expected REFUSED when the entry has a coordinate')

		// the bounds are still readable — refusing to fit is a policy, not blindness
		assert.isNotNull(instance.get_geometry_bounds(0), 'geometry bounds expected still resolvable')

		await teardown(instance)
	});



	it(`refresh on a GEOMETRY-ONLY record leaves the inputs EMPTY`, async function() {

		// P2-F10: `input.value = undefined` renders the literal string 'undefined'
		// in the VALUE fields. fn_click_add_point and handle_coord_change read those
		// fields back, so a rendered 'undefined' is one click away from the record.
		const { instance, node } = await build_stored_instance('geo_frame_refresh', {id:16, lib_data:point_geometry()})

		// dirty the inputs the way a user would, so refresh has something to restore
		const lat_node	= node.querySelector('.geo_active_input.lat')
		const lon_node	= node.querySelector('.geo_active_input.lon')
		const zoom_node	= node.querySelector('.geo_active_input.zoom')
		const alt_node	= node.querySelector('.altitude')
		lat_node.value	= '41.6523'
		lon_node.value	= '-4.7245'
		zoom_node.value	= '9'
		alt_node.value	= '120'

		node.querySelector('.map_reload').click()
		await settle()

		const rendered = [lat_node.value, lon_node.value, zoom_node.value, alt_node.value]
		assert.deepEqual(rendered, ['', '', '', ''], 'all four inputs expected EMPTY after refreshing a geometry-only record')
		assert.deepEqual(
			rendered.filter(value => String(value).indexOf('undefined')!==-1),
			[],
			'no input expected to render the string undefined'
		)

		// and the buffer is the stored entry verbatim — absence is not persisted as ''
		assert.isUndefined(instance.current_value[0].lat, 'current_value lat expected undefined, never an empty string')
		assert.isOk(instance.current_value[0].lib_data, 'the drawn geometry expected preserved by refresh')
		assert.isFalse(instance.is_data_changed, 'refresh expected to leave the component clean')

		await teardown(instance)
	});



	it(`update_input_values renders absence as EMPTY and 0 as '0'`, async function() {

		// the unit-level twin of the refresh gate, both directions. 0 is a LEGAL
		// coordinate under the new law, so it must survive the emptiness guard.
		const { instance, node, map_container } = await build_stored_instance('geo_frame_input_values', {id:17, lib_data:point_geometry()})

		const lat_node	= node.querySelector('.geo_active_input.lat')
		const lon_node	= node.querySelector('.geo_active_input.lon')
		const zoom_node	= node.querySelector('.geo_active_input.zoom')

		// absence, in all three flavours the callers actually produce
		assert.isTrue(
			instance.update_input_values(0, {lat:undefined, lon:null, zoom:undefined}, map_container),
			'the call expected to write'
		)
		assert.deepEqual([lat_node.value, lon_node.value, zoom_node.value], ['', '', ''], 'absence expected rendered EMPTY')
		assert.notStrictEqual(instance.current_value[0].lat, '', 'the BUFFER expected to keep the raw absence, not an empty string')

		// 0 is a value, not absence
		instance.update_input_values(0, {lat:0, lon:0, zoom:0}, map_container)
		assert.deepEqual([lat_node.value, lon_node.value, zoom_node.value], ['0', '0', '0'], '0 expected rendered as 0')
		assert.strictEqual(instance.current_value[0].lat, 0, '0 expected kept in the buffer')

		await teardown(instance)
	});



	it(`map_update_coordinates does not borrow the CALLER item id`, async function() {

		// P2-F9: the borrowed entries are the OTHER record stored items and carry
		// its ids. Keeping one made this record save target a foreign id, which
		// applyUpdate (save_component.ts, non-sliced branch) cannot match — it
		// APPENDS, so the record ends up holding two geo items, reloads at the
		// stale first one, and publishes both points.
		const { instance } = await build_stored_instance('geo_frame_observer_id', {id:1, lat:40, lon:-3, zoom:8, alt:null})

		const spy = stub_change_value(instance)
		// this record has its own position: the user answers Replace
		const dialog = stub_confirm(true)

		const caller = {
			data					: { entries : [ { section_tipo: 'test3', section_id: 2 } ] },
			datum					: { data : [ {
				tipo		: 'hierarchy31',
				section_id	: 2,
				entries		: [ { id: 3, lat: 41.5, lon: 2.1, zoom: 12, alt: null } ]
			} ] },
			request_config_object	: {}
		}

		await instance.map_update_coordinates({ changed_data : PICK, caller : caller })

		assert.equal(spy.calls.length, 1, 'expected one change_value call')
		const sent = spy.calls[0].changed_data[0]
		assert.strictEqual(sent.id, 1, 'expected THIS record own item id, recovered from the stored entry')
		assert.notStrictEqual(sent.id, 3, 'the caller item id expected NOT borrowed')
		assert.strictEqual(sent.value.id, 1, 'the sent value expected stamped with this record id')
		assert.equal(sent.value.lat, 41.5, 'the borrowed coordinate expected sent')
		assert.equal(sent.action, 'update', 'expected an update, so the server REPLACES instead of appending')

		assert.equal(dialog.calls.length, 1, 'the Replace / Keep dialog expected for an own position')
		dialog.restore()
		spy.restore()
		await teardown(instance)
	});
});



describe(`COMPONENT_GEOLOCATION SEARCH DATA OPERATIONS`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null



	it(`init → build → render (search mode)`, async function() {

		const options = {
			model			: 'component_geolocation',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'search',
			view			: 'default',
			id_variant		: 'search_' + Math.random()
		}

		instance = await get_instance(options)
		await instance.build(true)

		// insert in search container
		const search_component = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'search_component',
			parent			: component_container
		})

		node = await instance.render()
		search_component.appendChild(node)

		assert.equal(instance.status, 'rendered', 'status expected rendered')
		assert.equal(instance.mode, 'search', 'mode expected search')
	});



	it(`search mode data structure`, async function() {

		const data = instance.data || {}
		const entries = data.entries || []

		// search mode may have empty entries or default data
		assert.isOk(Array.isArray(entries), 'entries expected array in search mode')
	});



	it(`destroy search instance`, async function() {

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



// THE MAP IS NOT BUILT YET
// `ar_layer_loaded` is null until get_map() clones the stored value into it, and
// FeatureGroup[id] only exists once load_layer rendered that layer. The observe
// bridge does not wait for either: a paired component_text_area publishes its tag
// events as soon as its editor loads content, which happens BEFORE the map opens
// whenever this component is not yet activated. Every entry point that is not a
// Leaflet handler must therefore REFUSE, not throw — a throw inside the subscriber
// killed the editor's change handler mid-flight.
describe(`COMPONENT_GEOLOCATION MAP NOT BUILT — the entry points refuse instead of throwing`, function() {

	this.timeout(20000);



	it(`layer_data_change refuses on an unbuilt map and writes nothing`, async function() {

		const instance = await build_empty_instance('unbuilt_tag')

		// the unbuilt shape: get_map() has not run
		assert.isNull(instance.ar_layer_loaded, 'ar_layer_loaded expected null before get_map')

		const spy = stub_change_value(instance)

		const inserted = instance.layer_data_change({
			action	: 'insert',
			tag_id	: 7,
			type	: 'geo'
		})
		const removed = instance.layer_data_change({
			action	: 'remove',
			tag_id	: 7,
			type	: 'geo'
		})
		await tick()

		assert.isFalse(inserted, 'insert expected false on an unbuilt map')
		assert.isFalse(removed, 'remove expected false on an unbuilt map')
		assert.equal(spy.calls.length, 0, 'expected NO save: nothing was read, so nothing may be persisted')
		assert.isUndefined(instance.current_value[0], 'current_value expected untouched on an unbuilt map')
		assert.isNotTrue(instance.is_data_changed, 'is_data_changed expected not set by a refused call')

		spy.restore()
		await instance.destroy(true)
	});



	it(`update_draw_data refuses on an unbuilt map and does not mark the component dirty`, async function() {

		const instance = await build_empty_instance('unbuilt_draw')

		const serialised = instance.update_draw_data(instance.active_layer_id)

		assert.isFalse(serialised, 'update_draw_data expected false on an unbuilt map')
		assert.isNotTrue(
			instance.is_data_changed,
			'is_data_changed expected NOT set: a dirty flag with nothing serialised enqueues a changed_data_item built from data never read'
		)
		assert.isUndefined(instance.current_value[0], 'current_value expected untouched')

		await instance.destroy(true)
	});



	it(`update_draw_data refuses when the layer is absent from ar_layer_loaded`, async function() {

		const instance = await build_empty_instance('unbuilt_layer')

		// map built, but this layer was never loaded
		instance.ar_layer_loaded = []

		assert.isFalse(
			instance.update_draw_data(instance.active_layer_id),
			'update_draw_data expected false when the layer is not loaded'
		)
		assert.isNotTrue(instance.is_data_changed, 'is_data_changed expected not set')

		await instance.destroy(true)
	});



	it(`create_point refuses on an unbuilt map`, async function() {

		const instance = await build_empty_instance('unbuilt_point')

		assert.isNull(instance.map, 'map expected null before get_map')

		assert.isFalse(
			instance.create_point({ lat: 41.7665, lng: -2.4790 }),
			'create_point expected false on an unbuilt map'
		)
		assert.isNotTrue(instance.is_data_changed, 'is_data_changed expected not set')

		await instance.destroy(true)
	});



	it(`a geo-tag insert never writes db_data.value (the phantom key)`, async function() {

		// REGRESSION GATE. The insert branch used to sync `db_data.value[key]` in a
		// floating `.then()`. Component data carries `entries`, never `value`, so it
		// threw `Cannot set properties of undefined` on EVERY tag insertion — inside
		// an unhandled rejection, which is why the suite stayed green. save() owns
		// the baseline (component_common advances db_data from the SERVER's answer),
		// so nothing here may touch it.
		const instance	= await build_empty_instance('no_phantom_key')
		const node		= await instance.render()
		component_container.appendChild(node)

		const map_holder = create_map_holder(component_container, 0)
		await instance.get_map(map_holder, 0)

		instance.ar_layer_loaded	= []
		instance.layer_control		= instance.layer_control || L.control.layers({}).addTo(instance.map)

		const db_data_before = instance.db_data

		const spy = stub_change_value(instance)

		instance.layer_data_change({
			action	: 'insert',
			tag_id	: 7,
			type	: 'geo'
		})
		await tick()

		assert.equal(spy.calls.length, 1, 'expected the insert to reach change_value')
		assert.strictEqual(instance.db_data, db_data_before, 'db_data expected untouched by layer_data_change')
		assert.isUndefined(
			instance.db_data?.value,
			'db_data.value expected undefined — the component data key is `entries`, never `value`'
		)

		spy.restore()
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});
});


// THE MAP DEFINITION (sources / legend) IS NEVER DROPPED, BORROWED OR LEFT UN-NUMBERED
// WC-2026-11-06-geolocation-map-sources-legend. The server REPLACES the entry on a save,
// so a buffer that was built without `sources`/`legend` deletes them, and one that
// carried another record's would store it. One case per path that writes into
// current_value, then the save-echo learning:
//   handle_coord_change · update_input_values · update_draw_data · layer_data_change
//   (insert and remove) · map_update_coordinates · fn_refresh · save().
describe(`COMPONENT_GEOLOCATION MAP DEFINITION IS PRESERVED`, function() {

	this.timeout(20000);

	/** The stored entry: view, one drawn layer, one numbered source, a legend. */
	const stored_entry = () => ({
		id			: 5,
		lat			: 41.38,
		lon			: 2.17,
		zoom		: 12,
		alt			: 16,
		lib_data	: [{
			layer_id	: 1,
			layer_data	: { type:'FeatureCollection', features:[{
				type		: 'Feature',
				properties	: { layer_id : 1 },
				geometry	: { type:'Point', coordinates:[2.17, 41.38] }
			}]},
			user_layer_name : 'layer_1'
		}],
		sources		: [{
			id			: 2,
			type		: 'xyz',
			url			: 'https://tiles.example.org/{z}/{x}/{y}.png',
			params		: { max_zoom : 18 },
			attribution	: 'Example Org'
		}],
		legend		: { title : 'Roman roads', groups : [{ name : 'Surface', symbols : [{ label : 'Paved' }] }] }
	})

	/** A foreign record's entry: its OWN sources (same small number, other address) and legend. */
	const foreign_entry = () => ({
		id			: 9,
		lat			: 40.1,
		lon			: -3.7,
		zoom		: 9,
		alt			: 0,
		sources		: [{
			id			: 2,
			type		: 'xyz',
			url			: 'https://FOREIGN.example.org/{z}/{x}/{y}.png?key=TOKEN',
			params		: {},
			attribution	: 'Foreign'
		}],
		legend		: { title : 'FOREIGN legend', groups : [] }
	})

	/**
	* Builds a rendered instance whose STORED entry is `entry`, WITHOUT building the map.
	* The node is not attached to the page unless asked: an attached node can trigger the
	* component's own lazy map build mid-test, which seeds the buffer and hides the first touch.
	*/
	const build_unmapped_instance = async function(id_variant, entry, attach=false) {

		const instance = await build_empty_instance(id_variant)
		instance.data.entries	= entry ? [entry] : []
		instance.db_data		= JSON.parse(JSON.stringify(instance.data))

		const node = await instance.render()
		if (attach) {
			component_container.appendChild(node)
		}

		// the precondition of every first-touch case: nothing has seeded the buffer yet
		instance.current_value = []

		return { instance, node, map_container : node.content_data[0].map_container }
	}

	/** Same, with a live map; the buffer is then emptied again to exercise the first touch. */
	const build_mapped_stored_instance = async function(id_variant, entry) {

		const built = await build_unmapped_instance(id_variant, entry, true)
		await built.instance.get_map(built.map_container, 0)
		assert.isOk(built.instance.map, 'Leaflet map expected')
		assert.deepEqual(built.instance.current_value[0], entry, 'get_map expected to seed the buffer from the stored entry')
		built.instance.current_value = []

		return built
	}

	const teardown = async function(instance) {
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	}

	/** The buffer holds the WHOLE stored entry: nothing the save would replace was left out. */
	const assert_whole_entry = function(instance, expected, where) {
		const buffer = instance.current_value[0]
		assert.isOk(buffer, `${where}: current_value[0] expected`)
		assert.deepEqual(buffer.sources, expected.sources, `${where}: sources expected kept`)
		assert.deepEqual(buffer.legend, expected.legend, `${where}: legend expected kept`)
		assert.deepEqual(buffer.lib_data, expected.lib_data, `${where}: the drawn layers expected kept`)
		assert.strictEqual(buffer.zoom, expected.zoom, `${where}: the rest of the view expected kept`)
		// the buffer is a CLONE: editing it never rewrites the baseline the guards compare against
		assert.notStrictEqual(buffer.sources, instance.data.entries[0].sources, `${where}: sources expected cloned`)
		assert.notStrictEqual(buffer.legend, instance.data.entries[0].legend, `${where}: legend expected cloned`)
	}



	it(`get_entry_buffer seeds from the stored entry (a clone) and from {} on an empty record`, async function() {

		const stored = stored_entry()
		const { instance } = await build_unmapped_instance('map_def_buffer', stored)

		const buffer = instance.get_entry_buffer(0)
		assert.deepEqual(buffer, stored, 'the buffer expected equal to the stored entry')
		assert.notStrictEqual(buffer, instance.data.entries[0], 'the buffer expected a clone')
		assert.strictEqual(instance.get_entry_buffer(0), buffer, 'a second call expected to return the SAME live buffer')
		await teardown(instance)

		const { instance : empty } = await build_unmapped_instance('map_def_buffer_empty', null)
		assert.deepEqual(empty.get_entry_buffer(0), {}, 'a record that stores nothing expected to start from {}')
		await teardown(empty)
	});



	it(`handle_coord_change before the map exists keeps the stored sources, legend and layers`, async function() {

		const stored = stored_entry()
		const { instance } = await build_unmapped_instance('map_def_coord', stored)

		instance.handle_coord_change(0, 'lat', 40.5)

		assert.strictEqual(instance.current_value[0].lat, 40.5, 'the typed value expected written')
		assert.strictEqual(instance.current_value[0].lon, stored.lon, 'the other half of the view expected kept')
		assert_whole_entry(instance, stored, 'handle_coord_change')
		assert.strictEqual(instance.data.entries[0].lat, stored.lat, 'the stored entry expected untouched')

		const item = instance.build_changed_data_item(0)
		assert.deepEqual(item.value.sources, stored.sources, 'the SENT value expected to carry the sources')
		assert.strictEqual(item.id, stored.id, 'the SENT item expected to target the stored id')

		await teardown(instance)
	});



	it(`update_input_values (a pan or zoom) before the map exists keeps the stored sources, legend and layers`, async function() {

		const stored = stored_entry()
		const { instance, map_container } = await build_unmapped_instance('map_def_view', stored)

		instance.update_input_values(0, {lat:41.5, lon:2.2, zoom:13}, map_container)

		assert.strictEqual(instance.current_value[0].zoom, 13, 'the view expected written')
		assert_whole_entry(instance, { ...stored, zoom : 13 }, 'update_input_values')

		await teardown(instance)
	});



	it(`drawing (update_draw_data) keeps the stored sources and legend`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_draw', stored)

		instance.ar_layer_loaded = [{ layer_id : instance.active_layer_id, layer_data : [] }]
		instance.FeatureGroup[instance.active_layer_id] = new L.FeatureGroup().addTo(instance.map)
		instance.create_point({ lat: 41.7665, lng: -2.4790 })

		assert.isOk(instance.current_value[0].lib_data.length > 0, 'the drawn layers expected written')
		assert.deepEqual(instance.current_value[0].sources, stored.sources, 'sources expected kept by a drawing')
		assert.deepEqual(instance.current_value[0].legend, stored.legend, 'legend expected kept by a drawing')
		assert.strictEqual(instance.current_value[0].zoom, stored.zoom, 'the view expected kept by a drawing')

		await teardown(instance)
	});



	it(`geo-tag insert and remove (layer_data_change) keep the stored sources and legend`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_tag', stored)

		instance.ar_layer_loaded	= []
		instance.layer_control		= instance.layer_control || L.control.layers({}).addTo(instance.map)
		const spy = stub_change_value(instance)

		// insert
		instance.layer_data_change({ action:'insert', tag_id:7, type:'geo' })
		await tick()
		assert.deepEqual(instance.current_value[0].sources, stored.sources, 'sources expected kept by a tag insert')
		assert.deepEqual(instance.current_value[0].legend, stored.legend, 'legend expected kept by a tag insert')
		assert.strictEqual(spy.calls[0].changed_data[0].value.zoom, stored.zoom, 'the SENT value expected whole')

		// remove, from an emptied buffer (a remove can be the first touch too)
		instance.current_value = []
		instance.layer_data_change({ action:'remove', tag_id:7, type:'geo' })
		await tick()
		assert.deepEqual(instance.current_value[0].sources, stored.sources, 'sources expected kept by a tag remove')
		assert.deepEqual(instance.current_value[0].legend, stored.legend, 'legend expected kept by a tag remove')

		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates borrows the VIEW only: the host keeps its own sources and legend, the observed record's never arrive`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_observer', stored)
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(true) // an own position: the user answers Replace

		const caller = {
			data					: { entries : [ { section_tipo: 'test3', section_id: 2 } ] },
			datum					: { data : [ {
				tipo		: 'hierarchy31',
				section_id	: 2,
				entries		: [ foreign_entry() ]
			} ] },
			request_config_object	: {}
		}
		const caller_before = JSON.stringify(caller.datum)

		await instance.map_update_coordinates({ changed_data : PICK, caller : caller })

		const buffer = instance.current_value[0]
		assert.strictEqual(buffer.lat, 40.1, 'the borrowed coordinate expected written')
		assert.strictEqual(buffer.zoom, 9, 'the borrowed zoom expected written')
		assert.deepEqual(buffer.sources, stored.sources, 'THIS record\'s sources expected kept')
		assert.deepEqual(buffer.legend, stored.legend, 'THIS record\'s legend expected kept')
		assert.notInclude(JSON.stringify(buffer), 'FOREIGN', 'nothing of the observed definition expected in the buffer')
		assert.notInclude(JSON.stringify(buffer), 'TOKEN', 'no foreign token expected in the buffer')

		assert.equal(spy.calls.length, 1, 'expected one change_value call')
		const sent = spy.calls[0].changed_data[0].value
		assert.deepEqual(sent.sources, stored.sources, 'the SENT value expected to carry THIS record\'s sources')
		assert.notInclude(JSON.stringify(sent), 'FOREIGN', 'the SENT value expected free of the observed definition')

		assert.equal(JSON.stringify(caller.datum), caller_before, 'the observed record\'s datum expected untouched')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates keeps THIS record's drawn shapes (lib_data) when the observed term has none`, async function() {

		// The observed toponymy term (hierarchy31) usually holds a point only. Its entry
		// replaces the buffer and is saved as an UPDATE of this record's item, which the
		// server applies as a whole-item replace (applyUpdate): a lib_data missing from
		// the sent value deletes the shapes the user drew on this record.
		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_observer_shapes', stored)
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(true) // an own position: the user answers Replace

		await instance.map_update_coordinates({ changed_data : PICK, caller : {
			data					: { entries : [ { section_tipo: 'test3', section_id: 2 } ] },
			datum					: { data : [ { tipo : 'hierarchy31', section_id : 2, entries : [ foreign_entry() ] } ] },
			request_config_object	: {}
		} })

		assert.deepEqual(instance.current_value[0].lib_data, stored.lib_data, 'THIS record\'s shapes expected kept in the buffer')
		assert.equal(spy.calls.length, 1, 'expected one change_value call')
		assert.deepEqual(spy.calls[0].changed_data[0].value.lib_data, stored.lib_data, 'the SENT value expected to carry THIS record\'s shapes')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	// the observed caller: an autocomplete holding one place (or several), whose datum
	// carries each place's own geolocation row
	const place_caller = function(places) {
		return {
			// every place the caller holds, in order: the last one is the pick
			data					: { entries : places.map(place => ({ section_tipo: place.section_tipo, section_id: place.section_id })) },
			datum					: { data : places.map(place => ({
				tipo			: 'hierarchy31',
				section_tipo	: place.section_tipo,
				section_id		: place.section_id,
				entries			: [ place.entry ]
			})) },
			request_config_object	: {}
		}
	}



	it(`map_update_coordinates: Keep leaves THIS record's own position untouched and saves nothing`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_observer_keep', stored)
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(false) // the user answers Keep

		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
			{ section_tipo : 'es1', section_id : 2, entry : foreign_entry() }
		]) })

		assert.equal(dialog.calls.length, 1, 'the Replace / Keep dialog expected for an own position')
		assert.equal(spy.calls.length, 0, 'Keep expected to save nothing')
		const buffer = instance.current_value?.[0] ?? instance.get_stored_entry(0)
		assert.strictEqual(buffer.lat, stored.lat, 'THIS record\'s lat expected kept')
		assert.strictEqual(buffer.lon, stored.lon, 'THIS record\'s lon expected kept')
		assert.deepEqual(buffer.lib_data, stored.lib_data, 'THIS record\'s shapes expected kept')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: a view equal to the configured default_view is replaced without asking`, async function() {

		const { instance } = await build_mapped_stored_instance('map_def_observer_default', {
			id : 5, lat : 20, lon : 0, zoom : 2, alt : null
		})
		instance.default_view = { lat : 20, lon : 0, zoom : 2 }
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(null)

		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
			{ section_tipo : 'es1', section_id : 2, entry : foreign_entry() }
		]) })

		assert.equal(dialog.calls.length, 0, 'no dialog expected for the default view')
		assert.equal(spy.calls.length, 1, 'the borrowed view expected saved')
		assert.strictEqual(spy.calls[0].changed_data[0].value.lat, 40.1, 'the place\'s lat expected sent')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: a view taken from a place the caller still holds is replaced without asking`, async function() {

		// the record's view is the first place's (stored as strings, as the thesaurus does);
		// a second place is added: the view was never the user's, nothing to ask
		const first = { id : 1, lat : '36.52171152', lon : '-6.28414575', zoom : 15, alt : 13 }
		const { instance } = await build_mapped_stored_instance('map_def_observer_held', {
			id : 5, lat : 36.52171152, lon : -6.28414575, zoom : 15, alt : null
		})
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(null)

		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
			{ section_tipo : 'es1', section_id : 1, entry : first },
			{ section_tipo : 'es1', section_id : 2, entry : foreign_entry() }
		]) })

		assert.equal(dialog.calls.length, 0, 'no dialog expected for a view borrowed from a held place')
		assert.equal(spy.calls.length, 1, 'the second place\'s view expected saved')
		assert.strictEqual(spy.calls[0].changed_data[0].value.lat, 40.1, 'the LAST place\'s lat expected sent')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: after one Replace, the next place replaces the borrowed view without asking`, async function() {

		const { instance } = await build_mapped_stored_instance('map_def_observer_twice', stored_entry())
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(true)

		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
			{ section_tipo : 'es1', section_id : 2, entry : foreign_entry() }
		]) })
		// the first place is gone from the caller (a single-value autocomplete replaced it)
		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
			{ section_tipo : 'es1', section_id : 3, entry : { id : 4, lat : 43.36, lon : -8.41, zoom : 13, alt : 0 } }
		]) })

		assert.equal(dialog.calls.length, 1, 'only the first pick expected to ask')
		assert.equal(spy.calls.length, 2, 'both picks expected saved')
		assert.strictEqual(instance.current_value[0].lat, 43.36, 'the second place\'s lat expected held')
		assert.deepEqual(instance.current_value[0].lib_data, stored_entry().lib_data, 'THIS record\'s shapes expected kept across both picks')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: a place with its OWN shapes lends its view only; THIS record's shapes stay`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_observer_place_shapes', stored)
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(true)

		const place_entry = foreign_entry()
		place_entry.lib_data = [{
			layer_id	: 1,
			layer_data	: { type:'FeatureCollection', features:[{
				type		: 'Feature',
				properties	: { layer_id : 1, boundary : 'PLACE_BOUNDARY' },
				geometry	: { type:'Polygon', coordinates:[[[-3.8,40],[-3.6,40],[-3.6,40.2],[-3.8,40]]] }
			}]}
		}]

		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
			{ section_tipo : 'es1', section_id : 2, entry : place_entry }
		]) })

		const sent = spy.calls[0].changed_data[0].value
		assert.deepEqual(sent.lib_data, stored.lib_data, 'THIS record\'s shapes expected sent')
		assert.notInclude(JSON.stringify(sent), 'PLACE_BOUNDARY', 'the place\'s shapes expected NOT copied into this record')
		assert.strictEqual(sent.id, stored.id, 'THIS record\'s item id expected')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: the place is matched by section_tipo AND section_id`, async function() {

		const { instance } = await build_mapped_stored_instance('map_def_observer_tipo', {
			id : 5, lat : 20, lon : 0, zoom : 2, alt : null
		})
		instance.default_view = { lat : 20, lon : 0, zoom : 2 }
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(null)

		// two toponymies hold the same section_id; the caller picked the fr1 one
		const caller = place_caller([
			{ section_tipo : 'es1', section_id : 7, entry : { id : 1, lat : 37.38, lon : -5.98, zoom : 12, alt : 0 } },
			{ section_tipo : 'fr1', section_id : 7, entry : { id : 1, lat : 48.85, lon : 2.35, zoom : 12, alt : 0 } }
		])

		await instance.map_update_coordinates({ changed_data : PICK, caller : caller })

		assert.strictEqual(spy.calls[0].changed_data[0].value.lat, 48.85, 'the fr1 place\'s lat expected, not the es1 one')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: after Keep, a refresh or reorder of the same place asks nothing and saves nothing`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_observer_kept', stored)
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(false) // Keep

		const caller = place_caller([ { section_tipo : 'es1', section_id : 2, entry : foreign_entry() } ])
		await instance.map_update_coordinates({ changed_data : PICK, caller : caller })
		// the caller's window-blur refresh publishes update_value again, same place
		await instance.map_update_coordinates({ caller : caller })

		assert.equal(dialog.calls.length, 1, 'the kept place expected asked about once')
		assert.equal(spy.calls.length, 0, 'nothing expected saved')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`map_update_coordinates: removing a place so an EARLIER one becomes last moves nothing`, async function() {

		const stored = stored_entry()
		const { instance } = await build_mapped_stored_instance('map_def_observer_removed', stored)
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(false) // Keep, for the place added

		const earlier	= { section_tipo : 'es1', section_id : 1, entry : { id : 1, lat : 37.38, lon : -5.98, zoom : 12, alt : 0 } }
		const added		= { section_tipo : 'es1', section_id : 2, entry : foreign_entry() }
		await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([earlier, added]) })
		// the added place is removed: the earlier one is last, but nobody picked it
		await instance.map_update_coordinates({ changed_data : [{ action : 'remove', id : 2, value : null }], caller : place_caller([earlier]) })

		assert.equal(dialog.calls.length, 1, 'only the added place expected asked about')
		assert.equal(spy.calls.length, 0, 'nothing expected saved')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	// PICK is what the legs below hand over: here it is what change_value PUBLISHES
	it(`map_update_coordinates: the event a real portal publishes tells a pick from a removal`, async function() {

		const portal = await get_instance({
			model : 'component_portal', tipo : 'test80', section_tipo : 'test3', section_id : 1,
			mode : 'edit', lang : 'lg-nolan', id_variant : 'geo_pick_' + Date.now()
		})
		await portal.build(true)
		const received = []
		const token = event_manager.subscribe('update_value_' + portal.id_base, (payload) => { received.push(payload) })
		const original_request = data_manager.request
		data_manager.request = async (options) => options.body?.action==='save'
			? { ok : true, data : { context : [], data : [] } }
			: original_request.call(data_manager, options)
		try {
			const insert = { action : 'insert', id : null, value : { section_tipo : 'test3', section_id : '2' } }
			const remove = { action : 'remove', id : 1, value : null }
			await portal.change_value({ changed_data : [Object.freeze(insert)], refresh : false })
			await portal.change_value({ changed_data : [Object.freeze(remove)], refresh : false, remove_dialog : () => true })
			assert.deepEqual(received.map(el => el.changed_data?.map(change => change.action)), [['insert'], ['remove']])
			assert.equal(received[0].caller, portal)
			assert.equal(received[0].changed_data[0].action, PICK[0].action)
		} finally {
			data_manager.request = original_request
			event_manager.unsubscribe(token)
			await portal.destroy(true, true, true)
		}
	});



	// RCZ-226: what was there at load is not a pick, whatever the first event is
	it(`map_update_coordinates: a refresh, a removal or a reorder as the FIRST event moves nothing; the next pick does`, async function() {

		const a = { section_tipo : 'es1', section_id : 1, entry : foreign_entry() }
		const b = { section_tipo : 'es1', section_id : 2, entry : { id : 1, lat : 37.38, lon : -5.98, zoom : 12, alt : 0 } }
		const first_events = {
			refresh	: { caller : place_caller([a]) },
			remove	: { caller : place_caller([a]), changed_data : [{ action : 'remove', id : 2, value : null }] },
			reorder	: { caller : place_caller([b, a]), changed_data : [{ action : 'sort_data', source_key : 0, target_key : 1 }] }
		}
		// an own position (it would ask), and nothing stored (it would save unasked)
		for (const stored of [stored_entry(), null]) {
			for (const [name, event] of Object.entries(first_events)) {
				const { instance } = await build_mapped_stored_instance('map_def_first_' + name + (stored ? '' : '_empty'), stored ?? stored_entry())
				if (!stored) {
					instance.current_value = []
					instance.data.entries = []
				}
				const spy = stub_change_value(instance)
				const dialog = stub_confirm(false)
				try {
					await instance.map_update_coordinates(event)
					assert.equal(dialog.calls.length, 0, `${name}: nothing asked`)
					assert.equal(spy.calls.length, 0, `${name}: nothing saved`)

					// CONTROL: a pick after it is one
					const c = { section_tipo : 'es1', section_id : 3, entry : { id : 1, lat : 1.5, lon : 2.5, zoom : 9, alt : 0 } }
					await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([a, c]) })
					assert.equal(dialog.calls.length + spy.calls.length, 1, `${name}: the next pick counts`)
				} finally {
					dialog.restore()
					spy.restore()
					await teardown(instance)
				}
			}
		}
	});



	it(`map_update_coordinates: a second event while the dialog is open opens no second dialog`, async function() {

		const { instance } = await build_mapped_stored_instance('map_def_observer_stacked', stored_entry())
		const spy = stub_change_value(instance)

		let answer = null
		const original = ui.confirm
		const calls = []
		ui.confirm = function(options) {
			calls.push(options)
			return new Promise(resolve => { answer = resolve })
		}

		try {
			const caller = place_caller([ { section_tipo : 'es1', section_id : 2, entry : foreign_entry() } ])
			const first		= instance.map_update_coordinates({ changed_data : PICK, caller : caller })
			const second	= instance.map_update_coordinates({ changed_data : PICK, caller : caller })
			await tick()
			answer(true)
			await Promise.all([first, second])

			assert.equal(calls.length, 1, 'one dialog expected')
			assert.equal(spy.calls.length, 1, 'one save expected')
		} finally {
			ui.confirm = original
			spy.restore()
			await teardown(instance)
		}
	});



	it(`map_update_coordinates: an instance destroyed while the dialog is open saves nothing`, async function() {

		const { instance } = await build_mapped_stored_instance('map_def_observer_gone', stored_entry())
		const spy = stub_change_value(instance)

		const original = ui.confirm
		ui.confirm = async function() {
			instance.status = 'destroyed' // the record was closed while the user read the dialog
			return true
		}

		try {
			await instance.map_update_coordinates({ changed_data : PICK, caller : place_caller([
				{ section_tipo : 'es1', section_id : 2, entry : foreign_entry() }
			]) })
			assert.equal(spy.calls.length, 0, 'nothing expected saved by a destroyed instance')
		} finally {
			ui.confirm = original
			spy.restore()
			instance.status = 'rendered'
			await teardown(instance)
		}
	});



	it(`map_update_coordinates onto a record WITHOUT a definition stores none (the observed one is not copied)`, async function() {

		const { instance } = await build_mapped_stored_instance('map_def_observer_bare', {
			id : 5, lat : 41, lon : 2, zoom : 7, alt : null
		})
		const spy = stub_change_value(instance)
		const dialog = stub_confirm(true) // an own position: the user answers Replace

		await instance.map_update_coordinates({ changed_data : PICK, caller : {
			data					: { entries : [ { section_tipo: 'test3', section_id: 2 } ] },
			datum					: { data : [ { tipo : 'hierarchy31', section_id : 2, entries : [ foreign_entry() ] } ] },
			request_config_object	: {}
		} })

		const buffer = instance.current_value[0]
		assert.strictEqual(buffer.lat, 40.1, 'the borrowed coordinate expected written')
		assert.notProperty(buffer, 'sources', 'the observed sources expected NOT copied')
		assert.notProperty(buffer, 'legend', 'the observed legend expected NOT copied')

		dialog.restore()
		spy.restore()
		await teardown(instance)
	});



	it(`the refresh button restores a CLONE of the stored entry, sources and legend included`, async function() {

		const stored = stored_entry()
		const { instance, node } = await build_mapped_stored_instance('map_def_refresh', stored)

		node.querySelector('.map_reload').click()
		await tick()

		assert_whole_entry(instance, stored, 'refresh')
		assert.isNotTrue(instance.is_data_changed, 'refresh expected to leave the component clean')

		// editing the restored buffer must not rewrite the baseline
		instance.current_value[0].sources[0].attribution = 'edited'
		assert.strictEqual(instance.data.entries[0].sources[0].attribution, 'Example Org', 'data.entries expected untouched')
		assert.strictEqual(instance.db_data.entries[0].sources[0].attribution, 'Example Org', 'db_data expected untouched')

		await teardown(instance)
	});



	it(`the refresh button discards what was drawn: nothing of it is left to save, on the map or in the record`, async function() {

		for (const stored of [stored_entry(), null]) {
			const { instance, node, map_container } = await build_unmapped_instance('map_def_refresh_drawn', stored, true)
			await instance.get_map(map_container, 0)
			instance.layers_loader({ load : 'full' })
			const drawn = () => Object.values(instance.FeatureGroup).flatMap(group => group.getLayers()).length
			const before = drawn()

			instance.create_point({ lat : 40, lng : 3 })
			assert.strictEqual(drawn(), before + 1, 'precondition: the point is drawn')
			assert.isNotEmpty(instance.data.changed_data, 'precondition: and queued to be saved')

			node.querySelector('.map_reload').click()
			await tick()

			assert.isEmpty(instance.data.changed_data ?? [], 'leaving the field expected to save nothing')
			assert.notInclude(get_unsaved_instances(), instance, 'expected no unsaved mark left')
			assert.strictEqual(drawn(), before, 'the map expected to show the stored shapes only')
			assert.deepEqual(instance.current_value[0], stored ?? undefined, 'the stored value expected')

			// the next drawing starts from the stored shapes
			instance.create_point({ lat : 42, lng : 1 })
			const features = instance.current_value[0].lib_data.flatMap(layer => layer.layer_data.features)
			assert.strictEqual(features.length, before + 1, 'the discarded point expected gone for good')

			await teardown(instance)
		}
	});



	describe(`save learns what the server owns`, function() {

		/** Replaces component_common.save for one call: the "server" answers with `echo` as the stored entries. */
		const with_saved_echo = async function(instance, echo_entries, api_response, work) {

			const original = component_common.prototype.save
			component_common.prototype.save = async function() {
				if (echo_entries) {
					this.data = { ...this.data, entries : echo_entries }
				}
				return api_response
			}
			try {
				return await work()
			} finally {
				component_common.prototype.save = original
			}
		}

		it(`a confirmed save takes the server's source numbers and normalized legend into the buffer`, async function() {

			const { instance } = await build_unmapped_instance('map_def_learn', null)

			// what the editor holds: a source with no number yet, a legend as typed
			instance.current_value[0] = {
				lat		: 41, lon : 2, zoom : 7, alt : 0,
				sources	: [{ type:'xyz', url:'https://t.example.org/{z}/{x}/{y}', params:{}, attribution:'' }],
				legend	: { title : '  T  ', groups : [] }
			}
			const echo = [{
				id		: 6, lat : 41, lon : 2, zoom : 7, alt : 0,
				sources	: [{ id : 3, type:'xyz', url:'https://t.example.org/{z}/{x}/{y}', params:{}, attribution:'' }],
				legend	: { title : 'T', groups : [] }
			}]

			await with_saved_echo(instance, echo, { ok : true, result : {} }, () => instance.save([{ action:'update', key:0, id:null, value:instance.current_value[0] }]))

			assert.strictEqual(instance.current_value[0].sources[0].id, 3, 'the server-issued source number expected learned')
			assert.strictEqual(instance.current_value[0].legend.title, 'T', 'the normalized legend expected learned')
			assert.strictEqual(instance.current_value[0].zoom, 7, 'the view expected untouched by learning')
			assert.notStrictEqual(instance.current_value[0].sources, echo[0].sources, 'the learned sources expected a clone')

			await teardown(instance)
		});



		it(`an echo without the keys deletes them from the buffer (the save removed them)`, async function() {

			const stored = stored_entry()
			const { instance } = await build_unmapped_instance('map_def_learn_removed', stored)
			// the buffer entry WITHOUT a legend key (absent, not undefined)
			const { legend: _legend, ...without_legend } = stored_entry()
			instance.current_value[0] = without_legend

			const echo = [{ id : 5, lat : 41.38, lon : 2.17, zoom : 12, alt : 16 }]
			await with_saved_echo(instance, echo, { ok : true, result : {} }, () => instance.save([{ action:'update', key:0, id:5, value:{} }]))

			assert.notProperty(instance.current_value[0], 'sources', 'sources expected removed from the buffer')
			assert.notProperty(instance.current_value[0], 'legend', 'legend expected absent')

			await teardown(instance)
		});



		it(`a FAILED save learns nothing: the unsaved edit is not overwritten by the previous model`, async function() {

			const stored = stored_entry()
			const { instance } = await build_unmapped_instance('map_def_learn_failed', stored)
			instance.current_value[0] = stored_entry()
			instance.current_value[0].sources[0].attribution = 'unsaved edit'

			const failure = { ok : false, error : { is_api_error : true, code : 'request.invalid_data', message : 'x' } }
			await with_saved_echo(instance, null, failure, () => instance.save([{ action:'update', key:0, id:5, value:{} }]))
			assert.strictEqual(instance.current_value[0].sources[0].attribution, 'unsaved edit', 'a failed save expected to leave the buffer alone')

			// a skipped save (concurrency guard, no change) answers false: nothing learned either
			await with_saved_echo(instance, null, false, () => instance.save([{ action:'update', key:0, id:5, value:{} }]))
			assert.strictEqual(instance.current_value[0].sources[0].attribution, 'unsaved edit', 'a skipped save expected to leave the buffer alone')

			await teardown(instance)
		});



		it(`learn_saved_map_definition leaves a record with no buffer alone`, async function() {

			const { instance } = await build_unmapped_instance('map_def_learn_nobuffer', stored_entry())

			assert.isFalse(instance.learn_saved_map_definition(0), 'no buffer expected: nothing to learn into')
			assert.isUndefined(instance.current_value[0], 'learning expected not to CREATE a buffer (an untouched record stores nothing)')

			await teardown(instance)
		});
	});
});


// TILES COME FROM THE SERVER, NEVER FROM A PROVIDER
// The component asks the same-origin tile proxy (`<DEDALO_CORE_URL>/api/v1/map_tile`) for every
// tile it can proxy: the built-in OpenStreetMap, the sources stored in the entry and the
// ontology's default sources. A request names a source and never carries an address, which
// is what keeps the page's CSP free of tile hosts and a canvas export of the map untainted
// (same-origin images can be read back). The core names no other provider: ArcGIS, DARE and the
// rest are ontology defaults, and one declared `delivery: 'direct'` is fetched by the browser from
// the template the server sent (WC-2026-12-07-map-sources-delivery).
describe(`COMPONENT_GEOLOCATION TILES GO THROUGH THE TILE PROXY`, function() {

	this.timeout(20000);

	const PROXY_PATH = '/api/v1/map_tile'

	/** A stored entry with two numbered sources and one that was never saved (no id). */
	const entry_with_sources = () => ({
		id			: 5,
		lat			: 41.38,
		lon			: 2.17,
		zoom		: 12,
		alt			: 16,
		lib_data	: [],
		sources		: [
			{ id : 2, type : 'xyz', url : 'https://tiles.example.org/{z}/{x}/{y}.png?key=TOKEN_SECRET', params : { min_zoom : 3, max_zoom : 14 }, attribution : 'Example <b>Org</b>' },
			{ id : 3, type : 'wms', url : 'https://wms.example.org/service', params : { version:'1.3.0', layers:'roads', styles:'', format:'image/png', transparent:true, crs:'EPSG:3857' }, attribution : '' },
			{ type : 'xyz', url : 'https://unsaved.example.org/{z}/{x}/{y}.png', params : {}, attribution : 'never saved' }
		]
	})

	/** Builds an instance with the ontology defaults the server would send, and its map (over the OSM base). */
	// `tile_direct` is pinned (default: none — the proxy posture), never borrowed from the suite
	// server's configured origin: which built-ins the browser loads itself is the server's call
	// per installation (core/geo/tile_proxy/direct_tiles.ts), and each test names the one it is about
	const build_mapped = async function(id_variant, entry, defaults=[{ id : 'regional', label : 'Regional base', type : 'xyz' }], tile_direct=[]) {

		const instance = await build_empty_instance(id_variant)
		instance.data.entries	= entry ? [entry] : []
		instance.db_data		= JSON.parse(JSON.stringify(instance.data))
		instance.context.features	= { ...(instance.context.features || {}), tile_direct : tile_direct }
		// what the server sends: id, label, type and what the page needs to draw the layer
		// (attribution, an xyz source's zoom bounds, a wms source's crs) — never an address
		instance.context.properties	= {
			...(instance.context.properties || {}),
			map_sources : defaults
		}

		const node = await instance.render()
		component_container.appendChild(node)
		await instance.get_map(node.content_data[0].map_container, 0)
		assert.isOk(instance.map, 'Leaflet map expected')

		return instance
	}

	const teardown = async function(instance) {
		await instance.destroy(true)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	}

	/** The address Leaflet would request for tile (z=3, x=4, y=2) of `layer`, resolved against the page. */
	const tile_address = (layer) => new URL(layer.getTileUrl({ x : 4, y : 2, z : 3 }), window.location.href)



	it(`get_tile_url names a source and never carries an address; {z}, {x}, {y} stay literal for Leaflet`, async function() {

		const instance = await build_empty_instance('tiles_url')

		const builtin = instance.get_tile_url({ builtin : 'osm' })
		const stored = instance.get_tile_url({ source_id : 7 })
		const named = instance.get_tile_url({ default_id : 'regional' })

		for (const url of [builtin, stored, named]) {
			assert.isTrue(url.startsWith(DEDALO_CORE_URL + PROXY_PATH + '?'), 'expected the proxy under DEDALO_CORE_URL: ' + url)
			assert.notMatch(url, /^[a-z]+:\/\//i, 'expected no scheme: the page asks itself')
			assert.include(url, 'section_tipo=' + encodeURIComponent(instance.section_tipo))
			assert.include(url, 'component_tipo=' + encodeURIComponent(instance.tipo))
			assert.isTrue(url.endsWith('&z={z}&x={x}&y={y}'), 'expected the placeholders literal: ' + url)
		}
		assert.include(builtin, 'builtin=osm')
		assert.notInclude(builtin, 'section_id', 'a built-in expected to name no record')
		assert.include(stored, 'section_id=' + encodeURIComponent(instance.section_id))
		assert.include(stored, 'source_id=7')
		assert.include(named, 'default_id=regional')
		assert.notInclude(named, 'source_id')
	});



	it(`the OSM base layer comes from the proxy, not from openstreetmap.org`, async function() {

		{
			const provider = 'base map'

			const instance = await build_mapped('tiles_osm_' + provider, null)

			const osm_layers = []
			instance.map.eachLayer(layer => {
				if (layer instanceof L.TileLayer) osm_layers.push(layer)
			})
			assert.isOk(osm_layers.length>0, provider + ': a tile layer expected on the map')
			for (const layer of osm_layers) {
				const address = tile_address(layer)
				assert.strictEqual(address.origin, window.location.origin, provider + ': expected a same-origin tile: ' + address.href)
				assert.strictEqual(address.pathname, DEDALO_CORE_URL + PROXY_PATH)
				assert.strictEqual(address.searchParams.get('builtin'), 'osm')
				// Leaflet fills {z} from the layer's own zoom (the map's), {x} and {y} from the tile
				assert.strictEqual(address.searchParams.get('z'), String(instance.map.getZoom()))
				assert.strictEqual(address.searchParams.get('x'), '4')
				assert.strictEqual(address.searchParams.get('y'), '2')
				assert.notInclude(address.href, 'openstreetmap.org')
			}
			assert.include(osm_layers[0].options.attribution, 'OpenStreetMap', provider + ': the attribution expected shown')

			await teardown(instance)
		}
	});



	it(`an installation the server lists OSM as direct for: the browser loads OpenStreetMap itself — the registry template, its attribution, zoom 19 — and nothing else leaves the proxy`, async function() {

		{
			const provider = 'base map'

			const instance = await build_mapped('tiles_direct_' + provider, entry_with_sources(), undefined, ['osm'])

			const tile_layers = []
			instance.map.eachLayer(layer => {
				if (layer instanceof L.TileLayer) tile_layers.push(layer)
			})
			const direct = tile_layers.filter(layer => tile_address(layer).origin==='https://tile.openstreetmap.org')
			assert.isOk(direct.length>0, provider + ': the OpenStreetMap layer expected direct')
			for (const layer of direct) {
				// the exact registry template, filled by Leaflet: no subdomain, no proxy query
				assert.strictEqual(tile_address(layer).href, `https://tile.openstreetmap.org/${instance.map.getZoom()}/4/2.png`)
				assert.strictEqual(layer.options.maxZoom, 19, provider + ': OpenStreetMap serves zoom 19 at most')
				assert.include(layer.options.attribution, 'OpenStreetMap', provider + ': the attribution expected shown')
			}
			// no layer asks the proxy for the built-in it was told to load directly
			for (const layer of tile_layers) {
				assert.notStrictEqual(tile_address(layer).searchParams.get('builtin'), 'osm', provider)
			}
			// the stored and default sources still go through the proxy, by id
			for (const item of Object.values(instance.source_layers)) {
				assert.strictEqual(tile_address(item.layer).origin, window.location.origin, provider)
			}

			await teardown(instance)
		}
	});



	it(`the map has ONE base layer, OpenStreetMap: no third-party provider is drawn by the core`, async function() {

		const instance = await build_mapped('tiles_no_provider', null, [])
		const layers = []
		instance.map.eachLayer(layer => {
			if (layer instanceof L.TileLayer) layers.push(layer)
		})
		assert.strictEqual(layers.length, 1, 'one base layer expected')
		assert.strictEqual(layers[0], instance.tile_layer)
		assert.strictEqual(tile_address(layers[0]).searchParams.get('builtin'), 'osm')
		await teardown(instance)
	});



	it(`a DIRECT ontology default is drawn from the template the server sent; a relayed one still goes through the proxy`, async function() {

		const defaults = [
			{ id : 'regional', label : 'Regional base', type : 'xyz', delivery : 'relay' },
			{ id : 'esri', label : 'Esri imagery', type : 'xyz', delivery : 'direct', url : 'https://direct.example.org/{z}/{y}/{x}', attribution : 'Tiles (c) Esri', max_zoom : 18 },
			// a direct entry the page cannot use is not offered at all
			{ id : 'plain_http', label : 'http', type : 'xyz', delivery : 'direct', url : 'http://direct.example.org/{z}/{x}/{y}' },
			{ id : 'wms_direct', label : 'wms', type : 'wms', delivery : 'direct', url : 'https://direct.example.org/wms' },
			{ id : 'no_url', label : 'no url', type : 'xyz', delivery : 'direct' }
		]
		const instance = await build_mapped('tiles_direct_default', null, defaults)

		assert.deepEqual(Object.keys(instance.source_layers).sort(), ['default:esri', 'default:regional'])
		const direct = instance.source_layers['default:esri'].layer
		// the layer is not on the map yet (overlays start off), so Leaflet has no zoom to fill: fill the template it holds
		assert.strictEqual(direct._url, 'https://direct.example.org/{z}/{y}/{x}', 'the template the server sent, unchanged')
		assert.strictEqual(L.Util.template(direct._url, { x : 4, y : 2, z : 3 }), 'https://direct.example.org/3/2/4')
		assert.strictEqual(direct.options.maxNativeZoom, 18)
		assert.include(direct.options.attribution, 'Esri')
		const relayed = instance.source_layers['default:regional'].layer
		assert.strictEqual(tile_address(relayed).origin, window.location.origin)
		assert.strictEqual(tile_address(relayed).searchParams.get('default_id'), 'regional')

		// get_direct_tile_url hands out a template only for a direct DEFAULT over https
		assert.strictEqual(instance.get_direct_tile_url({ kind : 'default', direct_url : 'https://a.example.org/{z}/{x}/{y}' }), 'https://a.example.org/{z}/{x}/{y}')
		assert.isNull(instance.get_direct_tile_url({ kind : 'stored', direct_url : 'https://a.example.org/{z}/{x}/{y}' }))
		assert.isNull(instance.get_direct_tile_url({ kind : 'default', direct_url : 'http://a.example.org/{z}/{x}/{y}' }))
		assert.isNull(instance.get_direct_tile_url({ kind : 'default' }))

		await teardown(instance)
	});



	it(`is_direct_builtin reads only a list of ids: absent or malformed is the proxy path`, async function() {

		const instance = await build_empty_instance('tiles_direct_shape')
		await instance.load_libs() // Leaflet, for the layers built below without a map

		for (const tile_direct of [undefined, null, 'osm', { osm : true }, [], ['ign_admin_units'], [['osm']]]) {
			instance.context.features = { ...(instance.context.features || {}), tile_direct : tile_direct }
			assert.isFalse(instance.is_direct_builtin('osm'), JSON.stringify(tile_direct) + ': expected the proxy')
			const address = new URL(instance.get_builtin_layer('osm').getTileUrl({ x : 4, y : 2, z : 3 }), window.location.href)
			assert.strictEqual(address.origin, window.location.origin)
			assert.strictEqual(address.searchParams.get('builtin'), 'osm')
		}
		instance.context.features = { ...(instance.context.features || {}), tile_direct : ['osm'] }
		assert.isTrue(instance.is_direct_builtin('osm'))
		// only OpenStreetMap has a direct path: another id listed is still asked of the proxy
		instance.context.features = { ...(instance.context.features || {}), tile_direct : ['ign_admin_units'] }
		const ign = new URL(instance.get_builtin_layer('ign_admin_units').getTileUrl({ x : 4, y : 2, z : 3 }), window.location.href)
		assert.strictEqual(ign.origin, window.location.origin)

		await instance.destroy(true)
	});



	it(`stored and default sources are offered as switchable overlays through the proxy — by id, never by address`, async function() {

		const instance = await build_mapped('tiles_sources', entry_with_sources())

		assert.deepEqual(Object.keys(instance.source_layers).sort(), ['default:regional', 'stored:2', 'stored:3'], 'expected the numbered stored sources and the default — not the unsaved one')

		const stored = tile_address(instance.source_layers['stored:2'].layer)
		assert.strictEqual(stored.origin, window.location.origin)
		assert.strictEqual(stored.searchParams.get('source_id'), '2')
		assert.strictEqual(stored.searchParams.get('section_id'), String(instance.section_id))
		assert.strictEqual(tile_address(instance.source_layers['stored:3'].layer).searchParams.get('source_id'), '3', 'a wms source is a tile layer too: the server computes the bbox')
		assert.strictEqual(tile_address(instance.source_layers['default:regional'].layer).searchParams.get('default_id'), 'regional')

		// nothing the page holds about a source's address reaches a tile request
		for (const item of Object.values(instance.source_layers)) {
			const href = tile_address(item.layer).href
			for (const secret of ['tiles.example.org', 'wms.example.org', 'TOKEN_SECRET', 'unsaved.example.org', 'service']) {
				assert.notInclude(href, secret)
			}
		}

		// the xyz source's own zoom bounds: nothing is asked for BELOW its first zoom (minZoom — a
		// minNativeZoom would scale that zoom's tiles down and ask for four times as many per level),
		// and Leaflet scales the last zoom's tiles UP beyond it (maxNativeZoom)
		const options = instance.source_layers['stored:2'].layer.options
		assert.strictEqual(options.minZoom, 3)
		assert.isUndefined(options.minNativeZoom, 'minNativeZoom expected unset: it multiplies the tiles asked for')
		assert.strictEqual(options.maxNativeZoom, 14)

		// the attribution is data: markup in it is escaped before Leaflet's HTML sink
		assert.strictEqual(options.attribution, 'Example &lt;b&gt;Org&lt;/b&gt;')

		// offered, not switched on: opening a map loads no tile from a source nobody asked to see
		for (const item of Object.values(instance.source_layers)) {
			assert.isFalse(instance.map.hasLayer(item.layer), 'a source expected OFF until the viewer switches it on')
		}
		const offered = instance.layer_control._layers.filter(item => item.overlay && item.layer.options.dedalo_source)
		assert.strictEqual(offered.length, 3, 'expected the three sources in the layer control as overlays')

		await teardown(instance)
	});



	it(`an ontology default is drawn with what the server tells the picker: its zoom bounds and its attribution`, async function() {

		const defaults = [
			{ id : 'bounded', label : 'Bounded base', type : 'xyz', attribution : 'Bounded <i>Org</i>', min_zoom : 4, max_zoom : 12 },
			{ id : 'plain', label : 'Plain base', type : 'xyz' }
		]
		const instance = await build_mapped('tiles_default_params', null, defaults)

		const bounded = instance.source_layers['default:bounded'].layer.options
		assert.strictEqual(bounded.minZoom, 4, 'a default xyz source expected to ask for nothing below its first zoom')
		assert.isUndefined(bounded.minNativeZoom)
		assert.strictEqual(bounded.maxNativeZoom, 12, 'and to scale up beyond its last zoom, not be asked for tiles the provider has not')
		assert.strictEqual(bounded.attribution, 'Bounded &lt;i&gt;Org&lt;/i&gt;', 'the licence’s attribution expected shown, escaped before the HTML sink')
		assert.strictEqual(instance.source_layers['default:bounded'].name, 'Bounded base')

		const plain = instance.source_layers['default:plain'].layer.options
		assert.strictEqual(plain.minZoom, 0)
		assert.isUndefined(plain.minNativeZoom)
		assert.strictEqual(plain.maxNativeZoom, 22)
		assert.strictEqual(plain.attribution, '')

		await teardown(instance)
	});



	it(`the layer control never turns a source's name into markup: a hostile default label and a hostile attribution are text`, async function() {

		// The server refuses `<` and `>` in both (save time for a stored source, read time for an ontology
		// default). The page does not rely on it: Leaflet's layer control writes the name as HTML.
		const hostile = '<img src=x onerror="window.dedalo_label_xss=1">'
		window.dedalo_label_xss = 0
		const entry = entry_with_sources()
		entry.sources[0].attribution = hostile
		const defaults = [{ id : 'hostile', label : hostile, type : 'xyz', attribution : '' }]
		const instance = await build_mapped('tiles_label_markup', entry, defaults)
		await tick()

		const container = instance.layer_control.getContainer()
		assert.isNull(container.querySelector('img'), 'a label expected to be text, never an element')
		assert.isNull(container.querySelector('[onerror]'), 'no element with an event handler expected in the control')
		assert.include(container.textContent, hostile, 'expected the label shown as the text it is')
		assert.strictEqual(window.dedalo_label_xss, 0, 'nothing expected to have run')
		// the raw name stays what the data said: only the sink gets the escaped one
		assert.strictEqual(instance.source_layers['default:hostile'].name, hostile)

		await teardown(instance)
	});



	/**
	* An <img> that records every time its src is set, starting at `address`. The property is
	* replaced, so setting it loads nothing: no tile leaves the page.
	*/
	const make_recording_tile = (address) => {
		const tile = document.createElement('img')
		const state = { value : address, sets : 0 }
		Object.defineProperty(tile, 'src', {
			configurable : true,
			get : () => state.value,
			set : (value) => { state.sets++; state.value = value }
		})
		component_container.appendChild(tile)
		return { tile, state }
	}

	/** Run `body` with `fetch` answering every TILE request with the proxy refusal `code` (`status`). */
	const with_refusal = async (code, status, body) => {
		const real_fetch = window.fetch
		const asked = []
		window.fetch = async (address, init) => {
			// the page's own API traffic goes on as usual: only a tile question is answered here
			if (!String(address).includes(PROXY_PATH)) {
				return real_fetch(address, init)
			}
			asked.push(String(address))
			return new Response(JSON.stringify({ ok : false, request_id : 'x', error : { code : code, retryable : code!=='external.disabled' } }), { status : status, headers : { 'Content-Type' : 'application/json' } })
		}
		try {
			await body(asked)
		} finally {
			window.fetch = real_fetch
		}
	}

	const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

	/** A proxy tile address of `instance` (what Leaflet would set as the <img> src). */
	const proxy_tile = (instance, x) => instance.get_tile_url({ default_id : 'regional' }).replace('{z}', '3').replace('{x}', String(x)).replace('{y}', '1')



	it(`a tile the proxy refused is asked for again, twice at most, and never once it has left the page`, async function() {

		const instance = await build_mapped('tiles_retry', null)
		instance.tile_retry_delays = [5, 5]
		const layer = instance.source_layers['default:regional'].layer

		await with_refusal('rate.limited', 429, async (asked) => {

			const kept = make_recording_tile(proxy_tile(instance, 1))
			for (let failure = 0; failure<4; failure++) {
				layer.fire('tileerror', { tile : kept.tile, coords : { x : 1, y : 1, z : 3 }, error : new Event('error') })
				await wait(40)
			}
			assert.strictEqual(kept.state.sets, 2, 'expected two retries and then the tile left alone')
			// (the map's own base layer may ask about ITS tiles meanwhile: only this layer's count)
			assert.strictEqual(asked.filter(address => address.includes('default_id=regional')).length, 1, 'the refusal of a layer expected asked about ONCE')

			const gone = make_recording_tile(proxy_tile(instance, 2))
			layer.fire('tileerror', { tile : gone.tile, coords : { x : 2, y : 1, z : 3 }, error : new Event('error') })
			gone.tile.remove()
			await wait(40)
			assert.strictEqual(gone.state.sets, 0, 'a tile that left the page expected not to be asked for again')

			// the built-in layers on the proxy retry as well
			const osm = instance.get_osm_layer()
			const builtin = make_recording_tile(new URL(instance.get_tile_url({ builtin : 'osm' }).replace('{z}', '3').replace('{x}', '3').replace('{y}', '1'), window.location.href).href)
			osm.fire('tileerror', { tile : builtin.tile, coords : { x : 3, y : 1, z : 3 }, error : new Event('error') })
			await wait(40)
			assert.strictEqual(builtin.state.sets, 1)
		})

		await teardown(instance)
	});



	it(`a layer the proxy refuses FOR GOOD (external.disabled) is not retried; a provider's own address is never retried`, async function() {

		const instance = await build_mapped('tiles_retry_final', null)
		instance.tile_retry_delays = [5, 5]
		const layer = instance.source_layers['default:regional'].layer

		await with_refusal('external.disabled', 503, async (asked) => {
			const tiles = [make_recording_tile(proxy_tile(instance, 1)), make_recording_tile(proxy_tile(instance, 2))]
			for (let failure = 0; failure<3; failure++) {
				for (const [index, item] of tiles.entries()) {
					layer.fire('tileerror', { tile : item.tile, coords : { x : index, y : 1, z : 3 }, error : new Event('error') })
				}
				await wait(40)
			}
			for (const item of tiles) {
				assert.strictEqual(item.state.sets, 0, 'a configuration refusal expected never retried')
			}
			assert.strictEqual(asked.filter(address => address.includes('default_id=regional')).length, 1, 'asked about once for the whole layer')
		})

		// the DIRECT OpenStreetMap layer: a failure is OpenStreetMap's answer to the browser — no
		// retry, and no question asked of anyone
		instance.context.features = { ...(instance.context.features || {}), tile_direct : ['osm'] }
		const direct = instance.get_osm_layer()
		await with_refusal('rate.limited', 429, async (asked) => {
			const item = make_recording_tile('https://tile.openstreetmap.org/3/4/2.png')
			for (let failure = 0; failure<3; failure++) {
				direct.fire('tileerror', { tile : item.tile, coords : { x : 4, y : 2, z : 3 }, error : new Event('error') })
				await wait(40)
			}
			assert.strictEqual(item.state.sets, 0, 'a direct OpenStreetMap tile expected never retried')
			assert.deepEqual(asked.filter(address => !address.includes('builtin=osm')), [])
			// nor is another provider's address on a proxied layer (a data URI, an ArcGIS tile)
			for (const address of ['data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'https://server.arcgisonline.com/x/3/2/4']) {
				const other = make_recording_tile(address)
				layer.fire('tileerror', { tile : other.tile, coords : { x : 9, y : 1, z : 3 }, error : new Event('error') })
				await wait(40)
				assert.strictEqual(other.state.sets, 0, address)
			}
			// nothing but the map's own proxied base layer (its real tiles) asked anything
			assert.deepEqual(asked.filter(address => !address.includes('builtin=osm')), [])
		})

		await teardown(instance)
	});



	it(`a WMS source in a geographic CRS is not asked for below zoom 8; in the map's own CRS it is asked for at every zoom`, async function() {

		const wms = (id, crs) => ({ id : id, type : 'wms', url : 'https://wms.example.org/service', params : { version:'1.3.0', layers:'roads', styles:'', format:'image/png', transparent:true, crs:crs }, attribution : '' })
		const entry = entry_with_sources()
		entry.sources = [wms(2, 'EPSG:4258'), wms(3, 'EPSG:3857'), wms(4, 'EPSG:4326')]
		const defaults = [
			{ id : 'geographic', label : 'Geographic', type : 'wms', attribution : 'WMS', crs : 'EPSG:4326' },
			{ id : 'mercator', label : 'Mercator', type : 'wms', attribution : 'WMS', crs : 'EPSG:3857' }
		]
		const instance = await build_mapped('tiles_geographic', entry, defaults)

		for (const key of ['stored:2', 'stored:4', 'default:geographic']) {
			assert.strictEqual(instance.source_layers[key].layer.options.minZoom, 8, key + ': a geographic-CRS tile is relayed from zoom 8 up')
		}
		for (const key of ['stored:3', 'default:mercator']) {
			assert.strictEqual(instance.source_layers[key].layer.options.minZoom, 0, key + ': a mercator WMS source expected at every zoom')
		}

		await teardown(instance)
	});



	it(`a source that starts at zoom 8 asks for NO tile at zoom 2 — not the tens of thousands that scaling its zoom-8 tiles down would`, async function() {

		const instance = await build_mapped('tiles_min_zoom', entry_with_sources(), [
			{ id : 'regional', label : 'Regional', type : 'xyz', attribution : '', min_zoom : 8, max_zoom : 14 }
		])
		instance.move_camera(20, 0, 2)
		await tick()

		const layer = instance.source_layers['default:regional'].layer
		layer.addTo(instance.map)
		// a layer built on `minZoom` loads a tile only inside its range: at zoom 2 it is outside
		assert.strictEqual(layer.getContainer().querySelectorAll('img').length, 0, 'no tile expected below the source’s first zoom')
		assert.strictEqual(Object.keys(layer._tiles).length, 0)

		// …and from its first zoom on it asks, as a layer should (the base layer shows the cost of a viewport)
		instance.move_camera(20, 0, 8)
		await tick()
		assert.isAbove(Object.keys(layer._tiles).length, 0, 'tiles expected once the zoom is inside the source’s range')
		assert.isBelow(Object.keys(layer._tiles).length, 200, 'a viewport of tiles expected, never a multiple of it')

		// the layer control greys the checkbox of a source out of its range instead of letting it be switched on
		instance.move_camera(20, 0, 2)
		await tick()
		assert.strictEqual(Object.keys(layer._tiles).length, 0, 'zooming back out expected to release the tiles')

		await teardown(instance)
	});



	it(`a source stays OVER the base map: toggling the theme (which re-adds the OSM base) does not cover it, and the control numbers every base below every source`, async function() {

		const stacking = (layer) => Number(window.getComputedStyle(layer.getContainer()).zIndex)

		// the OSM provider rebuilds its base layer — which is not in the layer control — when the page theme changes.
		// The control numbers the sources 1, 2, 3 … so a base left at Leaflet's default 1 covers the first of them
		const instance = await build_mapped('tiles_stacking', entry_with_sources())
		const first = instance.source_layers['stored:2'].layer
		const second = instance.source_layers['stored:3'].layer
		first.addTo(instance.map)
		second.addTo(instance.map)
		const root = document.documentElement
		const theme_before = root.getAttribute('data-theme')

		const base_before = instance.tile_layer
		root.setAttribute('data-theme', theme_before==='dark' ? 'light' : 'dark')
		await tick()
		await new Promise(resolve => setTimeout(resolve, 20))
		if (theme_before===null) root.removeAttribute('data-theme')
		else root.setAttribute('data-theme', theme_before)

		assert.notStrictEqual(instance.tile_layer, base_before, 'the theme toggle expected to have rebuilt the base layer')
		assert.isTrue(instance.map.hasLayer(first) && instance.map.hasLayer(second), 'the sources expected still on the map')
		for (const source of [first, second]) {
			assert.isAbove(stacking(source), stacking(instance.tile_layer), 'a source expected stacked over the base that was added after it (source ' + stacking(source) + ', base ' + stacking(instance.tile_layer) + ')')
		}
		// …and the first source, which the control numbers 1, is the one a default-numbered base used to cover
		assert.strictEqual(stacking(first), 1)
		assert.strictEqual(stacking(instance.tile_layer), 0)

		await teardown(instance)

		// the control holds no base map of its own (the provider bases are gone): every entry is an overlay
		const plain = await build_mapped('tiles_stacking_base', entry_with_sources())
		assert.deepEqual(plain.layer_control._layers.filter(item => !item.overlay), [], 'no base map expected in the control')
		await teardown(plain)
	});



	it(`a source overlay is not a drawing layer: it never becomes the active layer and 'full' never switches it on`, async function() {

		const instance = await build_mapped('tiles_hazards', entry_with_sources())
		const source_layer = instance.source_layers['stored:2'].layer

		instance.active_layer_id = 7
		instance.map.fire('overlayadd', { layer : source_layer, name : 'Example' })
		assert.strictEqual(instance.active_layer_id, 7, 'a source switched on expected NOT to take over the active drawing layer')
		// …while a drawing layer still does
		instance.map.fire('overlayadd', { layer : new L.FeatureGroup(), name : 9 })
		assert.strictEqual(instance.active_layer_id, 9, 'a drawing layer expected to become active')

		instance.layers_loader({ load : 'full' })
		for (const item of Object.values(instance.source_layers)) {
			assert.isFalse(instance.map.hasLayer(item.layer), "layers_loader('full') expected to leave tile sources off")
		}

		await teardown(instance)
	});



	it(`the layer control always exists when a layer is loaded: the OSM provider no longer meets \`false.addOverlay\``, async function() {

		// the OSM provider builds no control with its base layer; the map's first drawing layer
		// (loaded when the map is ready) used to call addOverlay on `false`
		const instance = await build_mapped('tiles_control', null, [])
		await tick()

		assert.isOk(instance.layer_control, 'loading the first drawing layer expected to create the control it adds to')
		assert.isOk(instance.FeatureGroup[instance.active_layer_id], 'the drawing layer expected loaded')
		assert.strictEqual(Object.keys(instance.source_layers).length, 0, 'no sources expected to be offered when there are none')

		await teardown(instance)
	});



	it(`build_source_layers is idempotent: a second call replaces the layers, and a stored entry without sources offers only the defaults`, async function() {

		const instance = await build_mapped('tiles_rebuild', entry_with_sources())
		const first = instance.source_layers['stored:2'].layer

		assert.deepEqual(instance.build_source_layers(0).sort(), ['default:regional', 'stored:2', 'stored:3'])
		assert.notStrictEqual(instance.source_layers['stored:2'].layer, first, 'expected a fresh layer')
		const in_control = instance.layer_control._layers.filter(item => item.layer.options.dedalo_source)
		assert.strictEqual(in_control.length, 3, 'expected no duplicate in the control after a rebuild')

		// the saved sources changed (a save echo): the layers follow
		instance.data.entries[0].sources = [instance.data.entries[0].sources[1]]
		assert.deepEqual(instance.build_source_layers(0).sort(), ['default:regional', 'stored:3'])
		assert.strictEqual(instance.layer_control._layers.filter(item => item.layer.options.dedalo_source).length, 2)

		await teardown(instance)
	});



	it(`destroy releases the source layers with the map`, async function() {

		const instance = await build_mapped('tiles_destroy', entry_with_sources())
		assert.isOk(Object.keys(instance.source_layers).length>0)

		await instance.destroy(true)

		assert.deepEqual(instance.source_layers, {}, 'expected the source layers forgotten')
		assert.isNull(instance.map)
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild)
		}
	});
});



// @license-end
