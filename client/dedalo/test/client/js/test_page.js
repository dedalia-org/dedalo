// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert, page_globals */
/*eslint no-undef: "error"*/


import {ApiError} from '../../../core/common/js/api_error.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {adopt_dedalo_notification} from '../../../core/common/js/utils/notifications.js'
import {render_debug_info_bar} from '../../../core/menu/js/view_default_edit_menu.js'
// page.js FIRST: render_page.js <-> page.js is a cycle whose entry must be page.js
import {begin_lock_activation, lock_activation_handler, lock_answer_is_current, on_lock_answer, page, takes_lock} from '../../../core/page/js/page.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {ui} from '../../../core/common/js/ui.js'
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



/**
* P2-28 — a stale lock answer never acts. The answer to a focus lock request lands after an
* idle tick and a worker round trip; by then the operator may be in another field. Each
* activation is a ticket (begin_lock_activation, opened by the page's activate_component
* subscriber lock_activation_handler): the next activation ends it — lock-taking or not —
* and an answer, or a release-poll answer, acts only while its ticket is current AND its
* component is still the active one, not destroyed.
* The page's side effects are counted on the real modules — the focus (document.activeElement),
* the <dd-modal> warnings, the requests data_manager is asked for (stubbed: nothing leaves),
* ui.component.deactivate / activate (stubbed: fake components have no node).
*/
describe('PAGE lock answer belongs to its activation (P2-28)', function() {

	const IN_USE = { ok: true, data: true, in_use: true, msg: 'held by someone else' }

	// run fn with the page's outward doors counted and a stub page, then put everything back
	// — the stub page's scope (its tickets, their polls) ends FIRST, even on a red assertion
	// options.lock_status: () => Promise — the get_lock_status answer (default: released)
	const with_doors = async (fn, options={}) => {
		const saved = {
			request		: data_manager.request,
			deactivate	: ui.component.deactivate,
			activate	: ui.component.activate,
			active		: page_globals.component_active,
			notification: page_globals.dedalo_notification,
			lock_flag	: window.DEDALO_LOCK_COMPONENTS
		}
		const calls = { requests: [], focus: [], deactivated: [], activated: [] }
		// only the lock doors' requests are counted (the frame's own page keeps talking)
		data_manager.request = async (request_options) => {
			const body = request_options?.body || {}
			if (['update_lock_components_state', 'get_lock_status'].includes(body.action) && body.options?.section_tipo==='test3') {
				calls.requests.push(body.action)
				if (body.options.action==='focus') {
					calls.focus.push(body.options.component_tipo)
				}
				if (body.action==='get_lock_status' && options.lock_status) {
					return options.lock_status()
				}
				return { ok: true, data: true, in_use: false }
			}
			return saved.request.call(data_manager, request_options)
		}
		ui.component.deactivate = async (component) => { calls.deactivated.push(component.id) }
		ui.component.activate = async (component) => { calls.activated.push(component.id) }
		const input = document.body.appendChild(document.createElement('input'))
		input.focus()
		const modals_before = document.querySelectorAll('dd-modal').length
		const self = page_stub()
		try {
			await fn({ self, calls, input, modals: () => document.querySelectorAll('dd-modal').length - modals_before })
		} finally {
			self.scope?.dispose()
			for (const modal of [...document.querySelectorAll('dd-modal')].slice(modals_before)) {
				modal.remove()
			}
			input.remove()
			data_manager.request		= saved.request
			ui.component.deactivate		= saved.deactivate
			ui.component.activate		= saved.activate
			page_globals.component_active	= saved.active
			page_globals.dedalo_notification	= saved.notification
			window.DEDALO_LOCK_COMPONENTS	= saved.lock_flag
		}
	}
	const field = (id, extra={}) => ({ id, tipo: 'test52', section_tipo: 'test3', section_id: '1', status: 'rendered', mode: 'edit', model: 'component_input_text', ...extra })
	const page_stub = () => ({ id: 'page_p2_28', status: 'rendered', events_tokens: [], ar_instances: [] })
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
	// a get_lock_status answer the test releases by hand
	const deferred = () => {
		let release = null
		const promise = new Promise((resolve) => { release = resolve })
		return { promise, release }
	}

	it('an answer to an activation the operator LEFT for another field neither blurs it nor opens a modal', async function() {
		await with_doors(async ({ self, calls, input, modals }) => {
			const a		= field('a')
			const b		= field('b')
			page_globals.component_active = a
			const activation_a = begin_lock_activation(self)
			// the operator moves on before A's answer lands
			page_globals.component_active = b
			const activation_b = begin_lock_activation(self)
			assert.isFalse(activation_a.is_current(), 'the next activation ends the previous ticket')
			assert.isTrue(activation_b.is_current())
			on_lock_answer(a, activation_a, IN_USE)
			assert.strictEqual(document.activeElement, input, "the newer field's focus is kept")
			assert.strictEqual(modals(), 0, 'no warning for a field the operator left')
			assert.deepEqual(calls.deactivated, [])
			assert.deepEqual(calls.requests, [], 'no lock clean-up, no release poll')
		})
	})

	it('an answer for a field the operator BLURRED (no newer activation) is stale too', async function() {
		await with_doors(async ({ self, calls, input, modals }) => {
			const a = field('a')
			page_globals.component_active = a
			const activation = begin_lock_activation(self)
			page_globals.component_active = null
			assert.isFalse(lock_answer_is_current(activation, a))
			on_lock_answer(a, activation, IN_USE)
			assert.strictEqual(document.activeElement, input)
			assert.strictEqual(modals(), 0)
			assert.deepEqual(calls.requests, [])
		})
	})

	it('an answer for a field DESTROYED while still the active one is stale too', async function() {
		await with_doors(async ({ self, calls, input, modals }) => {
			const a = field('a')
			page_globals.component_active = a
			const activation = begin_lock_activation(self)
			a.status = 'destroyed'
			on_lock_answer(a, activation, IN_USE)
			assert.strictEqual(document.activeElement, input)
			assert.strictEqual(modals(), 0)
			assert.deepEqual(calls.deactivated, [])
		})
	})

	it('the CURRENT answer acts (positive control), and the next activation stops its release poll', async function() {
		this.timeout(10000)
		await with_doors(async ({ self, calls, input, modals }) => {
			const a = field('a')
			page_globals.component_active = a
			const activation = begin_lock_activation(self)
			on_lock_answer(a, activation, IN_USE)
			assert.notStrictEqual(document.activeElement, input, 'blurred')
			assert.deepEqual(calls.deactivated, ['a'])
			assert.strictEqual(modals(), 1, 'the operator is warned')
			assert.deepEqual(calls.requests, ['update_lock_components_state'], 'own section locks cleaned')
			// a newer activation before the first poll tick (3 s): the poll never asks
			begin_lock_activation(self)
			await wait(3300)
			assert.deepEqual(calls.requests, ['update_lock_components_state'], 'the ended activation polls nothing')
			assert.deepEqual(calls.activated, [], 'and re-activates nothing')
		})
	})

	it('a release-poll answer IN FLIGHT when the next activation starts re-activates nothing (and the control does)', async function() {
		this.timeout(15000)
		for (const newer of [true, false]) {
			const answer = deferred()
			await with_doors(async ({ self, calls, modals }) => {
				const a = field('a')
				page_globals.component_active = a
				const activation = begin_lock_activation(self)
				on_lock_answer(a, activation, IN_USE)
				await wait(3300) // the first tick asked; its answer is held
				assert.deepEqual(calls.requests, ['update_lock_components_state', 'get_lock_status'])
				if (newer) {
					// the operator went to a field that takes no lock (the id badge): still a new ticket
					const badge = field('badge', { model: 'component_section_id' })
					page_globals.component_active = badge
					lock_activation_handler(self)(badge)
				}
				answer.release({ ok: true, data: true, in_use: false })
				await wait(50)
				if (newer) {
					assert.deepEqual(calls.activated, [], 'the cursor is not taken back to the field the operator left')
					assert.strictEqual(modals(), 1, 'the stale answer closes nothing either')
				} else {
					// (the modal's own close teardown re-activates the active field too)
					assert.include(calls.activated, 'a', 'positive control: the current answer returns focus')
					assert.strictEqual(modals(), 0, 'and dismisses the warning')
				}
			}, { lock_status: () => answer.promise })
		}
	})

	it('the subscriber asks ONE focus lock — for the field the operator is in at the idle tick', async function() {
		await with_doors(async ({ self, calls }) => {
			window.DEDALO_LOCK_COMPONENTS = true
			const handler = lock_activation_handler(self)
			const a = field('a', { tipo: 'test52' })
			const b = field('b', { tipo: 'test53' })
			page_globals.component_active = a
			handler(a)
			// the operator moves to B before A's idle tick
			page_globals.component_active = b
			handler(b)
			for (let i = 0; i < 40 && calls.focus.length < 1; i++) {
				await wait(50)
			}
			await wait(100)
			assert.deepEqual(calls.focus, ['test53'], 'no focus lock is asked for a field already left')
			assert.isTrue(self.lock_activation.is_current())
		})
	})

	it("the page's destroy ends the activation and its release poll", async function() {
		this.timeout(10000)
		await with_doors(async ({ self, calls }) => {
			const a = field('a')
			page_globals.component_active = a
			const activation = begin_lock_activation(self)
			on_lock_answer(a, activation, IN_USE)
			await page.prototype.destroy.call(self)
			assert.isFalse(activation.is_current())
			await wait(3300)
			assert.deepEqual(calls.requests, ['update_lock_components_state'], 'a destroyed page polls nothing')
			assert.deepEqual(calls.activated, [])
		})
	})
})



// @license-end
