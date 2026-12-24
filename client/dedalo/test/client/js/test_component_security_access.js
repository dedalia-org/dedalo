// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/

import {
	elements
} from './elements.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {is_empty} from '../../../core/component_common/js/component_common.js'
import {ui} from '../../../core/common/js/ui.js'
import {open_css_frame} from './css_fixture_frame.js'
import {set_before_unload} from '../../../core/common/js/events.js'
import {assert_saved} from './save_outcome.js'
import {
	MATCH_LIMIT,
	FILTER_DEBOUNCE_MS,
	filter_tree,
	item_matches,
	normalize_text,
	parse_query
} from '../../../core/component_security_access/js/security_access_filter.js'



// element options for component_security_access
	const element = elements.find(el => el.model==='component_security_access')
	if (!element) {
		console.error('Error: component_security_access not found in elements');
	}

	const section_tipo	= element.section_tipo
	const section_id	= element.section_id
	const tipo			= element.tipo  // test157
	const lang			= element.lang



// DOM containers
	const container = document.getElementById('content');

	const component_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'component_container',
		parent			: container
	})



// mode/view matrix for component_security_access
// edit: default, line, print
// list: default, mini, text
// search: default
	const mode_view_pairs = [
		{ mode: 'edit',	view: 'default'	},
		{ mode: 'edit',	view: 'line'		},
		{ mode: 'edit',	view: 'print'		},
		{ mode: 'list',	view: 'default'	},
		{ mode: 'list',	view: 'mini'		},
		{ mode: 'list',	view: 'text'		},
		{ mode: 'search',view: 'default'	}
	]



describe(`COMPONENT_SECURITY_ACCESS LIFECYCLE`, function() {

	this.timeout(15000);



	// LIFECYCLE TESTS: init, build, render, destroy across all mode/view pairs
	for (let i = 0; i < mode_view_pairs.length; i++) {

		const pair = mode_view_pairs[i]

		describe(`${pair.mode} / ${pair.view}`, function() {

			let instance = null
			let node	 = null

			it(`init → build → render`, async function() {

				const options = {
					model			: 'component_security_access',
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

					assert.equal(instance.model, 'component_security_access', 'model expected component_security_access')
					assert.equal(instance.tipo, tipo, `tipo expected ${tipo}`)
					assert.equal(instance.section_tipo, section_tipo, `section_tipo expected ${section_tipo}`)
					assert.equal(instance.section_id, section_id, `section_id expected ${section_id}`)
					assert.equal(instance.mode, pair.mode, `mode expected ${pair.mode}`)
					assert.equal(instance.lang, lang, `lang expected ${lang}`)

				// build
					await instance.build(true)
					assert.equal(instance.status, 'built', 'status expected built after build')

				// render
					node = await instance.render()
					assert.isOk(node instanceof Element, 'node expected DOM Element')
					// status is 'rendered' only when context is available;
					// without context, common.render returns an error node but status stays 'built'
					if (instance.context) {
						assert.equal(instance.status, 'rendered', 'status expected rendered after render (context present)')
					} else {
						assert.equal(instance.status, 'built', 'status expected built when context is null')
					}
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
						// edit default: content_data with tree_root (ul)
						assert.isOk(node.querySelector('.content_data'), 'expected content_data in edit/default')
						assert.isOk(node.querySelector('.tree_root'), 'expected tree_root ul in edit/default')
						assert.isOk(node.querySelector('.li_item'), 'expected li_item nodes in edit/default')
						// buttons_container exists (permissions > 1)
						assert.isOk(node.querySelector('.buttons_container'), 'expected buttons_container in edit/default')
					}

					if (pair.mode==='edit' && pair.view==='line') {
						// edit line: content_data exists, no label
						assert.isOk(node.querySelector('.content_data'), 'expected content_data in edit/line')
						assert.isOk(node.classList.contains('view_line'), 'expected view_line class')
					}

					if (pair.mode==='edit' && pair.view==='print') {
						// edit print: permissions forced to 1, renders default tree in read-only mode
						assert.isOk(node.classList.contains('view_print'), 'expected view_print class in edit/print')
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
						// search: content_data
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



describe(`COMPONENT_SECURITY_ACCESS DATA OPERATIONS`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null



	it(`init → build → render (edit mode, permissions=2)`, async function() {

		const options = {
			model			: 'component_security_access',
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

		assert.equal(instance.model, 'component_security_access', 'model expected component_security_access')
		assert.equal(instance.status, 'rendered', 'status expected rendered')
		// datum and context may be null for component_security_access in test env
		assert.isOk(instance.data !== undefined, 'data expected')
	});



	it(`data structure`, async function() {

		const data		= instance.data || {}
		const entries	= data.entries || []
		const datalist	= data.datalist || []

		// component_security_access entries have tipo, section_tipo, value
		if (entries.length > 0) {
			assert.isOk(entries[0].tipo !== undefined, 'entry expected tipo property')
			assert.isOk(entries[0].section_tipo !== undefined, 'entry expected section_tipo property')
			assert.isOk(entries[0].value !== undefined, 'entry expected value property')
		}

		// datalist should be present (ontology tree). An empty one leaves the
		// permission tree with nothing to render, so assert it rather than
		// passing silently.
		assert.isAbove(datalist.length, 0, 'datalist expected to carry the ontology tree')
		assert.isOk(datalist[0].tipo !== undefined, 'datalist item expected tipo property')
		assert.isOk(datalist[0].section_tipo !== undefined, 'datalist item expected section_tipo property')
		assert.isOk(datalist[0].model !== undefined, 'datalist item expected model property')
	});



	it(`filled_value is populated on build`, async function() {

		// component_security_access creates filled_value in build
		// merging datalist with entries, filling missing items with value 0
		assert.isOk(Array.isArray(instance.filled_value), 'filled_value expected array')
	});



	it(`update_value method works`, async function() {

		// update_value adds/updates a permission item
		const item = {
			tipo			: 'test45',
			section_tipo	: 'test3',
			ar_parent		: ['test3']
		}
		const input_value = 2

		const result = instance.update_value(item, input_value)

		assert.isOk(Array.isArray(result), 'update_value expected array return')
		// verify the item was added/updated
		const found = result.find(el => el.tipo==='test45' && el.section_tipo==='test3')
		assert.isOk(found, 'expected updated item in result')
		assert.equal(found.value, 2, 'expected value 2 for updated item')
	});



	it(`update_value updates the matrix in place and keeps the index`, async function() {

		const item = {
			tipo			: 'test45',
			section_tipo	: 'test3',
			ar_parent		: ['test3']
		}
		const before = instance.filled_value

		instance.update_value(item, 1)
		assert.strictEqual(instance.filled_value, before, 'expected the same filled_value array (no per-call copy)')
		assert.equal(instance.get_value_entry('test45', 'test3').value, 1, 'expected the indexed entry updated')

		// a node absent from the matrix is appended AND indexed
		const absent = {tipo: 'zz_absent_tipo', section_tipo: 'test3', ar_parent: ['test3']}
		instance.update_value(absent, 2)
		const added = instance.get_value_entry('zz_absent_tipo', 'test3')
		assert.isOk(added, 'expected the new stub indexed')
		assert.equal(added.value, 2)
		assert.include(instance.filled_value, added, 'expected the stub in filled_value')

		// restore
		instance.filled_value.splice(instance.filled_value.indexOf(added), 1)
		instance.update_value(item, 2)
	});



	it(`get_parents method works`, async function() {

		const datalist = instance.data.datalist || []
		assert.isAbove(datalist.length, 0, 'datalist expected to carry the ontology tree')

		const item = datalist.find(el => el.ar_parent && el.ar_parent.length > 0)
		assert.isOk(item, 'datalist expected to carry an item with ar_parent')

		const parents = instance.get_parents(item)
		assert.isOk(Array.isArray(parents), 'get_parents expected array return')
	});



	it(`get_children method works`, async function() {

		const datalist = instance.data.datalist || []
		assert.isAbove(datalist.length, 0, 'datalist expected to carry the ontology tree')

		// find an area/section item (tipo===section_tipo), the ones that have children
		const item = datalist.find(el => el.tipo===el.section_tipo)
		assert.isOk(item, 'datalist expected to carry a section-level item')

		const children = instance.get_children(item)
		assert.isOk(Array.isArray(children), 'get_children expected array return')
	});



	it(`save_changes method exists`, async function() {

		assert.equal(typeof instance.save_changes, 'function', 'save_changes expected to be a function')
	});



	it(`a save does not upload the datalist and keeps the tree usable`, async function() {

		// the stored value, restored at the end (earlier tests left unsaved edits)
		const original			= structuredClone(instance.db_data?.entries || [])
		const datalist_before	= instance.data.datalist
		assert.isAbove(datalist_before?.length || 0, 0, 'datalist expected before the save')

		const item		= {tipo : 'test45', section_tipo : 'test3'}
		const baseline	= instance.get_value_entry('test45', 'test3')?.value ?? 0
		// capture the save request: the datalist is server-built and must NOT be uploaded
		const native_fetch	= window.fetch
		const save_bodies	= []
		window.fetch = function(url, init) {
			if (typeof init?.body==='string' && init.body.includes('"action":"save"')) save_bodies.push(init.body)
			return native_fetch.apply(this, arguments)
		}
		try {
			instance.update_value(item, baseline===2 ? 1 : 2)
			let result
			try {
				result = await instance.save_changes()
			}finally{
				window.fetch = native_fetch
			}
			assert_saved(result, 'save_changes')
			assert.isAbove(save_bodies.length, 0, 'no save request captured')
			for (const body of save_bodies) {
				assert.notProperty(JSON.parse(body).data || {}, 'datalist', 'the save request uploaded the datalist')
			}

			const datalist = instance.data.datalist
			assert.isAbove(datalist?.length || 0, 0, 'the save lost the datalist')
			const leaf = datalist.find(el => el.ar_parent && el.ar_parent.length > 0)
			const area = datalist.find(el => el.tipo===el.section_tipo)
			assert.isOk(Array.isArray(instance.get_parents(leaf)), 'get_parents broke after a save')
			assert.isOk(Array.isArray(instance.get_children(area)), 'get_children broke after a save')
		}finally{
			instance.update_value(item, baseline)
			await instance.change_value({
				changed_data	: [Object.freeze({action : 'set_data', value : original})],
				refresh			: false
			})
		}
	});



	it(`update_parents_radio_butons method exists`, async function() {

		assert.equal(typeof instance.update_parents_radio_butons, 'function', 'update_parents_radio_butons expected to be a function')
	});



	it(`is_empty returns boolean`, async function() {

		const result = is_empty(instance)

		assert.equal(typeof result, 'boolean', 'is_empty expected boolean')
	});



	it(`instance id is set`, async function() {

		assert.isOk(instance.id, 'instance.id expected to be set')
		assert.equal(typeof instance.id, 'string', 'instance.id expected string')
	});



	it(`worker_path is set`, async function() {

		assert.isOk(instance.worker_path, 'worker_path expected to be set')
		assert.equal(typeof instance.worker_path, 'string', 'worker_path expected string')
	});



	it(`activating a partly visible tall wrapper does not scroll the page`, async function() {

		const wrapper = instance.node
		wrapper.style.minHeight = (window.innerHeight * 3) + 'px'
		try {
			// wrapper top above the viewport, its body on screen (the first-click case)
			window.scrollTo({top : window.scrollY + wrapper.getBoundingClientRect().top + 100, behavior : 'instant'})
			const rect = wrapper.getBoundingClientRect()
			assert.isOk(rect.top < 0 && rect.bottom > window.innerHeight, 'expected a partly visible wrapper')

			const scroll_before = window.scrollY
			await ui.component.activate(instance)
			await new Promise(resolve => setTimeout(resolve, 600)) // idle callback + smooth scroll
			assert.equal(window.scrollY, scroll_before, 'activation must not move the page')
		}finally{
			await ui.component.deactivate(instance)
			wrapper.style.minHeight = ''
		}
	});



	it(`layout: desktop tree takes the free width, phone rows keep controls beside the label`, async function() {

		// the suite iframe is narrower than both tiers' edges: measure a CLONE of the
		// rendered component in frames of chosen width loading the real main.css
		const mount = async (width) => {
			const f = await open_css_frame(width, 'container')
			f.container.appendChild(f.doc.importNode(instance.node, true))
			return f
		}

		const desktop = await mount(1280)
		try {
			const cs			= el => desktop.win.getComputedStyle(el)
			const content_data	= desktop.container.querySelector('.component_security_access > .content_data')
			const changes		= content_data.querySelector(':scope > .changes_container')
			const tree			= content_data.querySelector(':scope > .tree_root')
			const save_buttons	= content_data.querySelector(':scope > .save_buttons')

			assert.equal(cs(content_data).display, 'grid', 'content_data expected grid')
			// a column of their own made the hidden buttons steal ~250px from the tree
			assert.equal(cs(save_buttons).gridColumnStart, cs(tree).gridColumnStart, 'save buttons expected in the tree column')
			assert.equal(cs(save_buttons).gridRowStart, cs(tree).gridRowStart, 'save buttons expected in the tree row')

			const root_px = parseFloat(cs(desktop.doc.documentElement).fontSize)
			// the box bleeds left by its negative margin (focus-ring room): measure the column, not the bleed
			const changes_column = changes.getBoundingClientRect().width + parseFloat(cs(changes).marginLeft)
			assert.isAtMost(changes_column, 20 * root_px + 1, 'changes column capped at 20rem')
			const cd_right = content_data.getBoundingClientRect().right - parseFloat(cs(content_data).paddingRight)
			assert.approximately(tree.getBoundingClientRect().right, cd_right, 1, 'tree expected to reach the right edge')
		}finally{
			desktop.frame.remove()
		}

		const phone = await mount(390)
		try {
			// open every rendered branch: the deep rows are the ones that broke
			for (const branch of phone.container.querySelectorAll('.tree_root .branch.hide')) {
				branch.classList.remove('hide')
			}
			// each row's controls (checkbox / radios) and its label on ONE line: the
			// checkbox used to sit on a line of its own, the label below the radios
			let checked = 0
			for (const li of phone.container.querySelectorAll('.tree_root li.li_item')) {
				const control	= li.querySelector(':scope > input[type=checkbox], :scope > .radio_buttons_container')
				const label		= li.querySelector(':scope > .area_label')
				if (!control || !label || label.getBoundingClientRect().height===0) continue
				assert.isBelow(label.getBoundingClientRect().top, control.getBoundingClientRect().bottom,
					`label beside its controls: ${label.textContent}`)
				checked++
			}
			assert.isAbove(checked, 0, 'expected rows to measure')
		}finally{
			phone.frame.remove()
		}
	});



	it(`discard button asks first, then reloads the stored value`, async function() {

		const content_data	= instance.node.querySelector('.content_data')
		const save_buttons	= content_data.querySelector(':scope > .save_buttons')
		assert.isOk(save_buttons?.classList.contains('disable'), 'expected hidden save_buttons before any change')

		// a real change shows the buttons; restoring the stored value hides them again
		const item		= {tipo : 'test45', section_tipo : 'test3'}
		instance.set_saved_values() // earlier tests already changed the value: rebase
		const baseline	= instance.get_value_entry('test45', 'test3')?.value ?? 0
		instance.update_value(item, baseline===2 ? 1 : 2)
		event_manager.publish('show_save_button_' + instance.id)
		assert.isNotOk(save_buttons.classList.contains('disable'), 'expected visible save_buttons after a change')
		assert.isOk(save_buttons.querySelector('.warning_label_text'), 'expected the unsaved warning inside the sticky save_buttons')

		instance.update_value(item, baseline)
		event_manager.publish('show_save_button_' + instance.id)
		assert.isOk(save_buttons.classList.contains('disable'), 'expected hidden save_buttons once the stored value is restored')

		instance.update_value(item, baseline===2 ? 1 : 2)
		event_manager.publish('show_save_button_' + instance.id)

		const original_confirm	= window.confirm
		const original_refresh	= instance.refresh
		let refresh_calls		= 0
		instance.refresh = async () => { refresh_calls++ }
		try {
			window.confirm = () => false
			save_buttons.querySelector('.button_discard').click()
			assert.equal(refresh_calls, 0, 'a declined confirm must not discard')

			window.confirm = () => true
			save_buttons.querySelector('.button_discard').click()
			await new Promise(resolve => setTimeout(resolve, 0))
			assert.equal(refresh_calls, 1, 'an accepted confirm must reload')
		}finally{
			window.confirm		= original_confirm
			instance.refresh	= original_refresh
		}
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



describe(`COMPONENT_SECURITY_ACCESS SEARCH DATA OPERATIONS`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null



	it(`init → build → render (search mode)`, async function() {

		const options = {
			model			: 'component_security_access',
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



	it(`search mode has content_data`, async function() {

		assert.isOk(node.querySelector('.content_data'), 'expected content_data in search mode')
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



/**
* The permission tree is ~32k entries rendered lazily, so its search layer is a
* DOM-free module: filter_tree() answers the only question the renderer asks —
* which flat subset to draw (matches + their ancestor path). The fixture mirrors
* the REAL datalist shape, including the two facts a naive filter gets wrong:
*   - a tipo REPEATS (a section_group shared by several sections appears once per
*     section), so tipo is not a node identity;
*   - an entry can be UNREACHABLE (its area is denied), so it never paints and
*     must not be counted.
*/
describe(`COMPONENT_SECURITY_ACCESS TREE FILTER`, function() {

	const datalist = [
		{tipo:'areaA', section_tipo:'areaA', model:'area_root', label:'Catalogue', parent:'dd1'},
		{tipo:'secX', section_tipo:'secX', model:'section', label:'Coins', parent:'areaA'},
		{tipo:'grp1', section_tipo:'secX', model:'section_group', label:'General', parent:'secX'},
		{tipo:'comp1', section_tipo:'secX', model:'component_input_text', label:'Name field', parent:'grp1'},
		{tipo:'secY', section_tipo:'secY', model:'section', label:'Users', parent:'areaA'},
		{tipo:'grp1', section_tipo:'secY', model:'section_group', label:'General', parent:'secY'},
		{tipo:'comp1', section_tipo:'secY', model:'component_text_area', label:'Mail field', parent:'grp1'},
		{tipo:'areaB', section_tipo:'areaB', model:'area_root', label:'Tesauro', parent:'dd1'},
		{tipo:'secZ', section_tipo:'secZ', model:'section', label:'Dirección oculta', parent:'deniedArea'},
		{tipo:'comp9', section_tipo:'secZ', model:'component_input_text', label:'Hidden field', parent:'secZ'}
	]

	// entries kept, as `${section_tipo}/${tipo}`: tipo alone repeats on purpose
	const kept = (result) => result.items.map(el => `${el.section_tipo}/${el.tipo}`)
	const filtered = (query) => filter_tree(datalist, query)

	it('normalize_text folds case and diacritics', function() {
		assert.equal(normalize_text('España'), 'espana', 'expected diacritics stripped and lowercased')
		assert.equal(normalize_text(null), '', 'expected null to fold to empty string')
	})

	it('parse_query splits on whitespace and drops empties', function() {
		assert.deepEqual(parse_query('  Name  comp1 '), ['name','comp1'], 'expected trimmed tokens')
		assert.deepEqual(parse_query('   '), [], 'expected whitespace-only to yield no tokens')
	})

	it('an empty query means no filter', function() {
		assert.equal(filter_tree(datalist, ''), null, 'expected null (render the normal lazy tree)')
		assert.equal(filter_tree(datalist, '   '), null, 'expected whitespace-only to mean no filter')
	})

	it('matches by name, by tipo, and diacritic-insensitively', function() {
		assert.deepEqual(kept(filtered('users')).sort(), ['areaA/areaA','secY/secY'], 'expected the section + its area')
		assert.deepEqual(kept(filtered('secY')).sort(), ['areaA/areaA','secY/secY'], 'expected a section tipo match')
		assert.deepEqual(kept(filtered('direccion')), kept(filtered('Dirección')), 'expected the accent to be ignored')
		assert.deepEqual(kept(filtered('zzz')), [], 'expected a dead end to keep nothing')
	})

	it('keeps the ancestor path, in datalist order, and counts matches only', function() {
		const result = filtered('comp1')
		assert.equal(result.match_count, 2, 'expected BOTH occurrences of the repeated tipo to match')
		assert.equal(result.truncated, false, 'expected no truncation')
		assert.equal(result.matches.size, 2, 'expected the highlight set to hold the matches only')
		assert.deepEqual(
			kept(result),
			['areaA/areaA','secX/secX','secX/grp1','secX/comp1','secY/secY','secY/grp1','secY/comp1'],
			'expected original order, each occurrence with its OWN path'
		)
	})

	it('marks the matches, not the ancestors kept for their path', function() {
		// the entry objects are the highlight identity: a tipo would collide
		const result = filtered('name field')
		const marked = [...result.matches].map(el => `${el.section_tipo}/${el.tipo}`)
		assert.deepEqual(marked, ['secX/comp1'], 'expected ONE marked entry, the match itself')
		assert.equal(result.matches.has(result.items[0]), false, 'expected the root area NOT to be marked')
	})

	it('does not confuse two occurrences of the same tipo', function() {
		const result = filtered('mail field')
		assert.equal(result.match_count, 1, 'expected one entry')
		assert.deepEqual(
			kept(result),
			['areaA/areaA','secY/secY','secY/grp1','secY/comp1'],
			'expected the chain through secY, not the same-tipo chain of secX'
		)
	})

	it('tokens are ANDed and order-independent', function() {
		assert.deepEqual(kept(filtered('name field')).sort(), kept(filtered('field name')).sort(), 'expected order not to matter')
		assert.deepEqual(kept(filtered('users name')), [], 'expected tokens to have to match the SAME entry')
	})

	it('item_matches searches label and tipo, never the model', function() {
		const node = {tipo:'comp1', label:'Name field', model:'component_input_text'}
		assert.equal(item_matches(node, parse_query('component')), false, 'expected model NOT to be searched')
		assert.equal(item_matches(node, parse_query('comp1')), true, 'expected tipo to be searched')
	})

	it('caps the rendered matches and reports the real total', function() {
		const big = [{tipo:'root', section_tipo:'root', model:'area_root', label:'Root', parent:'dd1'}]
		for (let i = 0; i < MATCH_LIMIT + 5; i++) {
			big.push({tipo:'n'+i, section_tipo:'root', model:'component_input_text', label:'Item', parent:'root'})
		}
		const result = filter_tree(big, 'item')
		assert.equal(result.match_count, MATCH_LIMIT + 5, 'expected the REAL total in the counter')
		assert.equal(result.truncated, true, 'expected the truncated flag')
		assert.equal(
			result.items.filter(el => el.label==='Item').length,
			MATCH_LIMIT,
			'expected the rendered matches to stop at MATCH_LIMIT'
		)
		assert.equal(result.matches.size, MATCH_LIMIT, 'expected only the PAINTED matches to be marked')
	})

	it('an unreachable entry is neither painted nor counted', function() {
		// secZ/comp9 sit under deniedArea, which is not in the list: the tree starts
		// at parent==='dd1', so they can never paint — counting them would be a lie
		const result = filtered('hidden field')
		assert.equal(result.match_count, 0, 'expected the unreachable match not to be counted')
		assert.deepEqual(kept(result), [], 'expected nothing painted')
	})
})



describe(`COMPONENT_SECURITY_ACCESS TREE FILTER (DOM)`, function() {

	this.timeout(15000);

	let instance	= null
	let node		= null
	let leaf_tipo	= null // set by the first test, reused by the stale-work gate

	// the search box paints FILTER_DEBOUNCE_MS after the last keystroke
	const after_debounce = () => new Promise(resolve => setTimeout(resolve, FILTER_DEBOUNCE_MS + 50))

	it(`renders the filter box and narrows the tree`, async function() {

		const options = {
			model			: 'component_security_access',
			tipo			: tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'tree_filter_' + Math.random()
		}

		instance = await get_instance(options)
		await instance.build(true)
		node = await instance.render()
		component_container.appendChild(node)

		const tree = node.querySelector('.tree_root')
		assert.isOk(tree, 'expected the tree ul')
		const filter_input = tree.querySelector('.tree_filter_input')
		assert.isOk(filter_input, 'expected the tree filter input')
		const clear_button = tree.querySelector('.tree_filter_clear')
		assert.isOk(clear_button, 'expected the clear button')

		// a component entry this filter can actually paint: query its own tipo and
		// keep the first candidate with a non-empty result. Tipos repeat in the real
		// datalist, so the assertion compares against what the filter resolved, not
		// against a hard-coded 1. Bounded to 25 probes: each one is a full scan.
		const datalist = instance.data.datalist || []
		const candidates = datalist
			.filter(el => el.tipo!==el.section_tipo && (el.model || '').startsWith('component_') && el.label)
			.slice(0, 25)
		let leaf = null
		let resolved = null
		for (const candidate of candidates) {
			const result = filter_tree(datalist, candidate.tipo)
			if (result && result.match_count > 0) {
				leaf = candidate
				resolved = result
				break
			}
		}
		assert.isOk(leaf, 'expected a component entry the filter can resolve')
		leaf_tipo = leaf.tipo

		const root_nodes_before = tree.querySelectorAll('.li_item').length
		assert.isAbove(root_nodes_before, 0, 'expected the unfiltered tree to render its root nodes')
		assert.isTrue(clear_button.classList.contains('hide'), 'expected no clear button with an empty query')

		// filter by the node's own tipo
		filter_input.value = leaf.tipo
		filter_input.dispatchEvent(new Event('input'))
		await after_debounce()

		assert.include(tree.textContent, leaf.tipo, 'expected the matched node rendered with its tipo')
		assert.include(
			tree.querySelector('.tree_filter_count').textContent,
			resolved.match_count + ' / ',
			'expected the counter to report what the filter resolved'
		)
		const marked = tree.querySelectorAll('.li_item.match')
		assert.equal(marked.length, resolved.matches.size, 'expected every painted match marked')
		assert.isAbove(marked.length, 0, 'expected at least one highlighted row')
		assert.include(marked[0].textContent, leaf.tipo, 'expected the highlight on the matched entry')
		assert.isFalse(clear_button.classList.contains('hide'), 'expected the clear button once a query is set')
		assert.isFalse(
			tree.querySelector('.tree_filter_count').classList.contains('hide'),
			'expected the match counter while filtering'
		)
		assert.isTrue(
			tree.querySelector('.tree_filter_status').getAttribute('role')==='status',
			'expected the filter status to be announced'
		)
		assert.isTrue(
			tree.querySelector('.tree_filter_status').textContent===''
			|| tree.querySelector('.tree_filter_status').classList.contains('hide'),
			'expected no dead-end notice for a match'
		)

		// a dead end says so instead of leaving a blank panel
		filter_input.value = 'zzz_no_such_label'
		filter_input.dispatchEvent(new Event('input'))
		await after_debounce()
		assert.isFalse(
			tree.querySelector('.tree_filter_status').classList.contains('hide'),
			'expected an explicit no-matches notice'
		)

		// clearing restores the normal lazy tree
		clear_button.dispatchEvent(new MouseEvent('click', {bubbles:false}))
		assert.equal(filter_input.value, '', 'expected the query to be cleared')
		assert.equal(
			tree.querySelectorAll('.li_item').length,
			root_nodes_before,
			'expected the unfiltered tree back'
		)
		assert.isTrue(clear_button.classList.contains('hide'), 'expected the clear button hidden again')
	})

	it(`stale paints leave no deferred work behind`, async function() {

		assert.isOk(leaf_tipo, 'expected the previous test to resolve a leaf')
		const tree			= node.querySelector('.tree_root')
		const filter_input	= tree.querySelector('.tree_filter_input')

		const idle = () => new Promise(resolve => requestIdleCallback(resolve, {timeout: 2000}))
		// every live area's global radio group built ('Checking...' gone), then two more idles
		const settle = async () => {
			const deadline = performance.now() + 8000
			while (tree.querySelector('.permissions_global ~ .loading') && performance.now() < deadline) {
				await idle()
			}
			await idle()
			await idle()
		}
		// ul.paint(query) paints NOW (the search box is debounced): the burst must leave
		// every replaced paint's idle callbacks queued, or this gate proves nothing
		const type = (query) => {
			filter_input.value = query
			tree.paint(query)
		}

		// several searches in a row: each paint schedules one idle callback per area.
		// Before the fix those of the replaced paints still ran (full scans + subscriptions)
		type(leaf_tipo)
		type(leaf_tipo.slice(0, -1))
		type('zzz_no_such_label')
		type(leaf_tipo)
		await settle()
		assert.isNull(
			tree.querySelector('.permissions_global ~ .loading'),
			'expected no area left "Checking..." in the live tree'
		)
		assert.isAbove(
			tree.querySelectorAll('.permissions_global input.global').length,
			0,
			'expected the live paint to build its global radio groups'
		)
		const tokens_after_burst = instance.events_tokens.length

		// the identical query painted once: same subscriptions, so nothing stale leaked in
		type(leaf_tipo)
		await settle()
		assert.equal(
			instance.events_tokens.length,
			tokens_after_burst,
			'expected the burst to hold exactly one paint of subscriptions'
		)

		// back to the unfiltered tree for the next test
		type('')
		await settle()
	})

	it(`the search box is debounced and Escape cancels a pending paint`, async function() {

		const tree			= node.querySelector('.tree_root')
		const filter_input	= tree.querySelector('.tree_filter_input')
		const count_node	= tree.querySelector('.tree_filter_count')
		const roots_before	= tree.querySelectorAll('.li_item').length

		// two keystrokes in a row: nothing paints until the user stops, then the last one
		filter_input.value = 'zzz_no_such'
		filter_input.dispatchEvent(new Event('input'))
		filter_input.value = 'zzz_no_such_label'
		filter_input.dispatchEvent(new Event('input'))
		assert.isTrue(count_node.classList.contains('hide'), 'expected no paint before the debounce elapses')
		await after_debounce()
		assert.isFalse(count_node.classList.contains('hide'), 'expected the last query painted')
		assert.isFalse(
			tree.querySelector('.tree_filter_status').classList.contains('hide'),
			'expected the last query (a dead end) to be the one painted'
		)

		// Escape right after a keystroke: the late paint must not bring the query back
		filter_input.value = leaf_tipo
		filter_input.dispatchEvent(new Event('input'))
		filter_input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))
		await after_debounce()
		assert.equal(filter_input.value, '', 'expected Escape to clear the query')
		assert.isTrue(count_node.classList.contains('hide'), 'expected the unfiltered tree')
		assert.equal(tree.querySelectorAll('.li_item').length, roots_before, 'expected the root nodes back')
	})

	it(`a found item's parent shows an arrow that reveals the hidden siblings`, async function() {

		const tree			= node.querySelector('.tree_root')
		const filter_input	= tree.querySelector('.tree_filter_input')

		filter_input.value = leaf_tipo
		filter_input.dispatchEvent(new Event('input'))
		await after_debounce()

		// the deepest toggle: the match's own parent
		const toggles = tree.querySelectorAll('.area_label.show_siblings')
		assert.isAbove(toggles.length, 0, 'expected an arrow on a parent that hides siblings of the match')
		const toggle	= toggles[toggles.length - 1]
		assert.isTrue(toggle.classList.contains('icon_arrow'), 'expected the arrow icon')
		assert.isFalse(toggle.classList.contains('up'), 'expected the arrow closed (found children only)')
		const branch		= toggle.parentNode.branch
		const found_only	= branch.querySelectorAll('.li_item').length

		// open: every sibling, the match still marked
		toggle.dispatchEvent(new MouseEvent('click', {bubbles: true}))
		assert.isTrue(toggle.classList.contains('up'), 'expected the arrow open')
		assert.isAbove(branch.querySelectorAll('.li_item').length, found_only, 'expected the hidden siblings shown')
		assert.isAbove(branch.querySelectorAll('.li_item.match').length, 0, 'expected the match still highlighted')

		// close: back to the found children
		toggle.dispatchEvent(new MouseEvent('click', {bubbles: true}))
		assert.isFalse(toggle.classList.contains('up'), 'expected the arrow closed again')
		assert.equal(branch.querySelectorAll('.li_item').length, found_only, 'expected the found children only')
	})

	it(`a propagation that throws still unlocks the component`, async function() {

		const tree		= node.querySelector('.tree_root')
		const radio		= tree.querySelector('.li_item.match .radio_buttons_container input.val_1')
		assert.isOk(radio, 'expected the match radio (previous test leaves the filter on the leaf)')

		// a sentinel throw inside the idle propagation, kept away from mocha's onerror
		const sentinel		= new Error('sentinel propagation failure')
		let thrown			= false
		const prev_onerror	= window.onerror
		window.onerror = function(message, source, line, column, error) {
			if (error===sentinel) {
				thrown = true
				return true
			}
			return prev_onerror ? prev_onerror.apply(this, arguments) : false
		}
		const original = instance.update_parents_radio_butons
		instance.update_parents_radio_butons = () => { throw sentinel }

		try {
			radio.checked = true
			radio.dispatchEvent(new Event('change'))
			assert.isTrue(instance.node.classList.contains('loading'), 'expected the component locked while propagating')

			const deadline = performance.now() + 5000
			while (!thrown && performance.now() < deadline) {
				await new Promise(resolve => requestIdleCallback(resolve, {timeout: 500}))
			}
			assert.isTrue(thrown, 'expected the propagation to have thrown')
			assert.isFalse(instance.node.classList.contains('loading'), 'expected the lock released after the throw')
			assert.notInclude(tree.textContent, 'Propagating...', 'expected the feedback node removed')
		} finally {
			instance.update_parents_radio_butons = original
			window.onerror = prev_onerror
			set_before_unload(false) // the change marked the page unsaved; nothing is saved
		}
	})

	it(`destroy after the tree filter test`, async function() {

		if (instance) {
			await instance.destroy(true)
		}

		assert.equal(instance.status, 'destroyed', 'status expected destroyed')

		// clean DOM
			while (component_container.firstChild) {
				component_container.removeChild(component_container.firstChild)
			}
	})
})



// @license-end
