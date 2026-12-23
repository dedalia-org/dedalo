// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

// imports
import { ui } from '../../common/js/ui.js';

/**
 * MAY_RUN
 * Whether the server says this user may run a widget action. Every maintenance panel value
 * carries `capabilities`: one boolean per action whose door is the superuser's, read from the
 * door table itself (server: update/door_class.ts doorCapabilities, stamped by
 * widgets/registry.ts). An action that is not listed has no superuser rule. For an action with
 * a dry run the answer is about the real run. The door still enforces its rule.
 * @param {Object|null} value - the panel value
 * @param {string} action - the widget action the control calls
 * @returns {boolean} false only when the server says no
 */
export const may_run = (value, action) => value?.capabilities?.[action] !== false; //end may_run

/**
 * ROOT_ONLY_NOTE
 * What a panel shows in place of a control its user may not run: who may use it.
 * @param {Object|null} value - the panel value
 * @param {string} action - the widget action the control calls
 * @param {HTMLElement|DocumentFragment} parent
 * @param {string} [what] - the control's own words, when the place alone does not say them
 * @returns {boolean} true when the note replaced the control (the caller draws nothing)
 */
export const root_only_note = (value, action, parent, what) => {
	if (may_run(value, action)) {
		return false;
	}
	const sentence = get_label.update_data_root_only || 'Only root user can do this action';
	ui.create_dom_element({
		element_type: 'div',
		class_name: 'dd_note root_only',
		text_content: what ? `${what}: ${sentence}` : sentence,
		parent: parent,
	});
	return true;
}; //end root_only_note

// @license-end
