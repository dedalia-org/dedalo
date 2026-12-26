// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

import {
	elements
} from './elements.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {assert_same_items, assert_saved, saved_entries} from './save_outcome.js'
import {owned_target} from './owned_target.js'



// Per-suite test3 record isolation (WC-021 in-run isolation): this is the
// all-component save SWEEP — it clears and re-inserts random values into
// EVERY test3 element. It writes to its OWN record (test3/10, a clone of
// record 1 provisioned by the canonical seed) so its churn never poisons the
// record another (read) suite is asserting against. Non-test3 elements (e.g.
// component_external → zenon1) keep their own section_id.
const SWEEP_SECTION_ID = 10



// AUTOREFERENCE — why a random locator is steered off the host record.
// component_portal (test80) targets test3 itself, and fn.random_locator draws
// section_id from 1..50. The save door REFUSES a locator that addresses the
// record it is saved on (relations/save.ts 'autoreference', PHP :1082 — the
// infinite-loop guard; locator law: loose section_id), so the stored and the
// returned value are both empty. The draw hit the sweep record (10) 1 time in
// 50: 'component_portal. Data save using API … expected {type:dd151,
// section_id:10,section_tipo:test3,from_component_tipo:test80} to deeply equal
// {}' plus the matching read-back red, measured 1 run in 7. The server was
// right; the test asked for a value the contract forbids. A hit is moved to
// the next id in the same 1..50 range — deterministic, never the host.
const without_autoreference = function(value, host_section_tipo, host_section_id) {
	const fix = (item) => {
		if (item && typeof item==='object'
			&& item.section_tipo===host_section_tipo
			&& item.section_id!==undefined
			&& Number(item.section_id)===Number(host_section_id)) {
			return {...item, section_id: (Number(host_section_id) % 50) + 1}
		}
		return item
	}
	return Array.isArray(value) ? value.map(fix) : fix(value)
}



describe("COMPONENTS DATA CHANGES", async function() {

	this.timeout(10000);

	for (let i = 0; i < elements.length; i++) {

		// if (elements[i].model!=='component_av') continue;

		// skip save compare test on some components like password
			if (elements[i].test_save===false) {
				console.log(`* Skip non test save element ${elements[i].model}:`, elements[i]);
				continue
			}

		const element = elements[i]
			  element.mode = 'edit' // force edit mode

		// Redirect test3 writes to this sweep's private record (leaves other
		// sections — e.g. component_external's zenon1 — untouched).
		const sweep_section_id = element.section_tipo === 'test3'
			? SWEEP_SECTION_ID
			: element.section_id

		describe(element.model, async function() {

			let old_instance = null
			let new_instance = null

			// new_value. Calculated as random proper data for current component,
			// never a link from the sweep record to itself (see AUTOREFERENCE).
			// An element declaring `owned_target` points at a record this suite
			// BUILDS in before() and sweeps in after() (owned_target.js), so its
			// value is only known once that record exists.
				const make_new_value = (target_section_id) => without_autoreference(
					element.new_value(element.new_value_params, target_section_id),
					element.section_tipo,
					sweep_section_id
				)
				const target = element.owned_target
					? owned_target(element, sweep_section_id)
					: null
				let new_value = target ? null : make_new_value()

				if (target) {
					before(async function() {
						new_value = make_new_value(await target.setup())
					})
					after(async function() {
						await target.teardown()
					})
				}

			// TEST data save
				it(`${element.model}. Data save using API`, async function() {

					this.timeout(10000);

					const options = {
						id_variant		: Math.random() + '-' + Math.random(),
						lang			: element.lang,
						mode			: 'edit',
						model			: element.model,
						section_id		: sweep_section_id,
						section_tipo	: element.section_tipo,
						tipo			: element.tipo,
						view			: element.view
					}

					// old_instance
						// init and build instance
							old_instance = await get_instance(options)
							await old_instance.build(true)

						// Clear existing data first to avoid id collision
							const clear_changed_data = [Object.freeze({
								action	: 'set_data',
								value	: []
							})]
							assert_saved(await old_instance.change_value({
								changed_data	: clear_changed_data,
								refresh			: false
							}), 'clear')

						// save
							let changed_data
							let value_item

							switch (element.new_value_action) {
								case 'set_data':
									changed_data = [Object.freeze({
										action	: 'set_data',
										value	: new_value
									})]
									break;

								case 'update':
								default:

									value_item = element.model==='component_filter_records'
										? new_value
										: (Array.isArray(new_value) ? new_value[0] : new_value)

									// Use insert (id: null) to append after clearing
									changed_data = [Object.freeze({
										action	: 'insert',
										id		: null,
										value	: value_item
									})]
									break;
							}

							const response = await old_instance.change_value({
								changed_data	: changed_data,
								refresh			: false
							})
							assert_saved(response, 'save')

						// api_returned_value
							const entries = saved_entries(response, old_instance.tipo)
							const component_entries = old_instance.data.entries || []

							let api_returned_value
							let component_data_entries

							if (element.new_value_action==='set_data') {
								api_returned_value = entries
								component_data_entries = component_entries
							}else{
								// Take the last entry (newly inserted)
								api_returned_value = entries[entries.length - 1]
								component_data_entries = component_entries[component_entries.length - 1]
							}

							// portal locator cases remove paginated_key
								if (api_returned_value && api_returned_value.hasOwnProperty('paginated_key')) {
									delete api_returned_value.paginated_key
								}
								// console.log('new_value:', new_value);
								// console.log('api_returned_value:', api_returned_value);

							if (element.new_value_action!=='set_data') {

								// Compare values ignoring auto-assigned id
								const new_value_without_id = {...new_value}
								delete new_value_without_id.id
								const api_value_without_id = {...(api_returned_value || {})}
								delete api_value_without_id.id

								assert.deepEqual( new_value_without_id, api_value_without_id,
									`api_returned_value: Not equal values 1 (new_value, api_returned_value): \n\n${JSON.stringify(new_value_without_id)} \n\n${JSON.stringify(api_value_without_id)}\n\n`
								)

								const component_value_without_id = {...(component_data_entries || {})}
								delete component_value_without_id.id

								assert.deepEqual( new_value_without_id, component_value_without_id,
									`component_data_entries: Not equal values 2 (new_value, component_data_entries): \n\n${JSON.stringify(new_value_without_id)} \n\n${JSON.stringify(component_value_without_id)}\n\n`
								)
							}else{
								assert_same_items(api_returned_value, new_value, 'the server echo')
								assert_same_items(component_data_entries, new_value, 'the instance data')
							}

						// destroy instances
							await old_instance.destroy()
							old_instance = null
							// console.log('--- old_instance:', old_instance);
				});


			// TEST data read and compare
				it(`${element.model}. Data read from API and compares with saved data`, data_read);
				async function data_read() {
					// new instance

						const options = {
							id_variant		: Math.random() + '-' + Math.random(),
							lang			: element.lang,
							mode			: 'edit',
							model			: element.model,
							section_id		: sweep_section_id,
							section_tipo	: element.section_tipo,
							tipo			: element.tipo,
							view			: element.view
						}
						// init and build instance
							new_instance = await get_instance(options)
							await new_instance.build(true)
						// read value from saved DDBB
							const data			= new_instance.data || {}
							const entries		= data.entries || []

							let read_value
							if (element.new_value_action==='set_data') {
								read_value = entries
							}else{
								// Take the last entry (the one we just saved)
								read_value = entries[entries.length - 1] || null
							}

						// portal locator cases remove paginated_key
							if (read_value && read_value.hasOwnProperty('paginated_key')) {
								delete read_value.paginated_key
							}

						// Save datum references before destroy
							const datum_context = new_instance.datum.context
							const datum_data = new_instance.datum.data
							const instance_data = new_instance.data

						// destroy instances
							await new_instance.destroy()
							new_instance = null

					// datum check
					assert.isOk(
						Array.isArray(datum_context),
						`new_instance.datum.context is NOT as expected type (array): \n ${JSON.stringify(datum_context)}, \n ${typeof datum_context}\n`
					)
					assert.isOk(
						Array.isArray(datum_data),
						`new_instance.datum.data is NOT as expected type (array): \n ${JSON.stringify(datum_data)}, \n ${typeof datum_data}\n`
					)

					const compare_value = element.new_value_action==='set_data' ? entries : read_value

					if (element.new_value_action!=='set_data') {
						// Compare values ignoring auto-assigned id
						const new_value_without_id = {...new_value}
						delete new_value_without_id.id
						const compare_value_without_id = {...(compare_value || {})}
						delete compare_value_without_id.id

						// compare values
						assert.deepEqual(
							new_value_without_id,
							compare_value_without_id,
							`Not equal values 3 (new_value, read_value)\n new_value:\n ${JSON.stringify(new_value_without_id)}, \n read_value:\n ${JSON.stringify(compare_value_without_id)}\n\n`
						)
					}else{
						assert_same_items(compare_value, new_value, 'the stored record')
					}

					// check type of data is object
					assert.isOk( typeof instance_data==='object', `instance.data is NOT as expected type (object): \n ${JSON.stringify(instance_data)}, \n ${typeof instance_data}\n` )
					// check type of data entries is array
					assert.isOk( Array.isArray(instance_data.entries), `new_instance.data.entries is NOT as expected type (array): \n ${JSON.stringify(instance_data.entries)}, \n ${typeof instance_data.entries}\n` )
				}

		})//end describe(element.model, function() {

	}//end for (let i = 0; i < elements.length; i++)
});



// @license-end
