// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * FILTER_TICKS
 * What the browser remembers of a picker's filter boxes: the ids the user UNTICKED.
 * (!) Never the ticked ones. A list of ticked ids cannot tell a box the user cleared from one
 * that did not exist yet: a new list value or target section came up unticked, and the picker
 * hid its records without a word (RDA-904). The lists stored that way, under
 * `service_autocomplete_<id_base>`, are left unread.
 */
const store_key = (self) => `service_autocomplete_unticked_${self.id_base}`;

/**
 * READ_UNTICKED
 * @param {Object} self - The service_autocomplete instance
 * @returns {Array<string>} [] when nothing, or nothing readable, is stored
 */
const read_unticked = function (self) {
	try {
		const stored = JSON.parse(localStorage.getItem(store_key(self)));
		return Array.isArray(stored) ? stored : [];
	} catch (e) {
		return [];
	}
}; //end read_unticked

/**
 * IS_TICKED
 * @param {Object} self - The service_autocomplete instance
 * @param {string} id - Id of the box (section tipo, or list value)
 * @returns {boolean} True unless the user unticked that box
 */
export const is_ticked = (self, id) => !read_unticked(self).includes(id);

/**
 * REMEMBER_TICK
 * @param {Object} self - The service_autocomplete instance
 * @param {string} id - Id of the box
 * @param {boolean} ticked - Its state now
 * @returns {void}
 */
export const remember_tick = function (self, id, ticked) {
	const others = read_unticked(self).filter((el) => el !== id);
	localStorage.setItem(store_key(self), JSON.stringify(ticked ? others : [...others, id]));
}; //end remember_tick

// @license-end
