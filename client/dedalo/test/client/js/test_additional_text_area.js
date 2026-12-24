// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

import {
	elements
} from './elements.js'
import {ui} from '../../../core/common/js/ui.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {pause} from '../../../core/common/js/utils/util.js'



// DOM containers
	const container = document.getElementById('content');

	const component_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'component_container',
		parent			: container
	})



// component_options
	const component_options = elements.find(el => el.model==='component_text_area')

	let pause_time = 300

	// wait_for_editor. The CKEditor service is created through
	// dd_request_idle_callback (requestIdleCallback, timeout 1000 ms): on a
	// loaded hosted runner the idle slot comes AFTER a fixed 300 ms pause and
	// `component.text_editor[0]` was read as undefined — red on CI since
	// 2026-09-21 while green on every developer machine. Readiness is polled,
	// bounded: a missing editor is still a failure, just not a timing one.
	const wait_for_editor = async function(component, max_ms = 8000) {
		const started = Date.now()
		while (Date.now() - started < max_ms) {
			const service = component.text_editor?.[0]
			if (service?.editor) {
				return service
			}
			await pause(50)
		}
		throw new Error(`text editor not initialised after ${max_ms} ms (text_editor: ${JSON.stringify(component.text_editor?.length)})`)
	}

	// suite database guard. The map-of-grapes ontology (test480/test506/test507)
	// is materialized ONLY into the suite database ('bun run test:db:setup');
	// on any other database every build below dies in request.invalid_tipo and
	// the failures read like an editor bug. Same refusal the CLI runner makes
	// before it launches Chrome (/health must carry a test_database marker).
	const health	= await fetch('/health').then(r => r.json())
	if (!health?.test_database) {
		throw new Error(`test_additional_text_area needs the SUITE database (its test480/test506/test507 ontology exists nowhere else) and this server has none: /health answered test_database=${JSON.stringify(health?.test_database ?? null)}. Build it once with 'bun run test:db:setup', then use 'bun run test:client' — or 'bun run test:client:server' to browse this page against the right database.`)
	}

	const section_tipo	= 'test480' // map of grapes
	const section_id	= 1;

	const options = Object.assign(component_options, {
		section_id		: section_id,
		mode			: 'edit',
		view			: 'default',
		tipo			: 'test507', // Site
		section_tipo	: section_tipo // map of grapes
	});

	let component

describe(`COMPONENT_TEXT_AREA WITH COMPONENT_GEOLOCATION TEST`,  function() {

	this.timeout(4000);

	it(`Create component`, async function() {

		component = await get_instance(options)
		await component.build(true)
		component.auto_init_editor = true
		const node = await component.render()

		component_container.appendChild(node)

		assert.equal(
			(node instanceof Element),
			true,
			`node expected DOM`
		);

		{
			// map
			const options = Object.assign(component_options, {
				section_id		: section_id,
				mode			: 'edit',
				view			: 'default',
				tipo			: 'test506',
				section_tipo	: section_tipo,
				model			: 'component_geolocation'
			});
			const component = await get_instance(options)
			await component.build(true)
			component.auto_init_editor = true
			const node = await component.render()
			component_container.appendChild(node)
		}
	});

	it(`Non active`, async function() {

		assert.equal(
			component.active,
			false,
			`active expected false`
		);
	});

	it(`Activated`, async function() {

		// await pause(pause_time)

		ui.component.activate(component)

		it(`Active 2`, async function() {
			assert.deepEqual(
				component.active,
				true,
				`active expected true`
			);
		});
	});

	it(`key F2`, async function() {
		this.timeout(10000)

		const service = await wait_for_editor(component)
		const editor = service.editor // ckeditor instance
		console.log('editor:', editor);

		editor.editing.view.document.fire(
			'keydown',
			{
				name : 'keydown',
				domEvent : {
					code			: "F2",
					key				: "F2",
					keyCode			: 113,
					altKey			: false,
					ctrlKey			: false,
					keystroke		: 113,
					metaKey			: false,
					shiftKey		: false,
					stopPropagation	: () => {},
					preventDefault	: () => {}
				}
			}
		);
	});

	it(`Deactivated`, async function() {

		await pause(pause_time)

		// async: the editor hands over its text first
		await ui.component.deactivate(component)

		assert.deepEqual(
			component.active,
			false,
			`active expected true`
		);
	});

	it(`Activated again`, async function() {

		await pause(pause_time)

		ui.component.activate(component)

		assert.deepEqual(
			component.active,
			true,
			`active expected true`
		);
	});

	it(`Click first layer button`, async function() {

		await pause(pause_time)

		const first_layer_button = document.querySelector('.layer_selector >.layer_ul >li')
		if (first_layer_button) {
			first_layer_button.click()
		}

		assert.notEqual(
			first_layer_button,
			null,
			`close_button2 expected null`
		);
	});

	it(`key F2 again`, async function() {
		this.timeout(10000)

		const service = await wait_for_editor(component)
		const editor = service.editor // ckeditor instance

		editor.editing.view.document.fire(
			'keydown',
			{
				name : 'keydown',
				domEvent : {
					code			: "F2",
					key				: "F2",
					keyCode			: 113,
					altKey			: false,
					ctrlKey			: false,
					keystroke		: 113,
					metaKey			: false,
					shiftKey		: false,
					stopPropagation	: () => {},
					preventDefault	: () => {}
				}
			}
		);
	});

	it(`Close layer selector`, async function() {

		await pause(pause_time)

		const close_button = document.querySelector('.layer_selector_header > .button.close')
		if (close_button) {
			close_button.click()
		}

		const close_button2 = document.querySelector('.layer_selector_header > .button.close')
		assert.equal(
			close_button2,
			null,
			`close_button2 expected null`
		);
	});

	it(`Save component`, async function() {

		await pause(pause_time)

		assert.equal(
			typeof component.data.changed_data==='undefined',
			false,
			`changed_data expected not undefined`
		);

		await component.save()

		console.log('component:', component);

		assert.equal(
			typeof component.data.changed_data==='undefined',
			true,
			`changed_data expected undefined`
		);
	});

});//end describe(`COMPONENT PORTAL PAGINATION TEST`



describe(`COMPONENT_TEXT_AREA WITH COMPONENT_IMAGE TEST`,  function() {

	it(`Destroy component`, async function() {

		await pause(pause_time)

		if (component) {
			await component.destroy(true)
		}

		// clean nodes
		while (component_container.firstChild) {
			component_container.removeChild(component_container.firstChild);
		}

		assert.equal(
			(component_container.firstChild===null),
			true,
			`node expected DOM`
		);
	});

	it(`Create component`, async function() {

		component = null

		const options = Object.assign(component_options, {
			section_id		: section_id,
			mode			: 'edit',
			view			: 'default',
			tipo			: 'rsc30', // description
			section_tipo	: 'rsc170', // images
			model			: 'component_text_area'
		});

		component = await get_instance(options)
		await component.build(true)
		component.auto_init_editor = true
		const node = await component.render()

		component_container.appendChild(node)

		assert.equal(
			(node instanceof Element),
			true,
			`node expected DOM`
		);

		{
			// image
			const options = Object.assign(component_options, {
				section_id		: section_id,
				mode			: 'edit',
				view			: 'default',
				tipo			: 'rsc29', // image
				section_tipo	: 'rsc170', // images
				model			: 'component_image'
			});
			const component = await get_instance(options)
			await component.build(true)
			component.auto_init_editor = true
			const node = await component.render()
			component_container.appendChild(node)
		}
	});

	it(`Activated`, async function() {

		// await pause(pause_time)

		ui.component.activate(component)

		it(`Active 2`, async function() {
			assert.deepEqual(
				component.active,
				true,
				`active expected true`
			);
		});
	});

	it(`Set value: This is a text string `, async function() {
		this.timeout(10000)

		const service = await wait_for_editor(component)
		const editor = service.editor // ckeditor instance

		const str = 'This is a text string'
		editor.setData(str);

		await pause(pause_time)

		// ui.component.deactivate(component)
	});

	it(`key F2 again`, async function() {
		this.timeout(10000)

		const service = await wait_for_editor(component)
		const editor = service.editor // ckeditor instance

		editor.editing.view.document.fire(
			'keydown',
			{
				name : 'keydown',
				domEvent : {
					code			: "F2",
					key				: "F2",
					keyCode			: 113,
					altKey			: false,
					ctrlKey			: false,
					keystroke		: 113,
					metaKey			: false,
					shiftKey		: false,
					stopPropagation	: () => {},
					preventDefault	: () => {}
				}
			}
		);
	});

	it(`Save`, async function() {

		await pause(pause_time)

		await component.save()
	});

});//end describe(`COMPONENT_TEXT_AREA WITH COMPONENT_IMAGE TEST`,  function()



// @license-end
