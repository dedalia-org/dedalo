// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

/**
 * CURRENT_PASSWORD
 * The client half of the CURRENT-PASSWORD PROOF (RCY-160, owner ruling E8 —
 * engineering/wire_contract/WC-2026-12-13-recovery-email-current-password.md).
 *
 * The server refuses a SELF-SERVICE change of an account credential (today the
 * recovery email, dd134) with `auth.current_password_required` unless the save
 * request carries the account's password as the top-level RQO field
 * `current_password`. The save door (component_common settle_save_response) asks
 * the user here and resends the SAME edit once with the field. The value lives
 * only in the dialog's input and the one request it is sent with: it is never
 * stored on an instance beyond that send, never logged, never put in a URL.
 *
 * Which fields need it is the SERVER's decision (security/recovery_email_change.ts
 * CURRENT_PASSWORD_PROOF_COMPONENTS) — the client reacts to the code, it does not
 * restate the set.
 */

// imports
import { ui } from './ui.js';

/**
 * CURRENT_PASSWORD_REQUIRED
 * The registry code the save door reacts to (src/core/errors/registry.ts). Its
 * home is error_policy.js (a boot module): this dialog is loaded on demand.
 */
export { CURRENT_PASSWORD_REQUIRED } from './error_policy.js';

/**
 * REQUEST_CURRENT_PASSWORD
 * Asks the user for their current password in the application's confirm dialog
 * (ui.confirm), with a password input focused on open; Enter accepts.
 * @param {Object} [options]
 * @param {boolean} [options.retry=false] - the previous attempt was not accepted:
 *   say so above the question
 * @returns {Promise<string|null>} the typed password, or null when the user
 *   cancelled or typed nothing
 */
export const request_current_password = async function (options = {}) {
	const { body, input } = build_current_password_body(options.retry === true);

	// dialog. ui.confirm focuses its accept button on the next frame; the input
	// takes the focus one frame later
	const answer = ui.confirm({
		header: label_of('current_password', 'Current password'),
		body: body,
		accept_label: label_of('save', 'Save'),
	});
	requestAnimationFrame(() => requestAnimationFrame(() => input.focus()));
	const confirmed = await answer;

	// value. Read once and cleared from the (now detached) input
	const value = input.value;
	input.value = '';

	return confirmed === true && value !== '' ? value : null;
}; //end request_current_password

/**
 * LABEL_OF
 * The catalog label, or the English fallback before the labels have loaded.
 * @param {string} key
 * @param {string} fallback
 * @returns {string}
 */
const label_of = function (key, fallback) {
	return get_label[key] || fallback;
}; //end label_of

/**
 * BUILD_CURRENT_PASSWORD_BODY
 * The dialog body: the not-accepted note (retry only), the question and the
 * password input (autocomplete current-password; Enter accepts).
 * @param {boolean} retry
 * @returns {{body: HTMLElement, input: HTMLInputElement}}
 */
const build_current_password_body = function (retry) {
	const body = ui.create_dom_element({
		element_type: 'div',
		class_name: 'body content current_password',
	});
	if (retry) {
		ui.create_dom_element({
			element_type: 'div',
			class_name: 'error',
			text_content: label_of(
				'current_password_not_accepted',
				'The password was not accepted. Try again.',
			),
			parent: body,
		});
	}
	ui.create_dom_element({
		element_type: 'p',
		text_content: label_of(
			'current_password_prompt',
			'To save this change to your account, enter your current password.',
		),
		parent: body,
	});
	const label = ui.create_dom_element({
		element_type: 'label',
		class_name: 'block_label',
		text_content: label_of('current_password', 'Current password'),
		parent: body,
	});
	const input = ui.create_dom_element({
		element_type: 'input',
		type: 'password',
		parent: label,
	});
	input.autocomplete = 'current-password';
	input.addEventListener('keydown', accept_on_enter);

	return { body, input };
}; //end build_current_password_body

/**
 * ACCEPT_ON_ENTER
 * ui.confirm answers Enter only on its focused accept button, and the focus is
 * in the password input: Enter there clicks the dialog's accept button.
 * @param {KeyboardEvent} e
 * @returns {void}
 */
const accept_on_enter = function (e) {
	if (e.key !== 'Enter') {
		return;
	}
	e.preventDefault();
	const accept = e.target.closest('dd-modal')?.querySelector('button[data-role="accept"]');
	accept?.click();
}; //end accept_on_enter

// @license-end
