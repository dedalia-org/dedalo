// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * TARGET_OPEN
 * The per-ROW half of "may this user open the linked record?".
 *
 * A link always shows its targets: a user who can read a portal sees every row
 * of it, whatever project the linked record is in. Opening the record is another
 * matter — it needs access to the record itself — so the SERVER says, row by row,
 * which targets this user may not open, on the row's own locator:
 *
 *   - `target_openable: false` — the row and its data are shown, the record
 *     cannot be opened (it is outside the user's projects). Sent on edit reads
 *     only, and only when false: an absent key means "openable".
 *   - `existence_only: true`   — the record itself is withheld (the user's own
 *     record list hides it): the row shows no data, and there is nothing to open.
 *
 * The per-SECTION half (the user's grant on the target section) stays in
 * render_edit_component_portal.js `can_open_target`. An opener is offered only
 * when BOTH halves say yes.
 *
 * The markers are read-time verdicts. The client returns entries to the server
 * as it received them; the server's save door removes both keys, so neither is
 * ever stored.
 *
 * No imports on purpose: these are pure rules over plain objects, shared by every
 * portal view and by edit_record_handler.
 */

/**
 * ROW_TARGET_OPENABLE
 * May the record this row's locator names be opened? False only when the server
 * marked the locator; a row with no locator at hand, or a locator without a
 * marker (a row just picked and not yet read back), answers true — the server
 * still refuses the open itself, and the next read of the portal marks the row.
 *
 * @param {Object|null|undefined} locator - The row's locator, as served.
 * @returns {boolean}
 */
const row_target_openable = function (locator) {
	if (locator === null || locator === undefined || typeof locator !== 'object') {
		return true;
	}

	return locator.existence_only !== true && locator.target_openable !== false;
}; //end row_target_openable

/**
 * ENTRY_TARGET_OPENABLE
 * The same rule asked by ADDRESS, for a caller that holds no locator (the open
 * handler, a view whose row callback is not handed one): false when any served
 * entry for `section_tipo`/`section_id` is marked not openable.
 *
 * @param {Array|null|undefined} entries - The portal's served entries (`self.data.entries`).
 * @param {string} section_tipo - The target section tipo.
 * @param {string|number} section_id - The target section_id (compared as text).
 * @returns {boolean}
 */
export const entry_target_openable = function (entries, section_tipo, section_id) {
	if (!Array.isArray(entries)) {
		return true;
	}

	return !entries.some(
		(el) =>
			el !== null &&
			typeof el === 'object' &&
			el.section_tipo === section_tipo &&
			String(el.section_id) === String(section_id) &&
			!row_target_openable(el),
	);
}; //end entry_target_openable

/**
 * TARGET_ROW_OPENABLE
 * The row rule for a portal instance: the row's own locator when the view has
 * it, and the instance's served entries either way.
 *
 * @param {Object} self - The component_portal (or subclass) instance.
 * @param {string} section_tipo - The row's target section tipo.
 * @param {string|number} section_id - The row's target section_id.
 * @param {Object|null} [locator] - The row's locator, when the view has it.
 * @returns {boolean}
 */
export const target_row_openable = function (self, section_tipo, section_id, locator = null) {
	return (
		row_target_openable(locator) &&
		entry_target_openable(self?.data?.entries, section_tipo, section_id)
	);
}; //end target_row_openable

// @license-end
