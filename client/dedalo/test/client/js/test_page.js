// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert, page_globals */
/*eslint no-undef: "error"*/


import {ApiError} from '../../../core/common/js/api_error.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {adopt_dedalo_notification} from '../../../core/common/js/utils/notifications.js'
import {render_debug_info_bar} from '../../../core/menu/js/view_default_edit_menu.js'
// page.js FIRST: render_page.js <-> page.js is a cycle whose entry must be page.js
import {takes_lock} from '../../../core/page/js/page.js'
import {render_notification_msg} from '../../../core/page/js/render_page.js'
import {select_accessible_name} from './a11y_surfaces.js'



/**
* PAGE TEST
* Builds and renders the page shell (the `page` instance with its menu) and
* asserts the rendered wrapper. Until 2026-09-02 this file was ONE `async
* describe` with no `it()`: Mocha never awaits a describe callback, so its
* awaits floated, the frame reported zero tests and the card was a PASS that
* could never go red (GATE-12). Registration happens synchronously here; the
* async work lives in `before`, where Mocha DOES await it.
*/
describe("PAGE TEST", function() {

	const container = document.getElementById('content')

	let page = null
	let node = null
	let data_lang_selector_flag

	before(async function() {
		// the menu's data-lang selector renders only when the installation exposes
		// it: force it on so its accessible name is gated on every suite DB
		data_lang_selector_flag = page_globals.dedalo_data_lang_selector
		page_globals.dedalo_data_lang_selector = true
		page = await get_instance({
			model	: 'page',
			menu	: true
		})
		await page.build(true)
		node = await page.render()
		container.appendChild(node)
	})

	after(function() {
		page_globals.dedalo_data_lang_selector = data_lang_selector_flag
	})

	it('builds a page instance with no page-level error', function() {
		assert.isObject(page, 'page instance')
		assert.equal(page.model, 'page')
		assert.isNull(page_globals.page_error, 'a page-level ApiError leaked into the shell build')
	})

	it('the debug bar never prints a missing build as "null" (campaign 3 C3-46)', function() {
		// a dev checkout's dedalo_build is null (WC-2026-08-23-build-provenance)
		const text = (info_data) => render_debug_info_bar({data : {info_data}})
			.querySelector('.dedalo_version').textContent
		// the bar falls back to the page's own build, which a release install has
		const page_build = page_globals.dedalo_build
		page_globals.dedalo_build = null
		const dev = text({dedalo_version : '7.0.0-dev', dedalo_build : null})
		page_globals.dedalo_build = page_build
		assert.equal(dev, 'Code v. 7.0.0-dev')
		assert.notInclude(dev, 'null')
		// CONTROL: a release's build date is shown
		assert.equal(
			text({dedalo_version : '7.0.0', dedalo_build : '2026-10-13T10:00:00+02:00'}),
			'Code v. 7.0.0 2026-10-13T10:00:00+02:00'
		)
	})

	it('every menu <select> has an accessible name (WCAG 4.1.2, axe select-name)', async function() {
		// the menu renders into the shell asynchronously
		let selects = []
		for (let i = 0; i < 100; i++) {
			selects = [...node.querySelectorAll('.menu select')]
			if (selects.some(s => s.name==='dedalo_data_lang')) break
			await new Promise(r => setTimeout(r, 50))
		}
		const names = selects.map(s => s.name)
		assert.include(names, 'dedalo_application_langs', 'the interface lang selector renders')
		assert.include(names, 'dedalo_data_lang', 'the data lang selector renders')
		for (const select of selects) {
			assert.notStrictEqual(select_accessible_name(select), '', `menu select '${select.name}' is unnamed`)
		}
		const by_name = (n) => select_accessible_name(selects.find(s => s.name===n))
		assert.notStrictEqual(
			by_name('dedalo_application_langs'),
			by_name('dedalo_data_lang'),
			'the two lang selectors are named apart'
		)
	})

	it('renders the wrapper into the content container', function() {
		assert.instanceOf(node, Element)
		assert.isTrue(node.classList.contains('wrapper'), 'div.wrapper is the page shell (render_page.edit)')
		assert.strictEqual(node.parentNode, container)
		assert.isTrue(node.childElementCount > 0, 'the wrapper holds content_data')
	})
})



// RCX-139 — the operator's banner: ONE wire shape {msg, class_name}, shown as TEXT.
describe('PAGE notification banner (RCX-139)', function() {

	const page_stub = () => ({ node: document.createElement('div'), last_dedalo_notification: null })

	it("shows the operator's message as text (never 'Unknown notification', never markup)", function() {
		const self = page_stub()
		const msg = 'Planned downtime at 18:00 <b>today</b>'
		const node = render_notification_msg(self, { msg, class_name: 'warning' })
		assert.ok(node, 'a banner is rendered')
		assert.strictEqual(node.textContent, msg)
		assert.isNull(node.querySelector('b'), 'markup is not parsed')
		assert.isTrue(node.classList.contains('warning'))
	})

	it('a REFUSED or failed lock answer leaves the banner alone; a success adopts it (RCY-295)', function() {
		const before	= page_globals.dedalo_notification
		const banner	= { msg: 'System shuts down in 5 minutes', class_name: 'warning' }
		const published	= []
		const token		= event_manager.subscribe('dedalo_notification', (data) => published.push(data))
		try {
			page_globals.dedalo_notification = banner
			// perm.denied on a read-only field's focus lock: resolves {ok:false, error}
			const refused = { ok: false, error: new ApiError({ code: 'perm.denied', message: 'denied' }) }
			assert.isFalse(adopt_dedalo_notification(refused))
			assert.strictEqual(page_globals.dedalo_notification, banner, 'the banner survives a refusal')
			assert.lengthOf(published, 0, 'nothing published: no "remove the banner" signal')
			// a transport failure (the per-navigation cleanup timing out) likewise
			assert.isFalse(adopt_dedalo_notification({ ok: false, error: new ApiError({ code: 'client.timeout', message: 't', source: 'transport' }) }))
			assert.strictEqual(page_globals.dedalo_notification, banner)
			// a success is the server's word: it may clear the banner
			assert.isTrue(adopt_dedalo_notification({ ok: true, data: true, dedalo_notification: false }))
			assert.isNull(page_globals.dedalo_notification)
			assert.deepEqual(published, [null])
		} finally {
			event_manager.unsubscribe(token)
			page_globals.dedalo_notification = before
		}
	})

	// RCY-295: a read-only field asks no focus lock — the server refuses it
	// perm.denied by design, and that refusal used to wipe the banner. Both lock
	// doors (activate_component and the heartbeat) ask takes_lock.
	it('takes_lock: an editable field locks; a read-only one (permissions < 2), the id badge and a non-edit view do not (RCY-295)', function() {
		const field = (extra) => ({ mode: 'edit', model: 'component_input_text', permissions: 2, ...extra })
		assert.isTrue(takes_lock(field()), 'editable: locks')
		assert.isTrue(takes_lock(field({ permissions: 3 })))
		assert.isFalse(takes_lock(field({ permissions: 1 })), 'read-only: no lock asked')
		assert.isFalse(takes_lock(field({ permissions: 0 })))
		assert.isTrue(takes_lock(field({ permissions: undefined })), 'unknown permissions: the server decides')
		assert.isFalse(takes_lock(field({ model: 'component_section_id' })), 'the id badge never locks')
		assert.isFalse(takes_lock(field({ mode: 'list' })), 'a list cell never locks')
	})

	it('a bare string or a msg-less object is no banner; false removes a shown one', function() {
		const self = page_stub()
		render_notification_msg(self, { msg: 'on', class_name: 'warning' })
		assert.ok(self.node.notification_container, 'shown')
		assert.isNull(render_notification_msg(self, 'Planned downtime'))
		assert.isNull(self.node.notification_container, 'a bare string clears it, never renders a placeholder')
		render_notification_msg(self, { msg: 'on', class_name: 'warning' })
		assert.isNull(render_notification_msg(self, { class_name: 'warning' }))
		assert.isNull(self.node.notification_container)
		render_notification_msg(self, { msg: 'on', class_name: 'warning' })
		render_notification_msg(self, false)
		assert.isNull(self.node.notification_container)
	})
})



// @license-end
