// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * TAG_REUSE_VALUES
 * What the reference and the draw dialogs offer under "Reuse tag": the locators the record's
 * tags component already holds, each with the text its record shows.
 */

// imports
import { clone, same_section_id } from '../../common/js/utils/index.js';

/**
 * GET_DISPLAY_VALUE
 * Resolve the display string of a datum child item (the referenced record's
 * label component as emitted by the tags_reference portal expansion).
 *
 * Wire contract (v7): `entries` holds the requested-lang slice of raw items
 * `{id, lang, value}`; `fallback_value` holds the raw items of the FIRST
 * non-empty other lang and exists ONLY when the requested-lang slice is empty
 * (server cadence: lang equivalences → main data lang → lg-nolan → project
 * langs — src/core/resolve/component_data.ts resolveComponentValue). It is
 * therefore NEVER in the current lang: filtering it by `self.lang` (the old
 * v6-era consumption) can never match, and the v6 flat-string shape that
 * `.join(' | ')` assumed is gone — each entry is an object now.
 *
 * @param {Object} item - datum.data child item ({entries, fallback_value, ...})
 * @returns {string} resolved display string ('' when nothing resolves)
 */
export const get_display_value = (item) => {
	if (!item) {
		return '';
	}
	// entries (current lang) wins; else the server-resolved fallback slice
	const source = item.entries && item.entries.length > 0 ? item.entries : item.fallback_value || [];

	return source
		.map((el) => (el && typeof el === 'object' ? el.value : el))
		.filter((value) => value !== null && value !== undefined && value !== '')
		.join(' | ');
}; //end get_display_value

/**
 * GET_REUSE_VALUES
 * The stored locators whose record is in the datum, newest first, each a copy with a
 * client-only `display_value` ('' when the record shows no text in any language).
 * @param {Object} tags_component - tags_reference | tags_draw component instance
 * @param {Array<Object>} all_tag_data - every locator stored for the record
 * @returns {Array<Object>}
 */
export const get_reuse_values = (tags_component, all_tag_data) => {
	const reuse_values = [];
	for (const locator of [...all_tag_data].reverse()) {
		// from_component_tipo too: the same record may be there for another component
		const found = tags_component.datum.data.find(
			(el) =>
				el.from_component_tipo === locator.from_component_tipo &&
				el.section_tipo === locator.section_tipo &&
				same_section_id(el.section_id, locator.section_id),
		);
		if (found) {
			reuse_values.push({ ...clone(locator), display_value: get_display_value(found) });
		}
	}

	return reuse_values;
}; //end get_reuse_values

// @license-end
