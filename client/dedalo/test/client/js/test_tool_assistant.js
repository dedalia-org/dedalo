// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_ASSISTANT
 * Client-side coverage for the AI Assistant tool.
 *
 * The tool's deeper render/open path needs a host section, the tool context
 * API and a live dd_mcp_api (agent_models capabilities), none of which are
 * guaranteed in the headless harness. This suite therefore asserts the
 * reliable, fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods,
 * plus the WC-013 module surface: the server-driven controller
 * (assistant_controller) and the SSE wire client (agent_stream) exist with
 * their documented exports (the in-browser engine modules are GONE).
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {chat_render} from '../../../tools/tool_assistant/js/chat_render.js'
import {tool_assistant} from '../../../tools/tool_assistant/js/tool_assistant.js'
import {set_label_resolver, t} from '../../../tools/tool_assistant/js/tool_labels.js'



describe('TOOL_ASSISTANT CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_assistant, 'function', 'expected tool_assistant to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_assistant()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.ar_instances, null, 'expected ar_instances null')
		assert.equal(instance.status, null, 'expected status null')
		assert.equal(instance.type, null, 'expected type null')
		assert.equal(instance.caller, null, 'expected caller null')
		// events_tokens seeded as an empty array (cleanup token registry)
		assert.equal(Array.isArray(instance.events_tokens), true, 'expected events_tokens array')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_assistant.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_assistant.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_assistant.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_assistant
		assert.equal(typeof tool_assistant.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_assistant.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_assistant.prototype.build, 'function', 'expected build defined')
	})

	it('WC-013 module surface: server-driven controller + SSE wire client', async function() {
		const controller_module = await import('../../../tools/tool_assistant/js/assistant_controller.js')
		assert.equal(typeof controller_module.assistant_controller, 'function', 'expected assistant_controller constructor')
		assert.equal(typeof controller_module.assistant_controller.prototype.build_chat_ui, 'function', 'expected build_chat_ui')
		assert.equal(typeof controller_module.assistant_controller.prototype.destroy, 'function', 'expected destroy')

		const stream_module = await import('../../../tools/tool_assistant/js/agent_stream.js')
		assert.equal(typeof stream_module.agent_stream, 'function', 'expected agent_stream function')
	})

	// RCX-171: the change-plan confirm card cut each op's args at 600 chars, so
	// a model-ordered op whose long value came first hid its real target record,
	// field and action from the person confirming. The card now shows every key
	// in full, target keys first in a fixed order.
	describe('confirm_plan: the real target is always on the card', function() {

		const long_value = 'Plausible corrected title text. '.repeat(18) // ~576 chars
		const op = {
			op_id	: 'op1',
			tool	: 'dedalo_save_component',
			summary	: 'Fix typo in title',
			// the model's key order: the long value FIRST
			args	: {value: long_value, section_tipo: 'zzother', section_id: 945999, tipo: 'zzother7', action: 'clear', lang: 'lg-spa'}
		}

		it('plan_op_rows: target keys first, fixed order, full text; the long value is marked, not cut', function() {
			const rows = chat_render.plan_op_rows(op.args)
			assert.deepEqual(rows.map(el => el.key), ['action', 'section_tipo', 'section_id', 'tipo', 'lang', 'value'])
			assert.deepEqual(rows.slice(0, 4).map(el => el.text), ['clear', 'zzother', '945999', 'zzother7'])
			const value_row = rows.find(el => el.key === 'value')
			assert.strictEqual(value_row.text, long_value, 'full text, never truncated')
			assert.isTrue(value_row.long)
			assert.isFalse(rows.some(el => el.target && el.long), 'a target is never collapsed')
		})

		it('the rendered card shows target, record, field and action, and the full value on expand', async function() {
			const view = new chat_render()
			view._messages = document.createElement('div')
			view._scroll_to_bottom = () => {}
			const decided = view.confirm_plan({summary: 'Fix typo', ops: [op], plan_hash: 'h'})
			const card = view._messages.querySelector('.assistant_plan_card')
			const visible = card.querySelector('.assistant_plan_op > pre.assistant_plan_args').textContent
			for (const line of ['action: clear', 'section_tipo: zzother', 'section_id: 945999', 'tipo: zzother7']) {
				assert.include(visible, line)
			}
			assert.isTrue(visible.indexOf('action: clear') < visible.indexOf('section_tipo'), 'action leads')
			const details = card.querySelector('details.assistant_plan_arg_long')
			assert.ok(details, 'the long value is expandable')
			assert.strictEqual(details.querySelector('pre').textContent, long_value)
			card.querySelector('.assistant_plan_cancel').click()
			assert.isFalse(await decided)
		})

		it('a card that leaves the screen undecided is declined', async function() {
			const view = new chat_render()
			view._messages = document.createElement('div')
			view._scroll_to_bottom = () => {}
			const decided = view.confirm_plan({summary: 'Fix typo', ops: [op], plan_hash: 'h'})
			view.clear_messages()
			assert.isFalse(await decided)
			assert.isNull(view._decide_plan)
		})

		it('the card of an applied plan says how it ended, and the report what was there already (RDA-1455)', async function() {
			for (const [report, key] of [
				[{applied: [{op_id: 'op1'}], skipped: [], created: {}, found: {op1: 7}}, 'applied'],
				[{applied: [{op_id: 'op1'}], failed: {op_id: 'op2', error: {code: 'zz.code'}}, skipped: [], created: {op1: 8}, found: {}}, 'partly_applied'],
				[{error: {code: 'zz.code'}}, 'apply_failed'],
				[{unknown: true, error: {code: 'zz.code'}}, 'plan_unknown']
			]) {
				const view = new chat_render()
				view._messages = document.createElement('div')
				const decided = view.confirm_plan({summary: 'Fix typo', ops: [], plan_hash: 'h'})
				view._messages.querySelector('.assistant_plan_apply').click()
				assert.strictEqual(await decided, true)
				view.add_apply_report(report)
				const card = view._messages.querySelector('.assistant_plan_card')
				assert.strictEqual(card.classList.contains('is_applying'), false, key)
				assert.include(card.textContent, view.report_title(report).text, key)
				if (report.found?.op1) {
					assert.include(view._messages.textContent, t('found', 'already existed') + ' #7')
				}
			}
		})

		it('a cited record is a link that opens it', function() {
			const view = new chat_render()
			view._messages = document.createElement('div')
			view._scroll_to_bottom = () => {}
			view.add_assistant_message('| Record |\n|---|\n| test3/1 |')
			const link = view._messages.querySelector('table a')
			assert.ok(link, 'the record in the table is a link')
			assert.include(link.getAttribute('href'), '/page/?tipo=test3&id=1&mode=edit')
		})

		it('a non-object args value is still shown whole', function() {
			const rows = chat_render.plan_op_rows('x'.repeat(2000))
			assert.strictEqual(rows.length, 1)
			assert.strictEqual(rows[0].text.length, 2000)
		})
	})

	// P2-24: the module-level label resolver must not pin a destroyed tool
	describe('tool_labels: a destroyed tool lets go of the label resolver', function() {

		it('a release clears only its OWN registration; the newer tool keeps resolving', function() {
			const tool_a = {get_tool_label: (key) => 'a:' + key}
			const tool_b = {get_tool_label: (key) => 'b:' + key}
			const release_a = set_label_resolver(tool_a)
			assert.equal(t('zz_key', 'fallback'), 'a:zz_key')
			const release_b = set_label_resolver(tool_b)
			release_a() // A was destroyed after B opened
			assert.equal(t('zz_key', 'fallback'), 'b:zz_key', "A's release does not take B's resolver")
			release_b()
			assert.equal(t('zz_key', 'fallback'), 'fallback', 'nothing pins the destroyed tool')
		})

		it('closing the NEWER assistant hands the labels back to an older one still open', function() {
			// the menu's panel (A) under an assistant opened as a tool modal (B)
			const tool_a = {get_tool_label: (key) => 'a:' + key}
			const tool_b = {get_tool_label: (key) => 'b:' + key}
			const release_a = set_label_resolver(tool_a)
			const release_b = set_label_resolver(tool_b)
			assert.equal(t('zz_key', 'fallback'), 'b:zz_key')
			release_b()
			assert.equal(t('zz_key', 'fallback'), 'a:zz_key', 'B closed: A, still open, resolves again')
			release_b() // a second release is inert
			assert.equal(t('zz_key', 'fallback'), 'a:zz_key')
			release_a()
			assert.equal(t('zz_key', 'fallback'), 'fallback')
		})

		it("the controller's destroy releases its tool's resolver", async function() {
			const controller_module = await import('../../../tools/tool_assistant/js/assistant_controller.js')
			const tool = {get_tool_label: (key) => 'tool:' + key}
			const controller = new controller_module.assistant_controller({tool_self: tool})
			assert.equal(t('zz_key', 'fallback'), 'tool:zz_key')
			controller.destroy()
			assert.equal(t('zz_key', 'fallback'), 'fallback')
		})

		it('the chat build requires the scope that owns its document listener', function() {
			assert.throws(() => new chat_render().build({}), TypeError)
		})
	})

	// P2-24 (review): the menu's assistant panel is the menu render's — its re-render (a
	// lang or menu-config change) or destroy ends the panel, the controller and the chat
	describe('menu assistant panel: owned by the menu render pass', function() {

		it('a menu re-render removes the panel and releases its controller (label resolver)', async function() {
			this.timeout(30000)
			const {get_instance}		= await import('../../../core/common/js/instances.js')
			const {renew_render_scope}	= await import('../../../core/common/js/lifecycle.js')
			const {event_manager}		= await import('../../../core/common/js/event_manager.js')
			const saved_capabilities	= page_globals.ai_capabilities
			page_globals.ai_capabilities = Object.assign({}, saved_capabilities, {assistant : true})
			// a resolver registered BEFORE the panel opens: it resolves again once the
			// panel's controller let go of its own (the registration stack)
			const release_probe = set_label_resolver({get_tool_label: (key) => 'probe:' + key})
			const menu_instance = await get_instance({model : 'menu', lang : page_globals.dedalo_application_lang})
			let node = null
			try {
				await menu_instance.build(true)
				node = await menu_instance.render()
				document.body.appendChild(node)
				const button = node.querySelector('.ai_assistant_button')
				assert.ok(button, 'the menu offers the assistant')
				button.click()
				let panel = null
				for (let i = 0; i < 300 && !(panel && panel.childElementCount > 0); i++) {
					await new Promise((resolve) => setTimeout(resolve, 50))
					panel = document.querySelector('.assistant_container')
				}
				assert.ok(panel && panel.childElementCount > 0, 'the panel opened with its chat')
				assert.notEqual(t('zz_key', 'fallback'), 'probe:zz_key', "the panel's controller resolves now")
				renew_render_scope(menu_instance, event_manager) // the menu's next render pass
				assert.isFalse(panel.isConnected, 'the panel left with its render pass')
				assert.equal(t('zz_key', 'fallback'), 'probe:zz_key', "the controller's resolver is released")
			} finally {
				page_globals.ai_capabilities = saved_capabilities
				release_probe()
				await menu_instance.destroy()
				if (node) node.remove()
				for (const el of document.querySelectorAll('.assistant_container')) {
					el.remove()
				}
			}
		})
	})

	// RDA-1263: the first open takes several requests; a second activation meanwhile
	// built a second chat and left an empty panel in the page
	it('menu assistant button: activations during the first open start no second one', async function() {
		const {get_instance}	= await import('../../../core/common/js/instances.js')
		const {data_manager}	= await import('../../../core/common/js/data_manager.js')
		const saved_capabilities	= page_globals.ai_capabilities
		const original_request		= data_manager.request
		page_globals.ai_capabilities = Object.assign({}, saved_capabilities, {assistant : true})
		const menu_instance = await get_instance({model : 'menu', lang : page_globals.dedalo_application_lang, id_variant : 'assistant_twice'})
		Object.assign(menu_instance, {data : {username : 'zz', tree_datalist : []}, context : {}, status : 'built'})
		const held = []
		data_manager.request = ({body}) => new Promise((resolve) => {
			if (body.action==='user_tools') held.push(resolve)
		})
		const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
		try {
			const button = (await menu_instance.render()).querySelector('.ai_assistant_button')
			button.click()
			button.click()
			button.dispatchEvent(new KeyboardEvent('keydown', {key : 'Enter'}))
			await settle()
			assert.strictEqual(held.length, 1, 'one open')
			// the user may not use the tool: nothing opens, and the button answers again
			held[0]({ok : true, data : []})
			await settle()
			button.click()
			await settle()
			assert.strictEqual(held.length, 2, 'a finished open does not lock the button')
			held[1]({ok : true, data : []})
			await settle()
			assert.isNull(document.querySelector('.assistant_container'))
		} finally {
			page_globals.ai_capabilities = saved_capabilities
			data_manager.request = original_request
			await menu_instance.destroy(true, true, true)
		}
	})

	// RCY-023: an attachment travels through the multipart upload and the JSON
	// request names it — `{key_dir, tmp_name}`, never the bytes inline.
	describe('image attachment: uploaded, then sent by reference', function() {

		it('_attach_file stages the picture through the real upload and keeps only its reference', async function() {
			this.timeout(20000)
			const controller_module = await import('../../../tools/tool_assistant/js/assistant_controller.js')
			const controller = new controller_module.assistant_controller({})
			const chips = []
			const notices = []
			controller._chat_render = {
				add_attachment_chip		: (name) => { chips.push(name); return {} },
				set_attachment_ready	: () => {},
				add_system_message	: (text) => notices.push(text)
			}
			// a real 1x1 PNG
			const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))
			await controller._attach_file(new File([png], 'attachment.png', {type : 'image/png'}))

			assert.deepEqual(notices, [], 'the upload was refused: ' + notices.join(' | '))
			assert.deepEqual(chips, ['attachment.png'])
			assert.strictEqual(controller._attachments.length, 1)
			const attachment = controller._attachments[0]
			assert.strictEqual(attachment.key_dir, 'assistant')
			assert.match(String(attachment.tmp_name), /^[A-Za-z0-9_.-]+$/, 'a staged, filesystem-safe name')
			assert.strictEqual(attachment.data_base64, undefined, 'no bytes are kept for the JSON request')
		})
	})

})

// @license-end
