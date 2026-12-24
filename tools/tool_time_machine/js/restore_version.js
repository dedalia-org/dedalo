// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/



// imports
	import {request_failed, response_data} from '../../../core/common/js/api_error.js'
	import {handle_api_error, handle_api_notice} from '../../../core/common/js/error_dispatch.js'



/**
* SHOW_FAILURE_OR_NOTICES
* @param {Object} self - the tool
* @param {Object} response - an apply_value envelope
* @returns {boolean} true when it had something to say
*/
const show_failure_or_notices = (self, response) => {

	if (request_failed(response)) {
		handle_api_error(response.error, {wrapper: self.node})
		return true
	}
	const notices = Array.isArray(response?.notices) ? response.notices : []
	for (const notice of notices) {
		handle_api_notice(notice, {wrapper: self.node})
	}

	return notices.length > 0
}//end show_failure_or_notices



/**
* WOULD_CHANGE
* DRY RUN (the server's own change law, rolled back): a version equal to the current
* value would overwrite nothing, so there is nothing to confirm — the notice says so
* instead (WC-2026-11-10-tm-restore-unchanged-notice). Locked while the probe is in
* flight: a second click (or another row picked meanwhile) must not stack probes and
* confirms.
* @param {Object} self - the tool
* @param {Object} apply_options
* @returns {Promise<boolean>}
*/
const would_change = async (self, apply_options) => {

	if (self.button_apply.classList.contains('lock')) {
		return false
	}
	self.button_apply.classList.add('lock')
	const probe = await self.apply_value({...apply_options, dry_run: true, notices: 'caller'})
	self.button_apply.classList.remove('lock')
	// another row was picked meanwhile: this probe no longer speaks for the selection
	if (self.selected_matrix_id !== apply_options.matrix_id) {
		return false
	}
	if (response_data(probe)?.changed === true) {
		return true
	}
	if (!show_failure_or_notices(self, probe)) {
		console.warn('apply_value dry_run: unexpected response', probe)
	}

	return false
}//end would_change



/**
* RESTORE_SELECTED_VERSION
* 'Apply and save': the one place that writes a historical version over the live value,
* only after the user confirmed the sentence that names what is overwritten.
* @param {Object} self - the tool
* @param {Object} apply_options - {section_id, section_tipo, tipo, lang, matrix_id}
* @param {string} confirm_msg
* @returns {Promise<void>}
*/
export const restore_selected_version = async function(self, apply_options, confirm_msg) {

	if (!await would_change(self, apply_options) || !window.confirm(confirm_msg)) {
		return
	}

	const response = await self.apply_value({...apply_options, notices: 'caller'})
	// envelope v2: apply_value answers `data===true`. A notice (the record changed to the
	// same value between dry run and apply) keeps the window open.
	if (show_failure_or_notices(self, response)) {
		return
	}
	if (response_data(response)!==true) {
		console.warn('response:', response)
		return
	}
	if (window.opener) {
		// close this window when was opened from another
		window.close()
	}
}//end restore_selected_version



// @license-end
