// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

import {
	elements
} from './elements.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {ui} from '../../../core/common/js/ui.js'



// element options for component_select_lang
	const element = elements.find(el => el.model==='component_select_lang')
	if (!element) {
		console.error('Error: component_select_lang not found in elements');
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



// mode/view matrix for component_select_lang
// edit: default, line, print
// list: default, mini, text
// search: default
// Note: component_select_lang is an alias of component_select in JS,
// so it shares the same render modules and lifecycle methods
	const mode_view_pairs = [
		{ mode: 'edit',	view: 'default'	},
		{ mode: 'edit',	view: 'line'	},
		{ mode: 'edit',	view: 'print'	},
		{ mode: 'list',	view: 'default'	},
		{ mode: 'list',	view: 'mini'	},
		{ mode: 'list',	view: 'text'	},
		{ mode: 'search',view: 'default'	}
	]



describe(`COMPONENT_SELECT_LANG LIFECYCLE`, function() {

	this.timeout(10000);



	// LIFECYCLE TESTS: init, build, render, destroy across all mode/view pairs
	for (let i = 0; i < mode_view_pairs.length; i++) {

		const pair = mode_view_pairs[i]

		describe(`${pair.mode} / ${pair.view}`, function() {

			let instance = null
			let node	 = null

			it(`init → build → render`, async function() {

				const options = {
					model			: 'component_select_lang',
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

					assert.equal(instance.model, 'component_select_lang', 'model expected component_select_lang')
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
						// edit default: select element exists
						const select_el = node.querySelector('.select')
						assert.isOk(select_el, 'expected select element in edit/default')
					}

					if (pair.mode==='edit' && pair.view==='line') {
						// edit line: button_exit_edit
						const button_exit_edit = node.querySelector('.button_exit_edit')
						assert.isOk(button_exit_edit, 'expected button_exit_edit in edit/line')
					}

					if (pair.mode==='edit' && pair.view==='print') {
						// edit print: permissions forced to 1, read_only content
						const read_only = node.querySelector('.read_only')
						assert.isOk(read_only, 'expected read_only element in edit/print')
					}

					if (pair.mode==='list' && pair.view==='default') {
						// list default: wrapper_component with list mode class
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
						// search: q_operator input and select
						const q_operator = node.querySelector('.q_operator')
						assert.isOk(q_operator, 'expected q_operator input in search/default')
						const select_el = node.querySelector('.select')
						assert.isOk(select_el, 'expected select element in search/default')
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



describe(`COMPONENT_SELECT_LANG DATA OPERATIONS`, function() {

	this.timeout(10000);

	let instance	= null
	let node		= null



	it(`init → build → render (edit mode, permissions=2)`, async function() {

		const options = {
			model			: 'component_select_lang',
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

		assert.equal(instance.model, 'component_select_lang', 'model expected component_select_lang')
		assert.equal(instance.status, 'rendered', 'status expected rendered')
		assert.isOk(instance.datum, 'datum expected')
		assert.isOk(instance.context, 'context expected')
		assert.isOk(instance.data, 'data expected')
		assert.isOk(Array.isArray(instance.data.entries), 'data.entries expected array')
	});



	it(`select change value (add/change data)`, async function() {

		// find the select element in the rendered node
			const select_el = node.querySelector('.select')
			assert.isOk(select_el, 'expected select element in DOM')

		// get datalist options
		// An empty datalist, or one with no usable language, is not a reason to
		// skip: it is the exact condition that leaves the widget unable to save
		// anything. Assert it instead of guarding it away.
			const datalist = instance.data.datalist || []
			assert.isAbove(datalist.length, 0, 'datalist expected to offer languages')

			const datalist_item = datalist.find(el => el.value !== null)
			assert.isOk(datalist_item, 'datalist expected to offer a language with a value')

			// simulate change event by setting select value and dispatching
			select_el.value = JSON.stringify(datalist_item.value)
			select_el.dispatchEvent(new Event('change', { bubbles: true }))

			// verify changed_data was set
			assert.isOk(instance.data.changed_data, 'changed_data expected after select change')
			assert.isAbove(instance.data.changed_data.length, 0, 'changed_data expected at least 1 item')
			assert.equal(instance.data.changed_data[0].action, 'update', 'changed_data action expected update')
	});



	it(`select change to empty (remove data)`, async function() {

		const select_el = node.querySelector('.select')
		assert.isOk(select_el, 'expected select element in DOM')

		// select empty option (first option with null value)
		select_el.value = ''
		select_el.dispatchEvent(new Event('change', { bubbles: true }))

		// verify changed_data action is remove. A missing/empty changed_data is a
		// FAILURE here (the previous case left a language selected), not a reason
		// to pass silently.
		assert.isOk(instance.data.changed_data, 'changed_data expected after emptying the select')
		assert.isAbove(instance.data.changed_data.length, 0, 'changed_data expected at least 1 item')
		assert.equal(instance.data.changed_data[0].action, 'remove', 'changed_data action expected remove on empty select')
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



describe(`COMPONENT_SELECT_LANG PERMISSIONS`, function() {

	this.timeout(10000);



	it(`permissions 0 → no render`, async function() {

		const options = {
			model			: 'component_select_lang',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'perm0_' + Math.random()
		}

		const instance = await get_instance(options)
		await instance.build(true)

		// inject permissions
		instance.permissions = 0

		const node = await instance.render()

		assert.equal(instance.status, 'built', 'status expected built with permissions 0')
		assert.isOk(node !== null, 'node expected not null even with permissions 0')

		await instance.destroy(true)
	});



	it(`permissions 1 → read only`, async function() {

		const options = {
			model			: 'component_select_lang',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'perm1_' + Math.random()
		}

		const instance = await get_instance(options)
		await instance.build(true)

		// inject permissions
		instance.permissions = 1

		const node = await instance.render()

		assert.equal(instance.status, 'rendered', 'status expected rendered with permissions 1')
		assert.isOk(node !== null, 'node expected not null')
		// no buttons_container with permissions 1
		assert.equal(
			node.querySelector(':scope >.buttons_container'),
			null,
			'buttons_container should not exist when permissions are 1'
		)
		// content_data exists
		assert.notEqual(
			node.querySelector(':scope >.content_data'),
			null,
			'content_data must exist with permissions 1'
		)

		await instance.destroy(true)
	});



	it(`permissions 2 → full edit`, async function() {

		const options = {
			model			: 'component_select_lang',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'perm2_' + Math.random()
		}

		const instance = await get_instance(options)
		await instance.build(true)

		// inject permissions
		instance.permissions = 2

		const node = await instance.render()

		assert.equal(instance.status, 'rendered', 'status expected rendered with permissions 2')
		assert.isOk(node !== null, 'node expected not null')
		// buttons_container exists with permissions 2
		assert.notEqual(
			node.querySelector(':scope >.buttons_container'),
			null,
			'buttons_container must exist with permissions 2'
		)
		// content_data exists
		assert.notEqual(
			node.querySelector(':scope >.content_data'),
			null,
			'content_data must exist with permissions 2'
		)
		// view_default class
		assert.equal(
			node.classList.contains('view_default'),
			true,
			'wrapper classList must contain "view_default"'
		)
		// note: component_select_lang does NOT show button_add
		// (view_default_edit_select.js line 359: self.model !== 'component_select_lang')

		await instance.destroy(true)
	});
});



describe(`COMPONENT_SELECT_LANG SPECIFIC BEHAVIORS`, function() {

	this.timeout(10000);



	it(`no button_add for component_select_lang`, async function() {

		const options = {
			model			: 'component_select_lang',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'no_btn_add_' + Math.random()
		}

		const instance = await get_instance(options)
		await instance.build(true)

		// inject permissions
		instance.permissions = 2

		const node = await instance.render()

		// component_select_lang should NOT have button_add
		// (unlike component_select which can have it)
		const button_add = node.querySelector('.button.add')
		assert.equal(button_add, null, 'button_add should NOT exist for component_select_lang')

		await instance.destroy(true)
	});



	it(`datalist contains language options`, async function() {

		const options = {
			model			: 'component_select_lang',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'datalist_' + Math.random()
		}

		const instance = await get_instance(options)
		await instance.build(true)

		const datalist = instance.data.datalist || []

		// datalist should contain language entries
		assert.isOk(datalist.length > 0, 'datalist should have language options')

		// each datalist item should have value (locator) and label
		const first_item = datalist[0]
		assert.isOk(first_item.value !== undefined, 'datalist item should have value property')
		assert.isOk(first_item.label !== undefined, 'datalist item should have label property')

		await instance.destroy(true)
	});



	it(`set_lang_value event is published on change`, async function() {

		const options = {
			model			: 'component_select_lang',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'event_' + Math.random()
		}

		const instance = await get_instance(options)
		await instance.build(true)
		instance.permissions = 2

		const node = await instance.render()
		component_container.appendChild(node)

		// listen for set_lang_value event
		let event_received = false
		const event_handler = function() {
			event_received = true
		}
		event_manager.subscribe('set_lang_value_' + instance.id_base, event_handler)

		// find select element and change value. A missing select, or a datalist
		// with no usable language, is the condition that breaks the widget —
		// assert it rather than skipping the whole case.
		const select_el = node.querySelector('.select')
		assert.isOk(select_el, 'expected select element in DOM')

		const datalist = instance.data.datalist || []
		const datalist_item = datalist.find(el => el.value !== null)
		assert.isOk(datalist_item, 'datalist expected to offer a language with a value')

		select_el.value = JSON.stringify(datalist_item.value)
		select_el.dispatchEvent(new Event('change', { bubbles: true }))

		// the event follows the SAVE (handle_select_change awaits change_value):
		// wait for it, not for a fixed tick a slow save outlasts
		const until = Date.now() + 9000
		while (!event_received && Date.now() < until) {
			await new Promise(resolve => setTimeout(resolve, 50))
		}
		assert.isOk(event_received, 'set_lang_value event should be published on change')

		// cleanup
		event_manager.unsubscribe('set_lang_value_' + instance.id_base, event_handler)
		await instance.destroy(true)

		// clean DOM
			while (component_container.firstChild) {
				component_container.removeChild(component_container.firstChild)
			}
	});
});



// @license-end
