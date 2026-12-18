// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_CURRENT_PASSWORD
 * A save refused as `auth.current_password_required` (RCY-160, owner ruling E8 —
 * engineering/wire_contract/WC-2026-12-13-recovery-email-current-password.md)
 * asks the user for their current password and resends the SAME edit once with
 * the top-level RQO field `current_password` (component_common
 * recover_save_error + common/js/current_password.js).
 *
 * HOW IT IS MEASURED. A real component (component_input_text test52 on the test3
 * playground — the save door is component_common's, shared by component_email)
 * and the real dialog (ui.confirm), answered by typing into its password input.
 * data_manager.request is patched on the shared singleton for THIS case's saves
 * only: the server's answers are scripted, every request body is recorded, and
 * nothing reaches the database.
 *
 * Cases: (a) the resend carries the typed password and the first request did
 * not; the proof is forgotten after it (e); (b) a cancelled dialog sends nothing
 * more and leaves the edit unsaved; (c) a refused proof says so in the next
 * dialog; (d) the policy keeps the page from toasting beside the dialog.
 */

import { ApiError } from '../../../core/common/js/api_error.js';
import { CURRENT_PASSWORD_REQUIRED } from '../../../core/common/js/current_password.js';
import { data_manager, debug_redacted } from '../../../core/common/js/data_manager.js';
import { resolve_error_policy } from '../../../core/common/js/error_policy.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
import { reset_unsaved_data } from '../../../core/common/js/events.js';
import { get_instance } from '../../../core/common/js/instances.js';
import { lang, section_id, section_tipo } from './elements.js';

describe('CURRENT_PASSWORD — a refused credential save asks and resends once', function () {
	this.timeout(30000);

	const container = document.getElementById('content');

	const wait_for = async (predicate, label, timeout_ms = 10000) => {
		const started = Date.now();
		while (Date.now() - started < timeout_ms) {
			const value = predicate();
			if (value) return value;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error('timed out waiting for ' + label);
	};

	const dialog = () =>
		document.querySelector('dd-modal .current_password')?.closest('dd-modal') || null;

	/**
	 * ANSWER_DIALOG
	 * Waits for the current-password dialog; types `value` and accepts, or
	 * cancels when `value` is null. Answers whether the dialog said the previous
	 * attempt was not accepted.
	 */
	const answer_dialog = async (value) => {
		const modal = await wait_for(dialog, 'the current-password dialog');
		const retry_note = modal.querySelector('.current_password .error') !== null;
		if (value === null) {
			modal.querySelector('button[data-role="cancel"]').click();
		} else {
			modal.querySelector('.current_password input[type="password"]').value = value;
			modal.querySelector('button[data-role="accept"]').click();
		}
		await wait_for(() => dialog() === null, 'the dialog to close');
		return retry_note;
	};

	/**
	 * SITUATION
	 * A real rendered component and a scripted save answer per request.
	 * `answers` — one entry per save: an error code, or 'ok'.
	 */
	const situation = async (answers) => {
		const s = { bodies: [], instance: null, restore: [] };
		const instance = await get_instance({
			model: 'component_input_text',
			tipo: 'test52',
			section_tipo: section_tipo,
			section_id: section_id,
			mode: 'edit',
			lang: lang,
			id_variant: 'current_password_' + Date.now() + '_' + Math.random(),
		});
		await instance.build(true);
		container.appendChild(await instance.render());
		s.instance = instance;

		const original_request = data_manager.request;
		data_manager.request = async function (options) {
			const body = options?.body;
			if (body?.action === 'save' && body?.source?.tipo === 'test52') {
				s.bodies.push(JSON.parse(JSON.stringify(body)));
				const answer = answers[s.bodies.length - 1] || 'client.aborted';
				if (answer === 'ok') {
					const echo = JSON.parse(JSON.stringify(instance.data));
					return { ok: true, data: { data: [echo] } };
				}
				return { ok: false, error: new ApiError({ code: answer, source: 'envelope' }) };
			}
			return original_request.call(this, options);
		};
		s.restore.push(() => {
			data_manager.request = original_request;
		});
		return s;
	};

	const teardown = async (s) => {
		for (const restore of s.restore.reverse()) {
			try {
				restore();
			} catch (e) {
				console.error(e);
			}
		}
		document.querySelectorAll('dd-modal').forEach((el) => {
			el.remove();
		});
		try {
			await s.instance.destroy(true, true, true);
		} catch (e) {
			console.error(e);
		}
		reset_unsaved_data();
	};

	const save_of = (instance) =>
		instance.save([
			{ action: 'update', key: 0, value: 'current password ' + Date.now() + ' ' + Math.random() },
		]);

	it('(a) the resend carries the typed password; the refused request did not', async function () {
		const s = await situation([CURRENT_PASSWORD_REQUIRED, 'ok']);
		try {
			const pending = save_of(s.instance);
			const retry_note = await answer_dialog('typed-password-a');
			await pending;
			assert.strictEqual(s.bodies.length, 2, 'exactly one resend');
			assert.isFalse(
				Object.hasOwn(s.bodies[0], 'current_password'),
				'the first request carried no proof',
			);
			assert.strictEqual(
				s.bodies[1].current_password,
				'typed-password-a',
				'the resend carries the typed password',
			);
			assert.deepEqual(
				s.bodies[1].data.changed_data,
				s.bodies[0].data.changed_data,
				'the SAME edit is resent',
			);
			assert.isFalse(retry_note, 'a first dialog does not say a password was refused');
			assert.isNotOk(s.instance.current_password_proof, 'the proof is not kept on the instance');
			assert.isFalse(s.instance.node.classList.contains('modified'), 'the edit is saved');
		} finally {
			await teardown(s);
		}
	});

	it('(b) a cancelled dialog sends nothing more; the edit stays unsaved', async function () {
		const s = await situation([CURRENT_PASSWORD_REQUIRED]);
		try {
			const pending = save_of(s.instance);
			await answer_dialog(null);
			await pending;
			assert.strictEqual(s.bodies.length, 1, 'no resend after cancel');
			assert.isTrue(
				s.instance.node.classList.contains('modified'),
				'the edit is still flagged unsaved',
			);
		} finally {
			await teardown(s);
		}
	});

	it('(c) a refused proof says so in the next dialog', async function () {
		const s = await situation([CURRENT_PASSWORD_REQUIRED, CURRENT_PASSWORD_REQUIRED]);
		try {
			const pending = save_of(s.instance);
			const first_note = await answer_dialog('typed-password-wrong');
			const second_note = await answer_dialog(null);
			await pending;
			assert.isFalse(first_note);
			assert.isTrue(second_note, 'the second dialog says the password was not accepted');
			assert.strictEqual(s.bodies.length, 2);
		} finally {
			await teardown(s);
		}
	});

	// RCZ-225: silent was page-wide, so any OTHER door refused for it said nothing
	it('(d) the save door keeps the page quiet beside its dialog; any other door shows the refusal', async function () {
		const instance = await get_instance({
			model: 'component_input_text',
			tipo: 'test52',
			section_tipo: section_tipo,
			section_id: section_id,
			mode: 'edit',
			lang: lang,
			id_variant: 'current_password_d_' + Date.now(),
		});
		await instance.build(true);
		container.appendChild(await instance.render());
		const announced = [];
		const token = event_manager.subscribe('api_error', (error) => {
			announced.push(error.code);
		});
		// the REAL data_manager: only the wire is answered here
		const original_fetch = window.fetch;
		const refusal = () =>
			new Response(
				JSON.stringify({
					ok: false,
					request_id: 'zz',
					error: { code: CURRENT_PASSWORD_REQUIRED, message: 'x', category: 'auth' },
				}),
				{ status: 403, headers: { 'Content-Type': 'application/json' } },
			);
		window.fetch = async (url, init) =>
			/"action":"(save|tool_request)"/.test(String(init?.body))
				? refusal()
				: original_fetch.call(window, url, init);
		try {
			const pending = save_of(instance);
			await answer_dialog(null);
			await pending;
			assert.deepEqual(announced, [], 'the dialog is the message');
			await data_manager.request({
				body: { dd_api: 'dd_tools_api', action: 'tool_request', source: {}, options: {} },
				use_worker: false,
			});
			assert.deepEqual(announced, [CURRENT_PASSWORD_REQUIRED], 'a tool door is announced');
			assert.notStrictEqual(resolve_error_policy(CURRENT_PASSWORD_REQUIRED).action, 'silent');
			assert.strictEqual(resolve_error_policy('auth.current_password_throttled').action, 'toast');
		} finally {
			window.fetch = original_fetch;
			event_manager.unsubscribe(token);
			await teardown({ restore: [], instance });
		}
	});

	it('(e) the proof travels once: the next save carries none', async function () {
		const s = await situation([CURRENT_PASSWORD_REQUIRED, 'ok', 'ok']);
		try {
			const pending = save_of(s.instance);
			await answer_dialog('typed-password-e');
			await pending;
			await save_of(s.instance);
			assert.strictEqual(s.bodies.length, 3);
			assert.strictEqual(s.bodies[1].current_password, 'typed-password-e');
			assert.isFalse(
				Object.hasOwn(s.bodies[2], 'current_password'),
				'a later save carries no proof',
			);
		} finally {
			await teardown(s);
		}
	});

	// Review fold: the proof rode a top-level RQO field the SHOW_DEBUG line printed
	// verbatim (debug_redacted masked options only), and the replay handle of an
	// outcome-unknown save froze the sent bytes — password included.
	it('(f) the debug request line masks the proof; the option key names stay', function () {
		const shown = debug_redacted({
			method: 'POST',
			body: { action: 'save', current_password: 'typed-password-f', options: { lang: 'lg-eng' } },
		});
		assert.notInclude(JSON.stringify(shown), 'typed-password-f');
		assert.strictEqual(shown.body.current_password, '[redacted]');
		assert.strictEqual(shown.body.action, 'save');
		assert.deepEqual(Object.keys(shown.body.options), ['lang']);
	});

	it('(g) an outcome-unknown save that carried the proof keeps no replay handle', async function () {
		const original_fetch = window.fetch;
		window.fetch = () => Promise.reject(new TypeError('network down'));
		try {
			const api_response = await data_manager.request({
				body: { action: 'save', dd_api: 'dd_core_api', current_password: 'typed-password-g' },
				retries: 2, // a stamped call (retries > 1) is the one that gets a handle
				timeout: 1000,
			});
			assert.isFalse(api_response.ok);
			assert.isUndefined(api_response.replay, 'no handle holds the sent proof');
			// control: the same failure without a proof IS replayable
			const control = await data_manager.request({
				body: { action: 'save', dd_api: 'dd_core_api' },
				retries: 2, // a stamped call (retries > 1) is the one that gets a handle
				timeout: 1000,
			});
			assert.isObject(control.replay);
		} finally {
			window.fetch = original_fetch;
		}
	});
});

// @license-end
