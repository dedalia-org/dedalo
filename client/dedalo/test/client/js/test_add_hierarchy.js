// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, afterEach, assert */
/*eslint no-undef: "error"*/

/**
* TEST_ADD_HIERARCHY
* The Maintenance › add_hierarchy widget and its import block
* (widgets/add_hierarchy/js/render_hierarchies_import.js — extracted from the
* retired browser install wizard, WC-2026-10-12-install-surface-removed).
*
* Outcomes pinned:
*   - one checkbox per importable hierarchy, grouped by typology; an installed
*     TLD carries the `installed` chip and is not ticked;
*   - the filter count follows the input, the no-match note appears;
*   - ticking a row pre-ticks the thesauri it declares (never a lock);
*   - the import body is the widget's own widget_request — never dd_utils_api;
*   - a ticked installed TLD is RE-IMPORTED (reset_hierarchies) only after the
*     acknowledged warning; cancel sends nothing; the backup waiver is opt-in
*     (waive_backup:true only when ticked);
*   - the block refuses to render without its endpoints;
*   - the spinner is VISIBLE (animated) while a request is pending: its CSS
*     moved with the block (add_hierarchy.less), not left behind in the wizard.
*
* Backend-free: a fake `value`, data_manager.request / confirm / alert replaced
* on their shared objects and restored after each case.
*/

import {add_hierarchy} from '../../../core/area_maintenance/widgets/add_hierarchy/js/add_hierarchy.js'
import {render_hierarchies_import_block} from '../../../core/area_maintenance/widgets/add_hierarchy/js/render_hierarchies_import.js'
import {ApiError} from '../../../core/common/js/api_error.js'
import {data_manager} from '../../../core/common/js/data_manager.js'



// DOM container
	const container = document.getElementById('content');

// fixtures (fresh per case). Deliberately NOT A→Z: the block renders the server's
// order (hierarchyChoiceView) and must never re-sort it.
	const build_value = () => {
		return {
			hierarchies : [
				{label : 'Spain',		tld : 'es',			typology : 2, has_data : true},
				{label : 'France',		tld : 'fr',			typology : 2, has_data : true},
				{label : 'Material',	tld : 'material',	typology : 5, has_data : false, dependencies : []},
				{label : 'Technique',	tld : 'technique',	typology : 5, has_data : true,
					dependencies : [{tld : 'material', mandatory : true}]},
				{label : 'Template',	tld : 'zzmodel',	typology : 5, type : 'model'}
			],
			installed_hierarchies		: [{tld : 'ES'}],
			hierarchy_files_dir_path	: '/srv/dedalo/install/import/hierarchy',
			hierarchy_typologies		: [
				{label : 'Toponymy',	typology : 2},
				{label : 'Thesaurus',	typology : 5}
			]
		}
	}

	const WIDGET_SOURCE = (action) => {
		return {type : 'widget', model : 'add_hierarchy', action : action}
	}

	// render the REAL widget content inside the scope its stylesheet targets
	// (every add_hierarchy.less rule lives under .wrapper_widget.add_hierarchy)
	const mount_widget = async (value=build_value()) => {
		const self = new add_hierarchy()
		self.id				= 'test_add_hierarchy'
		self.value			= value
		self.events_tokens	= []
		const content_data = await self.list({ render_level : 'content' })
		const host = document.createElement('div')
		host.className = 'wrapper_widget add_hierarchy'
		host.appendChild(content_data)
		container.appendChild(host)
		return host
	}

	const row_of = (root, tld) => {
		const labels = [...root.querySelectorAll('.hierarchy_label')]
		const label = labels.find(el => el.textContent.includes('[' + tld + ']'))
		return label ? label.closest('li') : null
	}
	const checkbox_of = (root, tld) => row_of(root, tld).querySelector('.hierarchy_checkbox')
	const tick = (root, tld, checked=true) => {
		const checkbox = checkbox_of(root, tld)
		checkbox.checked = checked
		checkbox.dispatchEvent(new Event('change'))
	}
	const type_filter = (root, text) => {
		const input = root.querySelector('.hierarchy_filter_input')
		input.value = text
		input.dispatchEvent(new Event('input'))
	}
	const press = (node) => node.click()
	const tick_once = () => new Promise(resolve => setTimeout(resolve, 0))



describe('ADD_HIERARCHY WIDGET', function() {

	this.timeout(10000);

	// shared-object seams, restored after every case
	const native_request	= data_manager.request
	const native_confirm	= window.confirm
	const native_alert		= window.alert
	let captured			= []
	let hosts				= []

	before(function() {
		window.confirm	= () => true
		window.alert	= () => {}
	})
	afterEach(function() {
		data_manager.request = native_request
		captured = []
		for (const host of hosts) host.remove()
		hosts = []
	})
	after(function() {
		data_manager.request	= native_request
		window.confirm			= native_confirm
		window.alert			= native_alert
	})

	const fake_request = (answer) => {
		data_manager.request = async function(options) {
			captured.push(options.body)
			return answer
		}
	}


	it('names the hierarchies the profile of root may write, and says nothing when there is no list (RDA-929)', async function() {

		for (const nothing of [undefined, null, {profile : {section_tipo : 'dd234', section_id : 2, label : 'User'}, users : 3, hierarchies : []}]) {
			const host = await mount_widget({...build_value(), root_profile_grants : nothing})
			hosts.push(host)
			assert.isNull(host.querySelector('.root_profile_grants'), 'not read, or nothing given: no block')
		}

		const host = await mount_widget({
			...build_value(),
			root_profile_grants : {
				profile		: {section_tipo : 'dd234', section_id : 2, label : '<b>U$&r</b>'},
				users		: 7,
				hierarchies	: [
					{tld : 'es', label : 'Spain', section_tipos : ['es1', 'es2']},
					{tld : 'fr', label : null, section_tipos : ['fr1']}
				]
			}
		})
		hosts.push(host)
		const node = host.querySelector('.root_profile_grants')
		const text = node.querySelector('.dd_note').textContent
		assert.include(text, '<b>U$&r</b>', 'the stored name, as text')
		assert.include(text, '7')
		assert.notInclude(text, '${', 'both facts are filled in')
		const rows = [...node.querySelectorAll('li')].map(el => el.textContent)
		assert.deepEqual(rows, ['Spain [es]: es1, es2', 'fr [fr]: fr1'])

		const native_open = window.open
		const opened = []
		window.open = (url) => { opened.push(String(url)); return null }
		try {
			node.querySelector('.button_open_profile').click()
		} finally {
			window.open = native_open
		}
		assert.include(opened[0], 'tipo=dd234')
		assert.include(opened[0], 'id=2')
	})



	it('renders one checkbox per importable hierarchy, grouped by typology; installed rows are marked, not ticked', async function() {

		const host = await mount_widget()
		hosts.push(host)

		// the model entry is a template, never offered
		assert.strictEqual(host.querySelectorAll('.hierarchy_checkbox').length, 4, 'four importable rows (model skipped)')
		assert.strictEqual(row_of(host, 'zzmodel'), null, 'no row for a model entry')

		// typology groups in the SERVER's order, each holding its own hierarchies
		const headings = [...host.querySelectorAll('.typology_label')].map(el => el.textContent)
		assert.deepEqual(headings, ['Toponymy', 'Thesaurus'], 'typology headings in the order handed')
		const groups = [...host.querySelectorAll('.hierarchy_ul')]
		assert.strictEqual(groups.length, 2)
		assert.ok(groups[0].contains(row_of(host, 'es')), 'es under Toponymy')
		assert.ok(groups[1].contains(row_of(host, 'technique')), 'technique under Thesaurus')

		// rows in the SERVER's order too — never re-sorted by the client
		const tlds = [...host.querySelectorAll('.hierarchy_checkbox')].map(el => el.closest('li').querySelector('.hierarchy_label').textContent.match(/\[(\w+)\]/)[1])
		assert.deepEqual(tlds, ['es', 'fr', 'material', 'technique'], 'rows in the order handed')

		// installed chip on the installed TLD only; nothing ticked on open
		assert.ok(row_of(host, 'es').querySelector('.installed_hierarchy'), 'es carries the installed chip')
		assert.strictEqual(row_of(host, 'fr').querySelector('.installed_hierarchy'), null, 'fr does not')
		assert.strictEqual(host.querySelectorAll('.hierarchy_checkbox:checked').length, 0, 'nothing pre-ticked')

		// an empty-by-design thesaurus is labelled as such
		assert.ok(row_of(host, 'material').querySelector('.empty_hierarchy'), 'material carries the empty chip')

		// the source directory path is shown (it used to be lost behind the label)
		assert.include(host.querySelector('.source_files').textContent, '/srv/dedalo/install/import/hierarchy')
	})


	it('the filter count follows the input and the no-match note appears', async function() {

		const host = await mount_widget()
		hosts.push(host)

		const count		= host.querySelector('.hierarchy_filter_count')
		const no_matches	= host.querySelector('.hierarchy_no_matches')

		assert.strictEqual(count.textContent, '4', 'seeded with the total')
		assert.isTrue(no_matches.hidden, 'no note while everything matches')

		type_filter(host, 'fra')
		assert.strictEqual(count.textContent, '1 / 4')
		assert.isFalse(row_of(host, 'fr').hidden, 'France visible')
		assert.isTrue(row_of(host, 'es').hidden, 'Spain hidden')
		assert.isTrue(host.querySelectorAll('.hierarchy_ul')[1].hidden, 'the emptied Thesaurus group is hidden')
		assert.isTrue(no_matches.hidden)

		type_filter(host, 'no such hierarchy')
		assert.strictEqual(count.textContent, '0 / 4')
		assert.isFalse(no_matches.hidden, 'the no-match note appears')

		type_filter(host, '')
		assert.strictEqual(count.textContent, '4')
		assert.isTrue(no_matches.hidden)
	})


	it('ticking a row pre-ticks the thesauri it declares, and unticking one shows the recommendation warning', async function() {

		const host = await mount_widget()
		hosts.push(host)

		tick(host, 'technique')
		assert.isTrue(checkbox_of(host, 'material').checked, 'the declared thesaurus is pre-ticked')
		assert.include(row_of(host, 'material').querySelector('.recommended_hierarchy').textContent, 'technique', 'marked as recommended by technique')

		// never a lock: the operator may untick it, and is told it can be installed later
		tick(host, 'material', false)
		assert.isFalse(checkbox_of(host, 'material').checked, 'still editable')
		assert.isFalse(row_of(host, 'material').querySelector('.recommended_declined').hidden, 'the declined warning shows')
	})


	it('an INSTALLED declared thesaurus is not pre-ticked, so ticking a new one re-imports nothing (RCY-324)', async function() {

		const value = build_value()
		value.installed_hierarchies.push({tld : 'material'})
		const host = await mount_widget(value)
		hosts.push(host)
		fake_request({ok : true, data : true, msg : 'imported', errors : []})

		tick(host, 'technique')
		assert.isFalse(checkbox_of(host, 'material').checked, 'the installed dependency stays as it is')
		assert.isTrue(row_of(host, 'material').querySelector('.recommended_declined').hidden, 'no "not installed" warning on an installed row')

		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()
		assert.isNull(reimport_dialog(), 'no re-import warning: nothing installed was ticked')
		assert.strictEqual(captured.length, 1, 'one request: the new thesaurus only')
		assert.deepEqual(captured[0].source, WIDGET_SOURCE('install_hierarchies'))
		assert.deepEqual(captured[0].options, {hierarchies : ['technique']})
	})


	it('import posts the ticked TLDs to the widget action — never to dd_utils_api', async function() {

		const host = await mount_widget()
		hosts.push(host)
		fake_request({ok : true, data : true, msg : 'imported', errors : []})

		tick(host, 'fr')
		tick(host, 'technique') // + material, through its declaration
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		assert.strictEqual(captured.length, 1, 'one request')
		assert.deepEqual(captured[0], {
			dd_api			: 'dd_area_maintenance_api',
			action			: 'widget_request',
			prevent_lock	: true,
			source			: WIDGET_SOURCE('install_hierarchies'),
			options			: {hierarchies : ['fr', 'technique', 'material']}
		})
		for (const body of captured) {
			assert.notInclude(JSON.stringify(body), 'dd_utils_api', 'no request reaches the retired install surface')
		}

		// outcome rendered as text; the import button leaves on success
		const status = host.querySelector('.msg')
		assert.isTrue(status.classList.contains('ok'))
		assert.strictEqual(status.textContent, 'imported')
		assert.strictEqual(host.querySelector('.import_hierarchies_button'), null)
		assert.ok(host.querySelector('.body_response .button_refresh'), 'the widget offers a reload')
	})


	it('an ok import WITH review warnings shows the warning status, one line each, and still succeeds', async function() {

		const host = await mount_widget()
		hosts.push(host)
		const warning = 'fr: hierarchy45: fr1 holds several records without a parent — the root is ambiguous; fr1/1 was linked as the root (imported thesauri keep their root term at section_id 1). Review the hierarchy.'
		fake_request({ok : true, data : true, msg : 'imported', errors : [], warnings : [warning]})

		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		const status = host.querySelector('.msg')
		assert.isTrue(status.classList.contains('warning'), 'warning status')
		assert.isFalse(status.classList.contains('ok'))
		assert.isFalse(status.classList.contains('error'))
		const lines = [...status.querySelectorAll('.hierarchy_import_warning')].map(node => node.textContent)
		assert.deepEqual(lines, [warning], 'one line per warning')
		assert.include(status.textContent, 'imported')
		// a success all the same: the button leaves, the reload is offered
		assert.strictEqual(host.querySelector('.import_hierarchies_button'), null)
		assert.ok(host.querySelector('.body_response .button_refresh'), 'the widget offers a reload')
	})


	it('a failed import shows the first per-item error and keeps the button', async function() {

		const host = await mount_widget()
		hosts.push(host)
		fake_request({ok : true, data : false, errors : ['fr: data file missing']})

		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		const status = host.querySelector('.msg')
		assert.isTrue(status.classList.contains('error'))
		assert.strictEqual(status.textContent, 'fr: data file missing')
		assert.ok(host.querySelector('.import_hierarchies_button'), 'the button stays for a retry')
	})


	// the re-import dialog is the app's ui.confirm <dd-modal>, found by its body class
	const reimport_dialog = () => {
		const body = document.querySelector('.reimport_warning')
		return body ? {
			body	: body,
			ack		: body.querySelector('.reimport_ack_checkbox'),
			waive	: body.querySelector('.reimport_waive_backup_checkbox'),
			accept	: body.parentNode.querySelector('[data-role="accept"]'),
			cancel	: body.parentNode.querySelector('[data-role="cancel"]')
		} : null
	}


	it('an installed hierarchy is RE-IMPORTED only after the acknowledgement, new ones imported as usual', async function() {

		const host = await mount_widget()
		hosts.push(host)
		fake_request({ok : true, data : true, msg : 'done', errors : []})

		tick(host, 'es')
		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		// the destructive dialog names the installed TLD only; accept locked until acknowledged
		const dialog = reimport_dialog()
		assert.ok(dialog, 'the re-import warning opens')
		assert.strictEqual(dialog.body.querySelector('.reimport_tlds').textContent, 'es')
		assert.ok(dialog.body.querySelector('.reimport_requirements').textContent, 'the preconditions are stated')
		assert.isFalse(dialog.waive.checked, 'the backup waiver is never pre-ticked')
		assert.isTrue(dialog.accept.disabled, 'accept is disabled before the acknowledgement')
		assert.strictEqual(captured.length, 0, 'nothing is sent while the dialog is open')

		dialog.ack.checked = true
		dialog.ack.dispatchEvent(new Event('change'))
		assert.isFalse(dialog.accept.disabled)
		dialog.accept.click()
		await tick_once()
		await tick_once()

		// re-import FIRST (a precondition refusal must leave nothing imported)
		assert.strictEqual(captured.length, 2)
		assert.deepEqual(captured[1].source, WIDGET_SOURCE('install_hierarchies'))
		assert.deepEqual(captured[1].options, {hierarchies : ['fr']})
		assert.deepEqual(captured[0], {
			dd_api			: 'dd_area_maintenance_api',
			action			: 'widget_request',
			prevent_lock	: true,
			source			: WIDGET_SOURCE('reset_hierarchies'),
			options			: {hierarchies : ['es']}
		})
		assert.strictEqual(host.querySelector('.import_hierarchies_button'), null)
	})


	it('the backup waiver, when ticked, rides the re-import as waive_backup:true', async function() {

		const host = await mount_widget()
		hosts.push(host)
		fake_request({ok : true, data : true, msg : 'done', errors : []})

		tick(host, 'es')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		const dialog = reimport_dialog()
		dialog.waive.checked = true
		dialog.ack.checked = true
		dialog.ack.dispatchEvent(new Event('change'))
		dialog.accept.click()
		await tick_once()
		await tick_once()

		assert.strictEqual(captured.length, 1)
		assert.deepEqual(captured[0].source, WIDGET_SOURCE('reset_hierarchies'))
		assert.deepEqual(captured[0].options, {waive_backup : true, hierarchies : ['es']})
	})


	it('a refused re-import imports nothing else', async function() {

		const host = await mount_widget()
		hosts.push(host)
		// the real refusal shape: an update.refused ApiError whose message is the reason
		fake_request({ok : false, error : new ApiError({
			code		: 'update.refused',
			label_key	: 'error_update_refused',
			message		: 'Newest database backup is about 693 hours old — make a fresh backup before updating'
		})})

		tick(host, 'es')
		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		const dialog = reimport_dialog()
		dialog.ack.checked = true
		dialog.ack.dispatchEvent(new Event('change'))
		dialog.accept.click()
		await tick_once()
		await tick_once()

		assert.strictEqual(captured.length, 1, 'only the re-import was sent')
		assert.deepEqual(captured[0].source, WIDGET_SOURCE('reset_hierarchies'))
		const status = host.querySelector('.msg')
		assert.isTrue(status.classList.contains('error'))
		assert.include(status.textContent, '693 hours old', 'the actionable reason is shown, not only the generic label')
		assert.ok(host.querySelector('.import_hierarchies_button'), 'the button stays for a retry')
	})


	it('a re-import with warnings keeps them when the plain import that follows answers (RDA-1068)', async function() {

		const host = await mount_widget()
		hosts.push(host)
		// a warning is not an error: the re-import succeeded, so the import follows it
		data_manager.request = async (options) => options.body.source.action==='reset_hierarchies'
			? {ok : true, data : true, msg : 'done', errors : [], warnings : ['zz review the parent of ES']}
			: {ok : true, data : true, msg : 'zz import done', errors : []}

		tick(host, 'es')
		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()
		const dialog = reimport_dialog()
		dialog.ack.checked = true
		dialog.ack.dispatchEvent(new Event('change'))
		dialog.accept.click()
		await tick_once()
		await tick_once()

		const said = host.querySelector('.hierarchy_import_warning')
		assert.include(document.body.textContent, 'zz import done', 'the import that follows did run')
		assert.include(said?.textContent, 'zz review the parent of ES')
	})


	it('Reload reads the value again: what was just imported shows as installed (RDA-1069)', async function() {

		const self = new add_hierarchy()
		Object.assign(self, {
			id : 'test_add_hierarchy_reload', model : 'add_hierarchy', type : 'widget', mode : 'list',
			value : build_value(), status : 'built', events_tokens : [], ar_instances : [], caller : null
		})
		const host = document.createElement('div')
		container.appendChild(host)
		hosts.push(host)
		host.appendChild(await self.render({render_level : 'full', render_mode : 'list'}))
		data_manager.request = async (options) => {
			if (options.body.action!=='get_widget_value') {
				return {ok : true, data : true, msg : 'done', errors : []}
			}
			const value = build_value()
			value.installed_hierarchies.push({tld : 'FR'})
			return {ok : true, data : value}
		}
		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()
		press(host.querySelector('.button_refresh'))
		for (let i = 0; i < 100 && !row_of(host, 'fr').querySelector('.installed_hierarchy'); i++) {
			await new Promise(resolve => setTimeout(resolve, 20))
		}
		assert.ok(row_of(host, 'fr').querySelector('.installed_hierarchy'), 'fr is installed now')
	})


	it('cancelling the re-import warning sends nothing', async function() {

		const host = await mount_widget()
		hosts.push(host)
		fake_request({ok : true, data : true})

		tick(host, 'es')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		reimport_dialog().cancel.click()
		await tick_once()

		assert.strictEqual(captured.length, 0)
		assert.strictEqual(reimport_dialog(), null, 'the dialog is gone')
		assert.ok(host.querySelector('.import_hierarchies_button'), 'the button stays')
	})


	it('the block refuses to render without its endpoints', function() {

		const request = {dd_api : 'dd_area_maintenance_api', action : 'widget_request', source : WIDGET_SOURCE('x')}
		const value = build_value()

		assert.throws(() => render_hierarchies_import_block({
			hierarchies : value.hierarchies, hierarchy_typologies : value.hierarchy_typologies, reset_request : request
		}), /import_request is required/)
		assert.throws(() => render_hierarchies_import_block({
			hierarchies : value.hierarchies, hierarchy_typologies : value.hierarchy_typologies, import_request : request
		}), /reset_request is required/)
	})


	it('the spinner is visible and animated while a request is pending', async function() {

		const host = await mount_widget()
		hosts.push(host)

		let release
		data_manager.request = function(options) {
			captured.push(options.body)
			return new Promise(resolve => { release = () => resolve({ok : true, data : true, msg : 'done', errors : []}) })
		}

		tick(host, 'fr')
		press(host.querySelector('.import_hierarchies_button'))
		await tick_once()

		const spinner = host.querySelector('.msg.loading .hierarchy_import_spinner')
		assert.ok(spinner, 'the spinner row is mounted in the status line')
		const style = getComputedStyle(spinner)
		assert.strictEqual(style.animationName, 'dd_spin', 'the ring names the kit keyframe')
		// The computed animation-name is the DECLARED name whether or not a matching
		// @keyframes rule exists: only a running CSSAnimation proves the kit's dd_spin
		// keyframe (widget_kit.less) resolved — Chrome creates none for an unknown name.
		assert.ok(
			spinner.getAnimations().some(animation => animation.animationName === 'dd_spin'),
			'the dd_spin keyframe resolves and runs'
		)
		assert.notStrictEqual(style.borderTopStyle, 'none', 'the ring is drawn')
		assert.isAbove(spinner.getBoundingClientRect().width, 0, 'the ring has a size')

		release()
		await tick_once()
		assert.strictEqual(host.querySelector('.hierarchy_import_spinner'), null, 'the spinner leaves when the request settles')
	})
})



// @license-end
