// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals, get_label */
/*eslint no-undef: "error"*/

/**
* UNSAVED-WORK GUARD — COVERAGE GATE
*
* WHY THIS SUITE EXISTS. `window.unsaved_data` is the one flag between a
* half-typed record and a reloaded tab. Its REGISTRY is unit-tested
* (test/unit/client_unsaved_registry.test.ts); what broke in production was
* COVERAGE: components only reach that registry when their view COMMITS a
* value, and every view built on the native 'change' event
* (component_input_text, component_date, select, …) commits only on BLUR — a
* reload never blurs the focused field. So the component never registered, the
* flag stayed false, `beforeunload` returned early, and the typing was dropped
* with no prompt, no save and no log line. component_text_area was immune only
* because it debounces on keystrokes, which is why the bug read as "it works
* for text_area, it fails for input_text and others".
*
* The fix is a CENTRAL guard: one document-level, capture-phase 'input'
* listener (events.js → events_init) that arms the flag for any field inside an
* edit-mode component wrapper, before any commit. This suite pins the property
* that fix delivers, END TO END and PER MODEL:
*
*     typing into an edit-mode field of model X arms window.unsaved_data,
*     before any commit or blur.
*
* It is driven off `elements.js`, so a NEW component model inherits the gate
* with no edit here — which is the point: the defect was a model class nobody
* remembered to protect.
*
* WHAT THIS SUITE DOES NOT ASSERT. That Chrome actually paints the native
* "Leave site?" dialog: headless Chrome suppresses it and `returnValue`
* semantics belong to the browser. The wiring that reaches it (capture-phase
* listeners; `beforeunload` blurring the active element BEFORE reading the
* flag) is pinned by source-shape assertions in
* test/unit/client_unsaved_registry.test.ts. Nothing here fakes that last hop.
*/

import {elements} from './elements.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {ui} from '../../../core/common/js/ui.js'
import {events_init, reset_unsaved_data, register_unsaved_instance} from '../../../core/common/js/events.js'
import {check_unsaved_data, is_replayable, UNKNOWN_SAVE_REPLAY_WINDOW_MS} from '../../../core/component_common/js/component_common.js'
import {data_manager, request_activity} from '../../../core/common/js/data_manager.js'
import {request_once, has_create_hold, clear_create_holds, settle_pending, SETTLE_DELAYS_MS} from '../../../core/common/js/unknown_outcome.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {CLIENT_ERROR, request_failed} from '../../../core/common/js/api_error.js'

// Q8.1: a save that refuses to send answers `client.refused` (no longer `false`)
const assert_refused = (answer, reason) => {
	assert.isTrue(request_failed(answer), 'a refused save is a failure envelope')
	assert.strictEqual(answer.error.code, CLIENT_ERROR.REFUSED)
	assert.strictEqual(answer.error.details?.reason, reason)
}



// events_init. The guard's listeners are attached here. The full application
// calls it from core/page/js/index.js, which the test runner page never boots,
// so the suite attaches them itself — testing the REAL wiring, not a copy.
	events_init()



// MODELS WITH NO TYPABLE EDIT FIELD.
// A model reaching the sweep with no typable field is RED unless it is named
// here with a reason (never silently narrowed). Shrink-only: a listed model
// that DOES render a typable field is red too, so the list cannot outlive the
// reason it names.
	const no_typable_field = {
		// (a) COMMIT-ON-CLICK controls. A checkbox/radio/select has no
		// intermediate uncommitted state: the click IS the commit, 'change'
		// fires with it, and the component registry owns the verdict from that
		// instant. There is nothing for a pre-commit guard to protect.
		component_check_box			: 'checkbox only — the click is the commit',
		component_filter			: 'checkbox only — the click is the commit',
		component_filter_master		: 'checkbox only — the click is the commit',
		component_publication		: 'checkbox only — the click is the commit',
		component_radio_button		: 'radio only — the click is the commit',
		component_image				: 'select only — the click is the commit; a drawing registers itself (test_component_image, vector editor)',
		component_relation_model	: 'select only — the click is the commit',
		component_select			: 'select only — the click is the commit',
		component_select_lang		: 'select only — the click is the commit',
		component_security_access	: 'select + checkbox only — the click is the commit',

		// (b) NO FORM FIELD in edit/default. The value is set through a dialog,
		// a picker, an upload, a map or a tool window — never by typing into the
		// component itself.
		component_3d				: 'media component — value set by upload, no typable field',
		component_av				: 'media component — value set by upload, no typable field',
		component_external			: 'value set through the external-service dialog',
		component_info				: 'read-only computed display',
		component_inverse			: 'read-only inverse listing',
		component_portal			: 'record links only — its typable box is the NESTED search-mode autocomplete, which is not record data',
		component_relation_children	: 'record links only, no typable field',
		component_relation_index	: 'built from the text_area tags, no typable field',
		component_relation_parent	: 'record links only, no typable field',
		component_relation_related	: 'record links only, no typable field',
		component_section_id		: 'read-only record id',
		component_svg				: 'value set through the drawing tool',

		// (c) EDITOR ON CLICK. component_text_area shows its text and mounts the
		// editor when the user clicks into it, so nothing typable exists at render
		// time. Its own case: 'the text editor' describe below.
		component_text_area			: 'the editor is mounted on the first click — see "UNSAVED GUARD — the text editor" below'
	}

// TYPABLE. What a user can type into. Checkboxes/radios/buttons are excluded on
// purpose: they carry no uncommitted intermediate state — their 'change' fires
// with the click, so the component registry already owns them.
	const typable_selector = [
		'textarea',
		'[contenteditable="true"]',
		'input:not([type])',
		'input[type="text"]',
		'input[type="number"]',
		'input[type="email"]',
		'input[type="url"]',
		'input[type="password"]',
		'input[type="color"]',
		'input[type="date"]',
		'input[type="time"]',
		'input[type="datetime-local"]'
	].join(', ')

/**
* FIND_TYPABLE_FIELDS
* Fields a user can type into whose NEAREST component wrapper is this edit-mode
* wrapper. The nearest-wrapper rule is the guard's own scoping rule: a lookup /
* autocomplete box nested inside an edit component lives in its own search-mode
* wrapper and is NOT unsaved record data. Nor is the display panel of the 3D
* viewer (its own case in the scoping describe).
* @param {HTMLElement} wrapper
* @return {array} HTMLElement[]
*/
const find_typable_fields = function(wrapper) {

	const all = Array.from(wrapper.querySelectorAll(typable_selector))

	return all.filter(node =>
		node.disabled!==true &&
		node.readOnly!==true &&
		node.closest('.gui-wrapper')===null &&
		node.closest('.wrapper_component')===wrapper
	)
}//end find_typable_fields

/**
* WAIT_FOR_TYPABLE_FIELDS
* A view may add its fields after render() resolves (component_iri waits for its
* label frame, component_json for the editor library): none at once is not none.
* A model declared to have none gets a shorter look, enough to catch a false entry.
* @param {HTMLElement} wrapper
* @param {bool} declared_none
* @return {Promise<array>} HTMLElement[]
*/
const wait_for_typable_fields = async function(wrapper, declared_none) {

	const until = performance.now() + (declared_none ? 400 : 10000)
	let fields = find_typable_fields(wrapper)
	while (fields.length===0 && performance.now() < until) {
		await new Promise(resolve => setTimeout(resolve, 25))
		fields = find_typable_fields(wrapper)
	}

	return fields
}//end wait_for_typable_fields

/**
* TYPE_INTO
* Simulate the user typing one character: the value changes and the browser's
* own 'input' event fires. NO 'change', NO blur — exactly the state a reload
* catches, and exactly the state the old code lost.
* @param {HTMLElement} node
* @param {bool} [focus=true] false to type without moving focus — moving focus
*   fires a real 'focusout' on the PREVIOUS field, which is itself part of the
*   contract and would retire it.
* @return {void}
*/
const type_into = function(node, focus=true) {

	if (focus===true) {
		node.focus()
	}
	if (node.isContentEditable===true) {
		node.textContent = (node.textContent || '') + 'Z'
	}else{
		node.value = (node.value || '') + 'Z'
	}
	node.dispatchEvent(new Event('input', {bubbles:true}))
}//end type_into



describe('UNSAVED GUARD — scoping (synthetic DOM)', function() {

	this.timeout(10000)

	// Synthetic wrappers: the scoping rules are about CLASSES on the wrapper, so
	// they are asserted without building a component — deterministic, no backend.
	const make_field = function(wrapper_class, field_attrs={}) {
		const wrapper = ui.create_dom_element({
			element_type	: 'div',
			class_name		: wrapper_class,
			parent			: document.getElementById('content')
		})
		const field = ui.create_dom_element({
			element_type	: 'input',
			parent			: wrapper
		})
		for (const key in field_attrs) {
			field[key] = field_attrs[key]
		}
		return {wrapper, field}
	}

	afterEach(function() {
		reset_unsaved_data()
	})

	it('typing into an edit-mode field arms the guard before any commit', function() {

		reset_unsaved_data()
		assert.strictEqual(window.unsaved_data, false, 'guard armed before the test typed anything')

		const {wrapper, field} = make_field('wrapper_component component_input_text edit')
		type_into(field)

		assert.strictEqual(window.unsaved_data, true,
			'typing did not arm the guard: a reload here loses the typed value silently')

		wrapper.remove()
	})

	it('committing one field cannot disarm another still being typed into', function() {

		reset_unsaved_data()
		const a = make_field('wrapper_component component_input_text edit')
		const b = make_field('wrapper_component component_number edit')
		// no focus moves: a real focus change fires focusout on the previous
		// field, and retiring it there is correct — what must NOT happen is b's
		// commit retiring a.
		type_into(a.field, false)
		type_into(b.field, false)

		// b commits and is back at its stored value: only b retires
		b.field.dispatchEvent(new Event('change', {bubbles:true}))
		b.field.dispatchEvent(new Event('focusout', {bubbles:true}))

		assert.strictEqual(window.unsaved_data, true,
			'one field committing disarmed the guard for another dirty field')

		a.wrapper.remove()
		b.wrapper.remove()
	})

	it('focusout retires the field — type-then-revert leaves no false prompt', function() {

		reset_unsaved_data()
		const {wrapper, field} = make_field('wrapper_component component_input_text edit')
		type_into(field)
		field.dispatchEvent(new Event('focusout', {bubbles:true}))

		assert.strictEqual(window.unsaved_data, false,
			'a field that lost focus still pins the guard: every navigation would prompt')

		wrapper.remove()
	})

	it('a re-rendered (detached) field cannot pin the guard forever', function() {

		reset_unsaved_data()
		const {wrapper, field} = make_field('wrapper_component component_input_text edit')
		type_into(field)
		assert.strictEqual(window.unsaved_data, true)

		// a save/refresh throws the old input away
		wrapper.remove()

		// any recompute must prune it
		reset_unsaved_data()
		const other = make_field('wrapper_component component_input_text edit')
		type_into(other.field)
		other.field.dispatchEvent(new Event('focusout', {bubbles:true}))

		assert.strictEqual(window.unsaved_data, false,
			'a detached field kept the guard armed: the prompt would never stop appearing')

		other.wrapper.remove()
	})

	it('list, search and non-component fields are NOT record data', function() {

		const cases = [
			['wrapper_component component_input_text list',	'list-mode cell'],
			['wrapper_component component_input_text search','search form field'],
			['some_tool_box',								'field outside any component']
		]
		for (let i = 0; i < cases.length; i++) {
			reset_unsaved_data()
			const {wrapper, field} = make_field(cases[i][0])
			type_into(field)
			assert.strictEqual(window.unsaved_data, false,
				`${cases[i][1]} armed the unsaved-record guard`)
			wrapper.remove()
		}
	})

	it('a read-only or disabled field never arms the guard', function() {

		reset_unsaved_data()
		const ro = make_field('wrapper_component component_input_text edit', {readOnly:true})
		type_into(ro.field)
		assert.strictEqual(window.unsaved_data, false, 'a read-only field armed the guard')
		ro.wrapper.remove()

		reset_unsaved_data()
		const dis = make_field('wrapper_component component_input_text edit', {disabled:true})
		type_into(dis.field)
		assert.strictEqual(window.unsaved_data, false, 'a disabled field armed the guard')
		dis.wrapper.remove()
	})

	it('the display panel of the 3D viewer is not unsaved record data', async function() {

		this.timeout(30000)

		reset_unsaved_data()
		const {viewer} = await import('../../../core/component_3d/js/viewer/viewer.js')
		const {wrapper, field} = make_field('wrapper_component component_3d edit')
		const viewer_3d = await viewer.init({cache : false})
		await viewer_3d.build(wrapper, {})
		const control = wrapper.querySelector('.gui-wrapper input[type="text"], .gui-wrapper input[type="number"]')
		assert.isNotNull(control, 'the panel has a typable control')

		type_into(control, false)
		assert.strictEqual(window.unsaved_data, false,
			'a display setting of the viewer armed the record guard: leaving the page would ask about nothing')

		type_into(field, false)
		assert.strictEqual(window.unsaved_data, true, 'control: a field of the component itself does arm it')

		viewer_3d.destroy()
		wrapper.remove()
		reset_unsaved_data()
	})

	it('a lookup box nested in an edit component is not unsaved record data', function() {

		reset_unsaved_data()
		const outer = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'wrapper_component component_portal edit',
			parent			: document.getElementById('content')
		})
		const inner = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'wrapper_component component_input_text search',
			parent			: outer
		})
		const field = ui.create_dom_element({
			element_type	: 'input',
			parent			: inner
		})
		type_into(field)

		assert.strictEqual(window.unsaved_data, false,
			'typing in a nested autocomplete armed the record guard: every lookup would prompt on reload')

		outer.remove()
	})
})



describe('UNSAVED GUARD — per-model coverage (real components, edit mode)', function() {

	this.timeout(30000)

	const container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'unsaved_guard_container',
		parent			: document.getElementById('content')
	})

	for (let i = 0; i < elements.length; i++) {

		const element = elements[i]
		const model = element.model

		it(`${model} — typing arms the unsaved guard`, async function() {

			const instance = await get_instance({
				model			: model,
				tipo			: element.tipo,
				section_tipo	: element.section_tipo,
				section_id		: element.section_id,
				lang			: element.lang,
				mode			: 'edit',
				view			: 'default',
				id_variant		: 'unsaved_guard_' + model
			})
			await instance.build(true)
			instance.permissions = 2
			const node = await instance.render()
			container.appendChild(node)
			node.scrollIntoView() // some views fill themselves only when in view

			// the guard's scope depends on these two classes being on the wrapper
			assert.isTrue(node.classList.contains('wrapper_component'),
				`${model} wrapper lost the 'wrapper_component' class — the unsaved guard cannot see its fields`)
			assert.isTrue(node.classList.contains('edit'),
				`${model} wrapper lost the 'edit' mode class — the unsaved guard cannot see its fields`)

			const fields = await wait_for_typable_fields(node, Object.hasOwn(no_typable_field, model))

			if (fields.length===0) {
				assert.property(no_typable_field, model,
					`${model} renders no typable field in edit mode and is not declared in no_typable_field — declare it with a reason or fix the render`)
				this.skip()
				return
			}

			assert.notProperty(no_typable_field, model,
				`${model} IS typable in edit mode but is declared in no_typable_field — the declaration outlived its reason`)

			reset_unsaved_data()
			assert.strictEqual(window.unsaved_data, false, 'guard armed before typing')

			type_into(fields[0])

			assert.strictEqual(window.unsaved_data, true,
				`typing into ${model} did not arm the unsaved guard: a page reload here drops the typed value with no prompt`)

			reset_unsaved_data()
		})
	}

	afterEach(function() {
		reset_unsaved_data()
		container.innerHTML = ''
	})
})



// REAL COMPONENTS WITH LOCAL DATA: the views, their handlers and the document
// listeners are the shipped ones; nothing is read from or saved to the server.
	const local_instances = []

	const render_local = async function(model, tipo, entries, properties={}) {

		const instance = await get_instance({
			model			: model,
			tipo			: tipo,
			section_tipo	: 'test3',
			section_id		: 1,
			lang			: 'lg-nolan',
			mode			: 'edit',
			view			: 'default',
			id_variant		: `unsaved_local_${Math.random()}`,
			context			: {
				model, tipo, section_tipo : 'test3', mode : 'edit', lang : 'lg-nolan', type : 'component',
				label : model, permissions : 2, properties, tools : [], buttons : [], view : 'default', render_class : 'html'
			},
			data			: {tipo, section_tipo : 'test3', section_id : 1, entries}
		})
		local_instances.push(instance)
		instance.auto_init_editor = true
		await instance.build(false)
		instance.permissions = 2
		const node = await instance.render()
		document.getElementById('content').appendChild(node)
		// the editors load when they come into view, and the growing test report pushes
		// the content below the fold
		node.scrollIntoView()

		return {instance, node}
	}

	const end_local = async function() {
		// the next activation would deactivate, and so save, a component that is gone
		if (local_instances.includes(page_globals.component_active)) {
			page_globals.component_active = null
		}
		for (const instance of local_instances.splice(0)) {
			const node = instance.node
			await instance.destroy(true, true, true)
			node?.remove()
		}
		reset_unsaved_data()
	}

	const until = async function(read, what) {
		const end = performance.now() + 15000
		let value = read()
		while (!value && performance.now() < end) {
			await new Promise(resolve => setTimeout(resolve, 20))
			value = read()
		}
		assert.isOk(value, `${what} never came`)
		return value
	}



describe('UNSAVED GUARD — the text editor', function() {

	this.timeout(40000)

	afterEach(end_local)

	// the archivist types: the editor's own change path (debounced hand-over)
	const open_and_type = async function() {
		const {instance}	= await render_local('component_text_area', 'test17', [{id:1, lang:'lg-nolan', value:'<p>stored</p>'}])
		const service		= await until(() => instance.text_editor?.[0]?.editor && instance.text_editor[0], 'the text editor')
		// as the user: click in, then type. The focus activates the component, and the
		// activation saves what is waiting on the page: text typed in the same tick
		// would be saved there, not left pending
		await ui.component.activate(instance)
		service.editor.focus()
		await new Promise(resolve => setTimeout(resolve, 50))
		assert.strictEqual(page_globals.component_active, instance, 'control: the component is the active one')
		reset_unsaved_data()
		service.editor.model.change(writer => {
			writer.insertText(' typed', writer.createPositionAt(service.editor.model.document.getRoot().getChild(0), 'end'))
		})
		return {instance, service}
	}

	it('text handed over to the component stays guarded after the editor loses focus', async function() {
		const {instance, service} = await open_and_type()
		await until(() => service.is_dirty, 'the hand-over of the text')
		await until(() => instance.data.changed_data?.length > 0, 'the pending change')
		document.activeElement?.blur?.()
		assert.strictEqual(window.unsaved_data, true, 'a reload here drops the text with no prompt')
	})

	it('text typed less than half a second ago is guarded too, through the blur a reload forces', async function() {
		const {service} = await open_and_type()
		document.activeElement?.blur?.()
		assert.isNotTrue(service.is_dirty, 'control: the editor has not handed the text over yet')
		assert.strictEqual(window.unsaved_data, true, 'a reload within half a second of the last key drops the text with no prompt')
	})

	it('text put back as it was leaves no false prompt', async function() {
		const {service} = await open_and_type()
		service.editor.execute('undo')
		await until(() => service.is_dirty, 'the hand-over of the text')
		await until(() => window.unsaved_data===false, 'the release of the guard')
		assert.strictEqual(window.unsaved_data, false, 'a reload here must not ask')
	})
})



// A VALUE THE COMPONENT REFUSED (RDA-1641): the view marks the field and saves
// nothing, so the text is in the field alone. The blur a reload forces must not
// retire it from the guard.
describe('UNSAVED GUARD — a refused value', function() {

	this.timeout(40000)

	afterEach(end_local)

	const refused = [
		{model : 'component_iri',    tipo : 'test140', selector : 'input.url',   entries : [{id:1, iri:'https://dedalo.dev', lang:'lg-nolan'}], bad : 'www.museum.org/x', good : 'https://dedalo.dev'},
		{model : 'component_email',  tipo : 'test208', selector : 'input',       entries : [{id:1, value:'a@dedalo.dev', lang:'lg-nolan'}],     bad : 'not an address',   good : 'a@dedalo.dev'},
		{model : 'component_number', tipo : 'test211', selector : 'input',       entries : [{id:1, value:5}],                                   bad : '-',                good : '5'}
	]
	for (const {model, tipo, selector, entries, bad, good} of refused) {

		it(`${model}: stays guarded through change and blur, and is released when taken`, async function() {

			const {instance, node} = await render_local(model, tipo, entries, {type : 'float'})
			// the case is the guard, not the save: a value that is taken goes nowhere
			const taken = []
			instance.change_value = async (options) => { taken.push(options); return {ok : true, data : {}} }
			const field = await until(() => node.querySelector(selector), 'the field')

			// what a real edit fires, in the browser's order
			const enter = (value) => {
				field.focus()
				field.value = value
				field.dispatchEvent(new Event('input', {bubbles:true}))
				field.dispatchEvent(new Event('change', {bubbles:true}))
				field.dispatchEvent(new Event('focusout', {bubbles:true}))
			}

			reset_unsaved_data()
			enter(bad)
			assert.lengthOf(taken, 0, 'control: the component refuses this value')
			assert.strictEqual(window.unsaved_data, true, 'a reload here drops the refused text with no prompt')

			enter(good)
			assert.strictEqual(window.unsaved_data, false, 'a valid value left the field guarded: every reload would ask')
		})
	}

	it('component_json: text that does not parse stays guarded', async function() {

		const {instance} = await render_local('component_json', 'test18', [{id:1, value:{a:1}}])
		const editor = await until(() => instance.editors?.[0], 'the JSON editor')
		const field = await until(() => instance.node.querySelector('[contenteditable="true"]'), 'the text of the editor')
		reset_unsaved_data()

		field.focus()
		document.execCommand('insertText', false, '{ not json')
		await until(() => editor.get().text?.includes('not json'), 'the typed text')
		field.blur()
		assert.isUndefined(instance.data.changed_data?.[0], 'control: nothing was handed over')
		assert.strictEqual(window.unsaved_data, true, 'a reload here drops the text with no prompt')
	})
})



// CHECK_UNSAVED_DATA — what the auto-save sweep could NOT flush is never wiped.
// Until 2026-09-30 the sweep reset the whole registry, so a refused save or a
// deliberately non-auto-saved draft (component_password) vanished on navigation
// with no prompt. In-page callers (activation, click outside) flush only.
describe('CHECK_UNSAVED_DATA — the sweep never wipes what it did not flush', function() {

	// a registered instance the sweep cannot save: it has no changed_data
	const draft_holder = {type: 'component', model: 'fake_draft', data: {changed_data: []}}
	let original_confirm = null
	let confirm_calls = 0

	beforeEach(function() {
		reset_unsaved_data()
		original_confirm = window.confirm
		confirm_calls = 0
	})

	afterEach(function() {
		window.confirm = original_confirm
		reset_unsaved_data()
	})

	it('flush_only (in-page callers) never prompts and keeps the draft registered', async function() {
		window.confirm = () => { confirm_calls++; return true }
		register_unsaved_instance(draft_holder)

		const result = await check_unsaved_data({flush_only: true})

		assert.strictEqual(result, true)
		assert.strictEqual(confirm_calls, 0, 'moving between fields must not raise a dialog')
		assert.strictEqual(window.unsaved_data, true, 'the unflushed draft must stay registered')
	})

	it('navigation prompts for what the sweep could not flush; cancel keeps it', async function() {
		window.confirm = () => { confirm_calls++; return false }
		register_unsaved_instance(draft_holder)

		const result = await check_unsaved_data()

		assert.strictEqual(confirm_calls, 1, 'navigation with an unflushed draft must ask')
		assert.strictEqual(result, false, 'cancel must stop the navigation')
		assert.strictEqual(window.unsaved_data, true, 'cancel must keep the draft registered')
	})

	it('navigation: accepting the loss clears the registry', async function() {
		window.confirm = () => { confirm_calls++; return true }
		register_unsaved_instance(draft_holder)

		const result = await check_unsaved_data()

		assert.strictEqual(result, true)
		assert.strictEqual(window.unsaved_data, false)
	})
})



// RCX-035 — A SAVE WHOSE OUTCOME IS UNKNOWN IS NEVER RE-SENT AS A NEW OPERATION.
// The server refuses a twin it cannot vouch for (idempotency.in_progress /
// outcome_unknown, WC-2026-08-28-idempotency-key) precisely so the operation is
// not executed twice. The client kept the failed items and sent them again,
// prepended to the NEXT save, under a FRESH key: a literal insert (id:null) was
// stored twice, silently. Now the held request is replayed VERBATIM under its
// own key, alone; or, when the ledger can never answer it, not sent at all.
//
// A REAL component_input_text (test3 / test52, built on the suite server); only
// the 'save' fetches are answered by the case (every other request is real), so
// nothing is written.
describe('UNKNOWN-OUTCOME SAVE (RCX-035): replayed under its own key, never re-sent anew', function() {

	this.timeout(20000)

	const insert_item = (text) => Object.freeze({action: 'insert', id: null, key: null, value: {value: text, lang: page_globals.dedalo_data_lang}})

	const envelope = (status, body) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
	// the ledger generation dispatch sends on every keyed answer (RCX-035)
	const GENERATION = 'gen-w12-live'
	const refusal = (code) => ({ok: false, request_id: 'rq-w12', ledger_generation: GENERATION, error: {code, message: code, retryable: false}})
	// a replay is the original plus the generation it is bound to
	const without_generation = (raw) => raw.replace(/"csrf_token":"[^"]*",?/, '').replace(/,?"idempotency_generation":"[^"]*"/, '')

	// answers: (save_index, parsed_body) => Response
	const with_saves = async function(answers, fn) {
		const instance = await get_instance({
			model: 'component_input_text', tipo: 'test52', section_tipo: 'test3', section_id: 1,
			mode: 'edit', lang: page_globals.dedalo_data_lang, id_variant: 'w12_unknown_' + Date.now()
		})
		await instance.build(true)
		const original_fetch = window.fetch
		const saves = []
		window.fetch = async (url, init) => {
			let body = null
			try { body = JSON.parse(init?.body ?? 'null') } catch (_e) { body = null }
			if (body?.action === 'save') {
				saves.push({raw: init.body, body})
				return answers(saves.length, body, instance)
			}
			return original_fetch(url, init)
		}
		try {
			return await fn(instance, saves)
		} finally {
			window.fetch = original_fetch
			reset_unsaved_data()
			instance.unknown_outcome_save = null
			instance.failed_changed_data = null
		}
	}

	const ok_echo = (instance, extra={}) => envelope(200, {
		ok: true, request_id: 'rq-ok', ...extra,
		data: {context: [], data: [{...instance.data, changed_data: undefined}]}
	})

	const changed_of = (save) => save.body.data.changed_data.map(item => item.value?.value ?? item.action)

	it('in_progress: the next save replays the held request byte-identical (same key), alone; the new edit follows under a new key', async function() {
		await with_saves((n, body, instance) => n === 1 ? envelope(409, refusal('idempotency.in_progress')) : ok_echo(instance, n === 2 ? {idempotent_replay: true} : {}), async (instance, saves) => {
			const first = await instance.save([insert_item('A')])
			assert.isFalse(first.ok)
			assert.ok(instance.unknown_outcome_save, 'the unknown outcome is held')

			await instance.save([insert_item('B')])
			// a chained save of the waiting edit may still be in flight
			const until = Date.now() + 5000
			while (saves.length < 3 && Date.now() < until) await new Promise(r => setTimeout(r, 20))

			assert.strictEqual(saves.length, 3)
			assert.strictEqual(without_generation(saves[1].raw), without_generation(saves[0].raw), 'the replay is the original request, byte for byte')
			assert.strictEqual(saves[1].body.idempotency_generation, GENERATION, 'bound to the ledger that answered the original')
			assert.isUndefined(saves[0].body.idempotency_generation, 'a first attempt claims no generation')
			assert.isUndefined(saves[2].body.idempotency_generation, 'nor does the new operation')
			assert.strictEqual(saves[1].body.idempotency_key, saves[0].body.idempotency_key, 'under the SAME key')
			assert.deepEqual(changed_of(saves[1]), ['A'], 'the held insert ALONE')
			assert.deepEqual(changed_of(saves[2]), ['B'], 'the waiting edit goes after, on its own')
			assert.notStrictEqual(saves[2].body.idempotency_key, saves[0].body.idempotency_key, 'as a NEW operation')
			assert.isNull(instance.unknown_outcome_save, 'known now')
			assert.isNull(instance.failed_changed_data)
		})
	})

	it('outcome_unknown (a leader that threw): nothing is re-sent — the edit stays pinned and unsaved', async function() {
		await with_saves(() => envelope(409, refusal('idempotency.outcome_unknown')), async (instance, saves) => {
			await instance.save([insert_item('A')])
			const second = await instance.save([insert_item('B')])
			assert_refused(second, 'unknown_outcome_pending')
			assert.strictEqual(saves.length, 1, 'the insert went to the wire ONCE')
			assert.isFalse(is_replayable(instance.unknown_outcome_save))
			assert.isTrue(instance.failed_changed_data.length >= 2, 'both edits are kept, unsaved')
		})
	})

	it('a replay refused BEFORE the ledger keeps the hold; one the ledger answers definitively releases it', async function() {
		const answers = (n) => {
			if (n === 1) return envelope(409, refusal('idempotency.in_progress'))
			if (n === 2) return envelope(413, refusal('request.too_large'))					// refused before the ledger: no marker
			return envelope(400, {...refusal('validation.value'), idempotent_replay: true})		// the original's own answer
		}
		await with_saves(answers, async (instance, saves) => {
			await instance.save([insert_item('A')])
			await instance.save()
			assert.ok(instance.unknown_outcome_save, 'still unknown: the original was never answered')
			await instance.save()
			assert.strictEqual(saves.length, 3)
			assert.strictEqual(saves[2].body.idempotency_key, saves[0].body.idempotency_key)
			assert.isNull(instance.unknown_outcome_save, 'known: the original failed and did not run')
		})
	})

	it('a replay answered "abandoned" (a probe closed the key) releases the hold: the edit goes out as a new operation', async function() {
		await with_saves((n, body, instance) => n === 1 ? envelope(409, refusal('idempotency.in_progress')) : n === 2 ? envelope(409, refusal('idempotency.abandoned')) : ok_echo(instance), async (instance, saves) => {
			await instance.save([insert_item('A')])
			await instance.save()
			assert.isNull(instance.unknown_outcome_save, 'nothing can settle a closed key')
			await instance.save()
			assert.strictEqual(saves.length, 3)
			assert.deepEqual(changed_of(saves[2]), ['A'])
			assert.notStrictEqual(saves[2].body.idempotency_key, saves[0].body.idempotency_key)
			assert.isNull(instance.failed_changed_data, 'saved')
		})
	})

	it('control: a KNOWN refusal is not held (the next save may send it again)', async function() {
		await with_saves((n, body, instance) => n === 1 ? envelope(400, refusal('validation.value')) : ok_echo(instance), async (instance, saves) => {
			await instance.save([insert_item('A')])
			assert.isNull(instance.unknown_outcome_save ?? null)
			await instance.save()
			assert.strictEqual(saves.length, 2)
			assert.notStrictEqual(saves[1].body.idempotency_key, saves[0].body.idempotency_key)
		})
	})

	it('the replay window closes before the server forgets the key', function() {
		const held = {error: {code: 'idempotency.in_progress'}, replay: {created: 1000, generation: GENERATION}}
		assert.isTrue(is_replayable(held, 1000 + UNKNOWN_SAVE_REPLAY_WINDOW_MS - 1))
		assert.isFalse(is_replayable(held, 1000 + UNKNOWN_SAVE_REPLAY_WINDOW_MS))
	})

	it('a handle that does not know its ledger generation is never replayed', function() {
		const held = {error: {code: 'idempotency.in_progress'}, replay: {created: 1000, generation: null}}
		assert.isFalse(is_replayable(held, 1001))
		assert.isFalse(is_replayable({...held, replay: {created: 1000, generation: ''}}, 1001))
		assert.isTrue(is_replayable({...held, replay: {created: 1000, generation: GENERATION}}, 1001), 'control')
	})

	it('the handle carries the generation the save was SENT to, not one a concurrent call adopted meanwhile', async function() {
		const G1 = 'gen-w12-sent'
		const G2 = 'gen-w12-concurrent'
		// a keyed answer from this page's own session (adopted: csrf + user match)
		const keyed_ok = (generation) => envelope(200, {
			ok: true, request_id: 'rq-gen', data: null,
			csrf_token: page_globals.csrf_token, session_user_id: page_globals.user_id,
			ledger_generation: generation
		})
		const answers = async (n) => {
			if (n === 1) {
				// while save A is on the wire, another keyed call is answered by a
				// restarted process (G2); then A fails with no generation of its own
				await data_manager.request({body: {action: 'w12_concurrent', dd_api: 'dd_core_api'}})
				return envelope(409, {ok: false, request_id: 'rq-w12', error: {code: 'idempotency.in_progress', message: 'in_progress', retryable: false}})
			}
			return envelope(409, {...refusal('idempotency.replay_unavailable'), ledger_generation: G2})
		}
		await with_saves(answers, async (instance, saves) => {
			const inner_fetch = window.fetch
			window.fetch = async (url, init) => {
				let body = null
				try { body = JSON.parse(init?.body ?? 'null') } catch (_e) { body = null }
				if (body?.action === 'w12_adopt') return keyed_ok(G1)
				if (body?.action === 'w12_concurrent') return keyed_ok(G2)
				return inner_fetch(url, init)
			}
			try {
				await data_manager.request({body: {action: 'w12_adopt', dd_api: 'dd_core_api'}})	// the page is on G1
				await instance.save([insert_item('A')])
				assert.strictEqual(instance.unknown_outcome_save.replay.generation, G1, 'the SENT snapshot')
				await instance.save()		// the replay
				assert.strictEqual(saves.length, 2)
				assert.strictEqual(saves[1].body.idempotency_generation, G1, 'the replay is fenced to G1')
				assert.isFalse(is_replayable(instance.unknown_outcome_save), 'refused by the restarted ledger: pinned')
			} finally {
				window.fetch = inner_fetch
			}
		})
	})

	// RCY-109/110: the hold and the pending sets move in LOCKSTEP. An update of
	// one item of the field, the value the user reverts to, and the server's
	// answer to a replay (the held value is what the field now holds).
	const field_item = (instance) => {
		const entry	= instance.db_data?.entries?.[0] ?? null
		const id	= entry?.id ?? 987654
		const lang	= page_globals.dedalo_data_lang
		return {
			edit	: Object.freeze({action: 'update', id, key: 0, value: {...(entry || {}), id, lang, value: 'held_' + Date.now()}}),
			revert	: Object.freeze({action: 'update', id, key: 0, value: entry ? JSON.parse(JSON.stringify(entry)) : null}),
			echo	: (value) => envelope(200, {
				ok: true, request_id: 'rq-ok', idempotent_replay: true,
				data: {context: [], data: [{...instance.data, changed_data: undefined, entries: [value]}]}
			})
		}
	}

	it('a REVERT while a save is held is a real edit: kept registered, sent after the replay (RCY-109)', async function() {
		let item = null
		const answers = (n, body, instance) => {
			if (n === 1) return envelope(409, refusal('idempotency.in_progress'))
			if (n === 2) return item.echo(item.edit.value)		// the replay: the held value IS stored
			return ok_echo(instance)
		}
		await with_saves(answers, async (instance, saves) => {
			item = field_item(instance)
			instance.node = instance.node || document.createElement('div')
			await instance.save([item.edit])
			assert.ok(instance.unknown_outcome_save, 'held')

			const changed = instance.set_changed_data(item.revert)
			assert.isTrue(changed, 'equal to the PRE-save baseline proves nothing while the outcome is unknown')
			assert.isTrue(instance.node.classList.contains('modified'), 'still flagged unsaved')
			assert.isTrue(window.unsaved_data === true, 'the guard stays armed')

			await instance.save()
			const until = Date.now() + 5000
			while (saves.length < 3 && Date.now() < until) await new Promise(r => setTimeout(r, 20))
			assert.strictEqual(saves.length, 3, 'replay, then the revert')
			assert.strictEqual(saves[1].body.idempotency_key, saves[0].body.idempotency_key, 'the held save replayed under its key')
			assert.deepEqual(saves[2].body.data.changed_data.map(el => el.id), [item.revert.id])
			assert.deepEqual(saves[2].body.data.changed_data[0].value, item.revert.value, 'the value the user went back to is what is stored last')
		})
	})

	// two live instances of ONE field (id_base + lang): A holds an unknown save,
	// B saves a newer edit of the same item
	const with_sibling = async function(answers, fn) {
		const make = (suffix) => get_instance({
			model: 'component_input_text', tipo: 'test52', section_tipo: 'test3', section_id: 1,
			mode: 'edit', lang: page_globals.dedalo_data_lang, id_variant: 'w12_sibling_' + suffix + '_' + Date.now()
		})
		const a = await make('a')
		const b = await make('b')
		await a.build(true)
		await b.build(true)
		const original_fetch = window.fetch
		const saves = []
		window.fetch = async (url, init) => {
			let body = null
			try { body = JSON.parse(init?.body ?? 'null') } catch (_e) { body = null }
			if (body?.action === 'save') {
				saves.push({raw: init.body, body})
				return answers(saves.length, body)
			}
			return original_fetch(url, init)
		}
		try {
			return await fn(a, b, saves)
		} finally {
			window.fetch = original_fetch
			reset_unsaved_data()
			for (const instance of [a, b]) {
				instance.unknown_outcome_save = null
				instance.failed_changed_data = null
				// no orphan left subscribed to test52's events for later suites
				await instance.destroy(true, true, true).catch(() => {})
			}
		}
	}

	it('a newer save of the same item by a SIBLING releases the hold: the older value is never replayed over it (RCY-110)', async function() {
		let a_item = null
		await with_sibling((n) => n === 1 ? envelope(409, refusal('idempotency.in_progress')) : ok_echo(n === 2 ? b_ref : a_ref), async (a, b, saves) => {
			a_ref = a; b_ref = b
			a_item = field_item(a)
			await a.save([a_item.edit])
			assert.ok(a.unknown_outcome_save, 'A holds its unknown save')

			const b_edit = Object.freeze({...a_item.edit, value: {...a_item.edit.value, value: 'newer_' + Date.now()}})
			await b.save([b_edit])
			assert.strictEqual(saves.length, 2)
			assert.isNull(a.unknown_outcome_save, 'every held item is covered by the newer save: released')

			await a.save([insert_item('C')])
			assert.strictEqual(saves.length, 3)
			assert.notStrictEqual(saves[2].body.idempotency_key, saves[0].body.idempotency_key, 'no replay of the held key')
			assert.notInclude(saves[2].raw, a_item.edit.value.value, 'the older value never goes out again')
		})
	})

	it('a sibling that covers only PART of a held save pins it: nothing is replayed (RCY-110)', async function() {
		await with_sibling((n) => n === 1 ? envelope(409, refusal('idempotency.in_progress')) : ok_echo(b_ref), async (a, b, saves) => {
			a_ref = a; b_ref = b
			const a_item = field_item(a)
			await a.save([a_item.edit, insert_item('A2')])
			assert.ok(a.unknown_outcome_save)

			await b.save([Object.freeze({...a_item.edit, value: {...a_item.edit.value, value: 'newer_' + Date.now()}})])
			assert.strictEqual(saves.length, 2)
			assert.isTrue(a.unknown_outcome_save?.superseded === true, 'pinned')
			assert.isFalse(is_replayable(a.unknown_outcome_save))

			const third = await a.save()
			assert_refused(third, 'unknown_outcome_pending')
			assert.strictEqual(saves.length, 2, 'the partly superseded save is never replayed verbatim')
		})
	})
	let a_ref = null
	let b_ref = null

	it('a replay the RESTARTED server refuses (replay_unavailable) pins the edit: nothing more is sent', async function() {
		const answers = (n) => n === 1
			? envelope(409, refusal('idempotency.in_progress'))
			: envelope(409, {...refusal('idempotency.replay_unavailable'), ledger_generation: 'gen-w12-restarted'})
		await with_saves(answers, async (instance, saves) => {
			await instance.save([insert_item('A')])
			assert.strictEqual(instance.unknown_outcome_save.replay.generation, GENERATION, 'the handle records the generation that answered')
			await instance.save()						// the replay: refused by the new ledger
			assert.strictEqual(saves.length, 2)
			assert.strictEqual(saves[1].body.idempotency_generation, GENERATION)
			assert.isFalse(is_replayable(instance.unknown_outcome_save), 'pinned: reload and check the record')
			const third = await instance.save([insert_item('B')])
			assert_refused(third, 'unknown_outcome_pending')
			assert.strictEqual(saves.length, 2, 'nothing more went to the wire')
			assert.isTrue(instance.failed_changed_data.length >= 2, 'both edits are kept, unsaved')
		})
	})
})



describe('UNKNOWN-OUTCOME CREATION (RCY-288): a record-creating door settles a lost answer, never creates twice', function() {

	this.timeout(20000)

	const envelope = (status, body) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
	const GENERATION = 'gen-rcy288'
	const refusal = (code) => () => envelope(409, {ok: false, request_id: 'rq-288-' + code, ledger_generation: GENERATION, error: {code, message: code, retryable: false}})
	const in_progress = refusal('idempotency.in_progress')
	const abandoned = refusal('idempotency.abandoned')
	const replay_unavailable = refusal('idempotency.replay_unavailable')
	const created = (id, extra={}) => envelope(200, {ok: true, request_id: 'rq-288-ok', ledger_generation: GENERATION, data: id, ...extra})
	const earlier = (id) => created(id, {idempotent_replay: true})

	// creates and PROBES (the automatic settle, idempotency_probe) are answered
	// and recorded apart: `answers(n)` for the n-th create, `probe_answers(n)`
	// for the n-th probe (default: the original is still running)
	// the tool actions that create records from one click (RCZ-288)
	const TOOL_RUNS = ['import_files', 'get_rdf_data', 'create_identifying_image']
	const with_creates = async function(answers, fn, probe_answers = () => in_progress()) {
		const original_fetch = window.fetch
		const sent = []
		const probes = []
		window.fetch = async (url, init) => {
			let body = null
			try { body = JSON.parse(init?.body ?? 'null') } catch (_e) { body = null }
			if (body?.action === 'create' || body?.action === 'rcy288_create' || (body?.action === 'tool_request' && TOOL_RUNS.includes(body.source?.action))) {
				if (body.idempotency_probe === true) {
					probes.push(body)
					return probe_answers(probes.length, body)
				}
				sent.push(body)
				return answers(sent.length, body)
			}
			return original_fetch(url, init)
		}
		try {
			return await fn(sent, probes)
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
		}
	}

	const notices = []
	let notice_token = null
	beforeEach(function() {
		notices.length = 0
		notice_token = event_manager.subscribe('notification', (n) => notices.push(n))
	})
	afterEach(function() {
		event_manager.unsubscribe(notice_token)
	})
	const said = (label_key, fallback_re) => notices.filter((n) => n?.type==='warning' && (
		// the three notices share their head ('… (at ${time})'): matched by the tail
		(typeof get_label!=='undefined' && get_label[label_key]
			&& String(n.msg).endsWith(get_label[label_key].split('${time}').at(-1)))
		|| fallback_re.test(String(n?.msg))
	))
	const said_earlier = () => said('earlier_creation_replayed', /created nothing new/)
	const said_settled = () => said('earlier_creation_settled', /did create a record/)
	const said_none = () => said('earlier_creation_none', /created nothing: it never reached/)
	const said_unknown = () => said('earlier_creation_unknown', /could not be confirmed/)

	const body = {action: 'rcy288_create', dd_api: 'dd_core_api', source: {section_tipo: 'test3'}}

	// THE OWNER RULING (2026-12-13): after a lost create answer the client
	// settles the hold BY ITSELF, at once, without a click — it asks the ledger
	// (a probe: never executes) and clears or settles the hold — so a later
	// deliberate New always creates a new record.
	it('a lost answer is SETTLED AUTOMATICALLY (the ledger had created N): told once; the next New creates a NEW record', async function() {
		await with_creates((n) => n === 1 ? in_progress() : created(300 + n), async (sent, probes) => {
			const first = await request_once('rcy288|auto', {body, retries: 1})
			assert.isFalse(first.ok)
			assert.isString(sent[0].idempotency_key, 'a door asking retries:1 is stamped anyway: no stamp, no probe')
			assert.isNotNull(settle_pending('rcy288|auto'), 'the settle is under way with no click')
			await settle_pending('rcy288|auto')
			assert.lengthOf(probes, 1, 'one probe')
			assert.strictEqual(probes[0].idempotency_key, sent[0].idempotency_key, 'the probe asks about the SAME key')
			assert.strictEqual(probes[0].idempotency_generation, GENERATION, 'fenced to the ledger the call went to')
			assert.deepEqual(probes[0].source, sent[0].source, 'with the original bytes')
			assert.isFalse(has_create_hold('rcy288|auto'), 'settled: nothing held any more')
			assert.lengthOf(said_settled(), 1, 'the operator is told the earlier attempt did create a record')

			const next = await request_once('rcy288|auto', {body})
			assert.lengthOf(sent, 2)
			assert.notStrictEqual(sent[1].idempotency_key, sent[0].idempotency_key, 'a deliberate next New is a NEW operation')
			assert.strictEqual(next.data, 302, 'its own fresh record')
			assert.isUndefined(next.earlier_creation)
			assert.lengthOf(said_earlier(), 0, 'no earlier-record notice: the settle already told')
		}, () => earlier(77))
	})

	it('a lost answer the ledger never saw is CLOSED by the probe (abandoned): told nothing was created; the next New creates', async function() {
		await with_creates((n) => n === 1 ? in_progress() : created(400 + n), async (sent, probes) => {
			await request_once('rcy288|none', {body})
			await settle_pending('rcy288|none')
			assert.lengthOf(probes, 1)
			assert.isFalse(has_create_hold('rcy288|none'))
			assert.lengthOf(said_none(), 1, 'told: created nothing')
			assert.lengthOf(said_settled(), 0)
			const next = await request_once('rcy288|none', {body})
			assert.notStrictEqual(sent[1].idempotency_key, sent[0].idempotency_key)
			assert.strictEqual(next.data, 402)
		}, () => abandoned())
	})

	it('a probe answered "still running" is asked again later, then settles (no click); its failures are never announced', async function() {
		assert.isBelow(SETTLE_DELAYS_MS[0], 6000, 'the wait below covers the first re-ask')
		const api_errors = []
		const error_token = event_manager.subscribe('api_error', (e) => api_errors.push(e))
		await with_creates(() => in_progress(), async (sent, probes) => {
			await request_once('rcy288|later', {body})
			assert.lengthOf(api_errors, 1, 'the original failure is announced')
			await settle_pending('rcy288|later')
			assert.isTrue(has_create_hold('rcy288|later'), 'still unknown: held')
			const deadline = Date.now() + 8000
			while (has_create_hold('rcy288|later') && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			assert.lengthOf(probes, 2, 'asked again by itself')
			assert.isFalse(has_create_hold('rcy288|later'), 'settled on the second answer')
			assert.lengthOf(said_settled(), 1)
			assert.lengthOf(sent, 1, 'nothing re-sent as a creation')
			assert.lengthOf(api_errors, 1, 'the background probe\'s own refusal is not')
		}, (n) => n === 1 ? in_progress() : earlier(88)).finally(() => event_manager.unsubscribe(error_token))
	})

	// The owner kept the earlier-record notice for an operator who acts BEFORE
	// the settle completes: the probe in flight is awaited, its answer is the
	// gesture's — the EARLIER record, marked and said once (not twice).
	it('the operator acts while the probe is in flight: the gesture gets the EARLIER record, MARKED and said once; then a new one is new', async function() {
		let release_probe = null
		const gate = new Promise((resolve) => { release_probe = resolve })
		// the earlier call's answer is SLOW (600 ms) before it is lost: the time
		// the notice names is when that call was SENT, not when it failed
		const SLOW_MS = 600
		await with_creates((n) => n === 1
			? new Promise((resolve) => setTimeout(() => resolve(in_progress()), SLOW_MS))
			: created(500 + n), async (sent, probes) => {
			const before = Date.now()
			await request_once('rcy288|earlier', {body})
			const pending_before = request_activity.pending()
			const gesture = request_once('rcy288|earlier', {body: {...body, source: {section_tipo: 'test3', other: 1}}})
			const double_click = request_once('rcy288|earlier', {body})
			assert.isAbove(request_activity.pending(), pending_before, 'the waiting gesture shows the busy cue')
			release_probe()
			const replayed = await gesture
			const doubled = await double_click
			assert.strictEqual(doubled.data, 77, 'a double-click gets the same earlier record')
			assert.lengthOf(probes, 1)
			assert.lengthOf(sent, 1, 'nothing new sent for the gesture')
			assert.strictEqual(replayed.data, 77, 'the earlier creation\'s own answer')
			assert.isObject(replayed.earlier_creation, 'marked: the record is the EARLIER attempt\'s')
			assert.isTrue(
				replayed.earlier_creation.created >= before && replayed.earlier_creation.created < before + SLOW_MS / 2,
				`when the earlier call was SENT, not when it failed (${replayed.earlier_creation.created - before} ms after)`
			)
			assert.lengthOf(said_earlier(), 1, 'said, once')
			assert.lengthOf(said_settled(), 0, 'the settle does not say it a second time')
			const fresh = await request_once('rcy288|earlier', {body})
			assert.notStrictEqual(sent[1].idempotency_key, sent[0].idempotency_key)
			assert.isUndefined(fresh.earlier_creation, 'a fresh creation is not marked')
			assert.lengthOf(said_earlier(), 1, 'nor said')
		}, () => gate.then(() => earlier(77)))
	})

	it('the operator acts while the settle waits to ask again: the gesture REPLAYS under the key (marked), no later probe', async function() {
		await with_creates((n) => n === 1 ? in_progress() : earlier(77), async (sent, probes) => {
			await request_once('rcy288|replay', {body})
			await settle_pending('rcy288|replay')
			assert.isTrue(has_create_hold('rcy288|replay'))
			// a double-click: ONE replay, the earlier record said once
			const [replayed, doubled] = await Promise.all([
				request_once('rcy288|replay', {body}),
				request_once('rcy288|replay', {body})
			])
			assert.strictEqual(doubled.data, 77)
			assert.lengthOf(said_earlier(), 1, 'said once for the double-click')
			assert.lengthOf(sent, 2, 'one replay for both gestures')
			assert.strictEqual(sent[1].idempotency_key, sent[0].idempotency_key, 'replayed under the SAME key')
			assert.isUndefined(sent[1].idempotency_probe, 'a replay, not a probe')
			assert.isObject(replayed.earlier_creation)
			assert.isFalse(has_create_hold('rcy288|replay'))
			await new Promise((resolve) => setTimeout(resolve, 2500))
			assert.lengthOf(probes, 1, 'the taken hold is never probed again')
		})
	})

	it('a gesture replay answered "abandoned" (a probe closed the key) creates anew in the same gesture, unmarked', async function() {
		await with_creates((n) => n === 1 ? in_progress() : n === 2 ? abandoned() : created(600 + n), async (sent) => {
			await request_once('rcy288|ab', {body})
			await settle_pending('rcy288|ab')
			const gesture = await request_once('rcy288|ab', {body})
			assert.lengthOf(sent, 3)
			assert.strictEqual(sent[1].idempotency_key, sent[0].idempotency_key, 'replayed first')
			assert.notStrictEqual(sent[2].idempotency_key, sent[0].idempotency_key, 'then a NEW operation')
			assert.strictEqual(gesture.data, 603)
			assert.isUndefined(gesture.earlier_creation)
		})
	})

	it('another operation (door key) is never answered by the held one', async function() {
		await with_creates((n) => n === 1 ? in_progress() : created(90 + n), async (sent) => {
			await request_once('rcy288|A', {body: {action: 'rcy288_create', dd_api: 'dd_core_api', source: {section_tipo: 'A'}}})
			await request_once('rcy288|B', {body: {action: 'rcy288_create', dd_api: 'dd_core_api', source: {section_tipo: 'B'}}})
			assert.notStrictEqual(sent[1].idempotency_key, sent[0].idempotency_key)
			assert.strictEqual(sent[1].source.section_tipo, 'B')
			assert.isTrue(has_create_hold('rcy288|A'), 'A stays held')
		})
	})

	it('a hold the probe CANNOT settle (a restarted ledger) is said once and RELEASED by itself: the next New creates', async function() {
		await with_creates((n) => n === 1 ? in_progress() : created(500 + n), async (sent, probes) => {
			await request_once('rcy288|pin', {body})
			await settle_pending('rcy288|pin')
			assert.lengthOf(probes, 1)
			assert.isFalse(has_create_hold('rcy288|pin'), 'released: nothing can resolve it any more')
			assert.lengthOf(said_unknown(), 1, 'reload and check, said once, with no click')

			const next = await request_once('rcy288|pin', {body})
			assert.lengthOf(sent, 2, 'the next gesture is sent')
			assert.notStrictEqual(sent[1].idempotency_key, sent[0].idempotency_key, 'a NEW operation')
			assert.strictEqual(next.data, 502)
		}, () => replay_unavailable())
	})

	it('a gesture that waited on a probe the ledger cannot answer is told reload-and-check (nothing sent), then the door is free', async function() {
		let release_probe = null
		const gate = new Promise((resolve) => { release_probe = resolve })
		await with_creates((n) => n === 1 ? in_progress() : created(700 + n), async (sent) => {
			await request_once('rcy288|pin2', {body})
			const gesture = request_once('rcy288|pin2', {body})
			release_probe()
			const told = await gesture
			assert.isTrue(told.held_unknown_outcome === true && told.ok === false)
			assert.lengthOf(sent, 1, 'nothing sent for it')
			assert.isFalse(has_create_hold('rcy288|pin2'))
			const next = await request_once('rcy288|pin2', {body})
			assert.strictEqual(next.data, 702)
		}, () => gate.then(() => replay_unavailable()))
	})

	it('a FAILURE the ledger answered for the earlier attempt settles it as "created nothing"', async function() {
		const stored_failure = () => envelope(400, {ok: false, request_id: 'rq-288-sf', ledger_generation: GENERATION, idempotent_replay: true, error: {code: 'request.invalid', message: 'invalid', retryable: false}})
		await with_creates((n) => n === 1 ? in_progress() : created(800 + n), async (sent, probes) => {
			await request_once('rcy288|sf', {body})
			await settle_pending('rcy288|sf')
			assert.lengthOf(probes, 1, 'asked once, not again every minute')
			assert.isFalse(has_create_hold('rcy288|sf'))
			assert.lengthOf(said_none(), 1)
		}, () => stored_failure())
	})

	it('the door\'s own refresh (on_settled) runs when the settle finds the record — not when the operator\'s gesture got it, nor for nothing created', async function() {
		const refreshed = []
		await with_creates((n) => n === 1 ? in_progress() : created(900 + n), async () => {
			await request_once('rcy288|ref', {body, on_settled: (r) => refreshed.push(r.data)})
			await settle_pending('rcy288|ref')
			await new Promise((resolve) => setTimeout(resolve, 0))
			assert.deepEqual(refreshed, [77], 'the field/tree shows the record the notice names')
		}, () => earlier(77))
		refreshed.length = 0
		await with_creates((n) => n === 1 ? in_progress() : created(900 + n), async () => {
			await request_once('rcy288|ref2', {body, on_settled: () => refreshed.push('x')})
			await settle_pending('rcy288|ref2')
			await new Promise((resolve) => setTimeout(resolve, 0))
			assert.deepEqual(refreshed, [], 'nothing created: nothing to show')
		}, () => abandoned())
	})

	it('a REAL door: section New after a lost answer is settled by itself — the next New creates a NEW record', async function() {
		const section = await get_instance({model: 'section', tipo: 'test3', section_tipo: 'test3', mode: 'list', lang: page_globals.dedalo_data_lang, id_variant: 'rcy288_' + Date.now()})
		await with_creates((n) => n === 1 ? in_progress() : created(4242 + n), async (sent, probes) => {
			const first = await section.create_section()
			assert.isNull(first)
			const door_key = 'section.create|test3'
			if (settle_pending(door_key)) await settle_pending(door_key)
			assert.lengthOf(probes, 1, 'probed by itself')
			assert.isFalse(has_create_hold(door_key))
			const second = await section.create_section()
			assert.lengthOf(sent, 2)
			assert.notStrictEqual(sent[1].idempotency_key, sent[0].idempotency_key, 'the deliberate second New is a new operation')
			assert.strictEqual(second, 4244)
		}, () => earlier(4242)).finally(() => section.destroy(true, true, true).catch(() => {}))
	})

	it('a REAL door CONTROL: section New while the settle cannot settle yet replays the first — never a second blank record', async function() {
		const section = await get_instance({model: 'section', tipo: 'test3', section_tipo: 'test3', mode: 'list', lang: page_globals.dedalo_data_lang, id_variant: 'rcy288c_' + Date.now()})
		await with_creates((n) => n === 1 ? in_progress() : earlier(4242), async (sent) => {
			const first = await section.create_section()
			assert.isNull(first)
			const door_key = 'section.create|test3'
			if (settle_pending(door_key)) await settle_pending(door_key)
			const second = await section.create_section({show_earlier: true}) // as its New button does
			assert.strictEqual(second, 4242)
			assert.lengthOf(sent, 2)
			assert.strictEqual(sent[1].idempotency_key, sent[0].idempotency_key, 'the second New replays the first')
		}).finally(() => section.destroy(true, true, true).catch(() => {}))
	})

	// RCZ-205: a replay refused BEFORE the ledger (the session expired, the body too
	// large) settles nothing; its answer was kept as the hold's, and given back to every
	// later click with nothing sent.
	it('a gesture replay refused before the ledger is asked again by the next gesture, under the same key', async function() {
		const answers = [in_progress, refusal('request.too_large'), refusal('request.too_large'), () => earlier(77)]
		await with_creates((n) => answers[n - 1](), async (sent) => {
			await request_once('rcz205|again', {body})
			await settle_pending('rcz205|again')
			for (const turn of [2, 3]) {
				const refused = await request_once('rcz205|again', {body})
				assert.strictEqual(refused.error.code, 'request.too_large')
				assert.lengthOf(sent, turn, 'each gesture sends its replay')
				assert.isTrue(has_create_hold('rcz205|again'), 'the outcome is still unknown')
			}
			const settled = await request_once('rcz205|again', {body})
			assert.lengthOf(sent, 4)
			assert.lengthOf([...new Set(sent.map((call) => call.idempotency_key))], 1, 'always the one operation')
			assert.strictEqual(settled.data, 77)
			assert.isDefined(settled.earlier_creation)
			assert.isFalse(has_create_hold('rcz205|again'))
		})
	})

	it('after a replay refused before the ledger the automatic settle goes on, with no further click', async function() {
		assert.isBelow(SETTLE_DELAYS_MS[0], 6000, 'the wait below covers the re-ask')
		await with_creates((n) => n === 1 ? in_progress() : refusal('request.too_large')(), async (sent, probes) => {
			await request_once('rcz205|settle', {body})
			await settle_pending('rcz205|settle')
			await request_once('rcz205|settle', {body})
			const asked = probes.length
			const deadline = Date.now() + 8000
			while (has_create_hold('rcz205|settle') && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			assert.strictEqual(probes.length, asked + 1, 'asked again by itself')
			assert.lengthOf(said_settled(), 1, 'and the operator is told what it found')
			assert.lengthOf(sent, 2)
		}, (n) => n === 1 ? in_progress() : earlier(78))
	})

	// RCZ-240: a hold exists only AFTER a failure; a second click on a door still waiting
	// for its answer was a second creation under a key of its own.
	it('a second gesture while the first is on the wire creates nothing: one call, one hold', async function() {
		let answer = null
		const gate = new Promise((resolve) => { answer = resolve })
		await with_creates((n) => n === 1 ? gate : created(500 + n), async (sent) => {
			const both = [request_once('rcz240|twice', {body}), request_once('rcz240|twice', {body})]
			const other = request_once('rcz240|other', {body})
			answer(created(501))
			const [first, second] = await Promise.all(both)
			await other
			assert.lengthOf(sent, 2, 'one creation per door')
			assert.strictEqual(first.data, 501)
			assert.isUndefined(first.earlier_creation, 'the first gesture created it')
			assert.strictEqual(second.data, 501)
			assert.isTrue(second.earlier_creation.in_flight, 'the second is given the first one\'s record, and told so')
			assert.lengthOf(said_earlier(), 0, 'a double click is no lost answer: nothing said')

			const next = await request_once('rcz240|twice', {body})
			assert.strictEqual(next.data, 503, 'answered: the next gesture is a new creation')
		})
	})

	for (const model of ['component_portal', 'component_select']) {
		it(`a REAL door: a double click on the ${model} '+' creates and opens ONE record`, async function() {
			const element = elements.find((el) => el.model===model)
			const instance = await get_instance({...element, id_variant: 'rcz240_' + Date.now(), mode: 'edit'})
			await instance.build(true)
			instance.data.entries = model==='component_select' ? [{section_tipo: 'dd64', section_id: '1'}] : []
			const original_fetch = window.fetch
			const sent = []
			const refreshes = []
			window.fetch = async (url, init) => {
				let request = null
				try { request = JSON.parse(init?.body ?? 'null') } catch (_e) { request = null }
				if (request?.action!=='save') return original_fetch(url, init)
				sent.push(request)
				await new Promise((resolve) => setTimeout(resolve, 100))
				return created({created_section_id: 600 + sent.length, context: [], data: []})
			}
			instance.refresh = async (options) => { refreshes.push(options); return true }
			try {
				const opened = await Promise.all([instance.add_new_element('test3'), instance.add_new_element('test3')])
				const actions = sent.map((request) => request.data.changed_data[0].action)
				// RDA-891: the select too, the server replaces the held link in the same save
				assert.deepEqual(actions, ['add_new_element'], 'one creation')
				assert.deepEqual(opened, [true, false], 'the first click opens the record, the second leaves it to it')
				assert.lengthOf(refreshes, 1)
			} finally {
				window.fetch = original_fetch
				clear_create_holds()
				await instance.destroy(true, true, true)
			}
		})
	}

	// RCZ-288: a tool's import went out unkeyed and its button re-armed on a lost answer:
	// the second click ran the import again, every record twice.
	const tool_at = async (name, props) => {
		const module = await import(`../../../tools/${name}/js/${name}.js`)
		const tool = new module[name]()
		return Object.assign(tool, {model: name, tipo: 'test3', section_tipo: 'test3', section_id: 1, mode: 'edit', lang: page_globals.dedalo_data_lang}, props)
	}
	const run_caller = {tipo: 'test3', section_tipo: 'test3', section_id: 1}
	const run_files = [{name: 'a b.mrc', tmp_name: 'a_b.mrc', key_dir: 'zz', extension: 'mrc'}]
	const run_doors = {
		tool_import_dedalo_csv	: {run: (tool, on_settled) => tool.import_files([{file: 'a-test3.csv', section_tipo: 'test3', ar_columns_map: []}], on_settled)},
		tool_import_files		: {props: {caller: run_caller, files_data: run_files, tool_config: {}}, run: (tool, on_settled) => tool.import_files({components_temp_data: [], on_settled})},
		tool_import_rdf			: {props: {caller: run_caller}, run: (tool, on_settled) => tool.get_rdf_data('test3', ['https://example.org/zz'], 'lg-spa', on_settled)}
	}
	const said_run = () => said('earlier_run_confirmed', /Nothing was started again/)
	const lost_run = (extra) => () => envelope(200, {ok: true, request_id: 'rq-run', ledger_generation: GENERATION, idempotent_replay: true, data: true, ...extra})

	for (const [name, door] of Object.entries(run_doors)) {
		it(`a REAL run: ${name} — two clicks, a lost answer: ONE import, its answer handed to the panel`, async function() {
			const tool = await tool_at(name, door.props)
			const shown = []
			await with_creates(() => in_progress(), async (sent) => {
				const both = await Promise.all([door.run(tool, (r) => shown.push(r)), door.run(tool, (r) => shown.push(r))])
				assert.isTrue(both.every((r) => r.ok===false), 'the answer is lost')
				assert.isNotEmpty(sent[0].idempotency_key, 'the import can be asked about')
				for (let i = 0; i < 100 && shown.length<1; i++) await new Promise((resolve) => setTimeout(resolve, 20))
				assert.lengthOf([...new Set(sent.map((call) => call.idempotency_key))], 1, 'one import')
				assert.lengthOf(shown, 1, 'handed over once')
				assert.strictEqual(shown[0].job_id, 'job-288')
				assert.lengthOf(said_run(), 1)
				assert.lengthOf(said_settled(), 0, 'a run is not "a record"')
			}, lost_run({job_id: 'job-288'}))
		})
	}

	it('a run the server REFUSED, its answer lost: the panel is given the refusal, not "nothing reached the server"', async function() {
		const tool = await tool_at('tool_import_rdf', run_doors.tool_import_rdf.props)
		const shown = []
		await with_creates(() => in_progress(), async () => {
			await run_doors.tool_import_rdf.run(tool, (r) => shown.push(r))
			for (let i = 0; i < 100 && shown.length<1; i++) await new Promise((resolve) => setTimeout(resolve, 20))
			assert.strictEqual(shown[0]?.error?.code, 'request.invalid')
			assert.lengthOf(said_none(), 0)
		}, () => envelope(400, {ok: false, request_id: 'rq-run-f', ledger_generation: GENERATION, idempotent_replay: true, error: {code: 'request.invalid', message: 'invalid', retryable: false}}))
	})

	for (const name of ['tool_import_marc21', 'tool_import_zotero']) {
		it(`a REAL panel: ${name} — a lost answer leaves the form usable, then shows the run's own outcome`, async function() {
			const tool = await tool_at(name, {
				caller				: run_caller,
				files_data			: run_files,
				tool_config			: {import_mode: 'section'},
				get_tool_label		: () => null, // no registered labels: the panel's own words
				service_upload		: {render: async () => document.createElement('div')},
				service_tmp_section	: {render: async () => document.createElement('div'), get_components_data: () => []}
			})
			const content_data = await tool.edit({render_level: 'content'})
			tool.node = document.createElement('div')
			tool.node.appendChild(content_data)
			tool.node.content_data = content_data
			const message = () => [...tool.node.querySelectorAll(':scope > .msg_container')]
			let confirm_run = null
			const gate = new Promise((resolve) => { confirm_run = resolve })
			await with_creates(() => in_progress(), async (sent) => {
				content_data.querySelector('.processing_import').click()
				for (let i = 0; i < 100 && message().length<1; i++) await new Promise((resolve) => setTimeout(resolve, 20))
				assert.lengthOf(message(), 1, 'the failure is shown')
				const failed_text = message()[0].firstChild.textContent
				assert.isFalse(content_data.classList.contains('loading'), 'not locked: the outcome is open')
				confirm_run()
				for (let i = 0; i < 100 && !content_data.classList.contains('loading'); i++) await new Promise((resolve) => setTimeout(resolve, 20))
				assert.isTrue(content_data.classList.contains('loading'), 'done: the form is closed')
				assert.lengthOf(message(), 1, 'one outcome')
				assert.notStrictEqual(message()[0].firstChild.textContent, failed_text, 'the run\'s own')
				assert.lengthOf([...new Set(sent.map((call) => call.idempotency_key))], 1)
			}, () => gate.then(() => lost_run({data: {summary: 'zz'}})()))
		})
	}

	it('a REAL run: the posterframe tool\'s identifying image is created once', async function() {
		const tool = await tool_at('tool_posterframe', {main_element: run_caller, node: document.createElement('div')})
		const original_confirm = window.confirm
		window.confirm = () => true
		try {
			const item = {section_tipo: 'test3', section_id: 1, component_portal: 'test80', component_image: 'test99'}
			await with_creates((n) => n===1 ? in_progress() : created(1), async (sent) => {
				await Promise.all([tool.create_identifying_image(item, 2.5), tool.create_identifying_image(item, 2.5)])
				await tool.create_identifying_image(item, 2.5)
				assert.lengthOf([...new Set(sent.map((call) => call.idempotency_key))], 1, 'three clicks, one image')
				await tool.create_identifying_image(item, 4)
				assert.strictEqual(new Set(sent.map((call) => call.idempotency_key)).size, 2, 'another frame is another image')
			})
		} finally {
			window.confirm = original_confirm
		}
	})

	// RCZ-206: the id a section hands its caller is a record THIS call created. A tool that
	// writes into it wrote its own data into the earlier attempt's record.
	it('create_section / duplicate_section never hand an earlier attempt\'s record to a caller that did not ask to show it', async function() {
		const section = await get_instance({model: 'section', tipo: 'test3', section_tipo: 'test3', mode: 'list', lang: page_globals.dedalo_data_lang, id_variant: 'rcz206_' + Date.now()})
		const {tool_identify} = await import('../../../tools/tool_identify/js/tool_identify.js')
		const tool = new tool_identify()
		Object.assign(tool, {lang: page_globals.dedalo_data_lang, ar_instances: []})
		const doors = {
			create_section		: (options) => section.create_section(options),
			duplicate_section	: (options) => section.duplicate_section(5, options),
			create_type_record	: () => tool.create_type_record('test3')
		}
		const original_fetch = window.fetch
		try {
			for (const [name, door] of Object.entries(doors)) {
				for (const show_earlier of name==='create_type_record' ? [false] : [false, true]) {
					let sends = 0
					window.fetch = async (url, init) => {
						let request = null
						try { request = JSON.parse(init?.body ?? 'null') } catch (_e) { request = null }
						if (!['create', 'duplicate'].includes(request?.action)) return original_fetch(url, init)
						if (request.idempotency_probe===true) return in_progress()
						sends++
						return sends===1 ? in_progress() : sends===2 ? earlier(4242) : created(4243)
					}
					assert.isNull(await door({show_earlier}), name)
					assert.strictEqual(await door({show_earlier}), show_earlier ? 4242 : null, `${name}: the earlier attempt's record`)
					assert.strictEqual(await door({show_earlier}), 4243, `${name}: the repeat creates`)
					clear_create_holds()
				}
			}
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
			await Promise.all(tool.ar_instances.map((el) => el.destroy(true, true, true)))
			await section.destroy(true, true, true)
		}
	})

	// RCZ-241: the search panel's own scratch preset. The server runs the creation and its
	// answer is lost; the server's own ledger then says what became of it.
	it('a REAL door: the search panel keeps saving after the answer of its preset\'s creation was lost', async function() {
		const {get_editing_preset_json_filter, save_temp_preset} = await import('../../../core/search/js/search_user_presets.js')
		const scope = 'zzrcz241_' + Date.now()
		const panel = (filter) => ({
			model						: 'search',
			tipo						: 'test3',
			section_tipo				: scope,
			target_section_tipo			: [scope],
			lang						: page_globals.dedalo_data_lang,
			parse_dom_to_json_filter	: () => ({filter})
		})
		const original_fetch = window.fetch
		const creates = []
		const typed = {'$and': [{q: 'typed later', path: []}]}
		window.fetch = async (url, init) => {
			let request = null
			try { request = JSON.parse(init?.body ?? 'null') } catch (_e) { request = null }
			const response = await original_fetch(url, init)
			if (request?.action!=='create' || request.idempotency_probe===true) return response
			creates.push(request)
			const answer = await response.json()
			assert.isTrue(answer.ok, 'the server did create it')
			return envelope(504, {ok: false, request_id: 'lost', ledger_generation: answer.ledger_generation, error: {code: 'idempotency.in_progress', message: 'lost', retryable: false}})
		}
		let record = null
		try {
			const first = panel({'$and': []})
			await get_editing_preset_json_filter(first)
			const deadline = Date.now() + 8000
			while (!first.component_json_data.section_id && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 50))
			}
			record = first.component_json_data.section_id
			assert.isOk(record, 'the panel holds the record the settle found')

			first.parse_dom_to_json_filter = () => ({filter: typed})
			assert.isTrue((await save_temp_preset(first)).ok, 'the next change is saved')
			assert.lengthOf(creates, 1, 'one record')

			const reopened = panel(null)
			const restored = await get_editing_preset_json_filter(reopened)
			assert.strictEqual(String(reopened.component_json_data.section_id), String(record), 'the next page load finds the same record')
			assert.strictEqual((restored.value ?? restored)['$and'][0].q, 'typed later')
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
			if (record) {
				await data_manager.request({body: {action: 'delete', source: {action: 'delete', section_tipo: 'dd655', section_id: record, delete_mode: 'delete_record'}}})
			}
		}
	})
})



// @license-end
