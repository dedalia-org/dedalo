// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
* TEST_LOGIN_RESET_REFUSAL
* A REFUSED recovery-code request never says "code sent" (W4 review #3).
*
* THE DEFECT. Under maintenance mode the server refuses an anonymous
* request_password_reset (auth.maintenance, ok:false — RCX-290). The login
* panel's request handler never looked at the envelope: it showed the green
* "If an account matches, a recovery code has been sent." and moved to the
* code-entry view with reset_id = null. No mail was sent; every confirm was
* refused again.
*
* HOW IT IS MEASURED. The REAL login panel (model login, dd229) is built and
* rendered; only the instance's own `request_password_reset` is replaced, once
* with a refusal envelope and once (the control) with an accepted generic answer.
* The form is submitted as a user would. Asserted: the refusal's error text is
* in the messages banner, the request view stays open and the confirm view stays
* hidden; the control advances to the confirm view. Nothing reaches the server
* beyond the panel's own context read.
*
* Mutation (MEASURED red): drop the request_failed branch in
* render_login.js reset_request_handler → case (a).
*/

import {get_instance} from '../../../core/common/js/instances.js'
import {ApiError} from '../../../core/common/js/api_error.js'



// what data_manager.request hands back for a v2 ok:false envelope
const REFUSAL = {
	ok		: false,
	error	: new ApiError({
		code		: 'auth.maintenance',
		message		: 'Server under maintenance',
		request_id	: 'test-login-reset-refusal',
		retryable	: false
	})
}

const ACCEPTED = {
	ok			: true,
	data		: true,
	reset_id	: 'a'.repeat(32)
}

// build_panel — the real login panel, with request_password_reset answering `answer`
	const build_panel = async function(answer) {
		const host = document.createElement('div')
		document.body.appendChild(host)

		const instance = await get_instance({
			model			: 'login',
			tipo			: 'dd229',
			mode			: 'edit',
			add_select_lang	: false,
			id_variant		: 'login_reset_refusal_' + Date.now() + '_' + Math.random()
		})
		await instance.build(true)
		let calls = 0
		instance.request_password_reset = async () => {
			calls++
			return answer
		}
		const node = await instance.render()
		host.appendChild(node)

		const request_form	= node.querySelector('.reset_request_form')
		const confirm_form	= node.querySelector('.reset_confirm_form')
		const messages		= node.querySelector('.messages_container')
		const identifier	= request_form.querySelector('input')

		return {
			instance,
			request_form,
			confirm_form,
			messages,
			identifier,
			calls : () => calls,
			destroy : async () => {
				host.remove()
				await instance.destroy(true, true, true)
			}
		}
	}

// submit — open the request view and submit an identifier, as a user would
	const submit = async function(panel) {
		panel.request_form.classList.remove('hide')
		panel.identifier.value = 'zz-someone'
		panel.request_form.dispatchEvent(new Event('submit', {cancelable: true, bubbles: true}))
		// the handler awaits the (stubbed) request; let it settle
		for (let i = 0; i < 50 && panel.calls() === 0; i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}
		await new Promise(resolve => setTimeout(resolve, 20))
	}



describe('TEST_LOGIN_RESET_REFUSAL — a refused code request never says "code sent"', function() {

	it('(a) auth.maintenance: the error is shown, the request view stays, no confirm view', async function() {
		const panel = await build_panel(REFUSAL)
		try {
			assert.ok(panel.request_form && panel.confirm_form && panel.messages && panel.identifier, 'the panel has the reset views')
			await submit(panel)
			assert.equal(panel.calls(), 1, 'the request was sent once')
			const text = panel.messages.textContent
			assert.notInclude(text, 'recovery code has been sent', 'no "code sent" message')
			assert.isAbove(text.trim().length, 0, 'the refusal is shown')
			assert.isFalse(panel.request_form.classList.contains('hide'), 'request view still open')
			assert.isTrue(panel.confirm_form.classList.contains('hide'), 'confirm view not shown')
			assert.equal(panel.instance.reset_id ?? null, null, 'no reset_id kept')
		} finally {
			await panel.destroy()
		}
	})

	it('(b) control: an accepted answer advances to the confirm view with its reset_id', async function() {
		const panel = await build_panel(ACCEPTED)
		try {
			await submit(panel)
			assert.equal(panel.calls(), 1)
			assert.isTrue(panel.request_form.classList.contains('hide'), 'request view closed')
			assert.isFalse(panel.confirm_form.classList.contains('hide'), 'confirm view open')
			assert.equal(panel.instance.reset_id, ACCEPTED.reset_id)
		} finally {
			await panel.destroy()
		}
	})
})



// @license-end
