// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * SIBLING_ORDER
 * The ONE home of "where does a child stand among its siblings" on the client:
 * pure functions over a level's held list (`children_data.ar_children_data`).
 *
 * Two facts every caller shares:
 *
 * 1. THE HELD LIST IS IN STORED ORDER. `save_order` rewrites the order 1..n of
 *    the whole level FROM this list, so an entry held out of its stored place is
 *    silently moved by the next reorder of ANY sibling. A search-cut level holds
 *    the hit's path node past its cut, and a term dropped onto a half-loaded level
 *    is held before the positions not loaded yet: those entries are tracked in
 *    `children_data.out_of_place` (their keys) and kept at the END of the list,
 *    until the page that holds their own position arrives (merge_children_page).
 *
 * 2. THE NUMBER SHOWN AND TYPED IS A RANK AMONG DESCRIPTORS. The list mixes
 *    descriptors with non-descriptors (synonyms, former children turned ND), which
 *    carry no order control. So a typed number is never an index into the list:
 *    move_to_rank translates it, and sibling_ranks is the only numbering.
 *
 * Gate: client/dedalo/test/client/js/test_ts_sibling_order.js.
 */

/**
 * SIBLING_KEY
 * @param {Object} item - a child row or a ts_object instance
 * @returns {string} `<section_tipo>_<section_id>` (section_id int or string)
 */
export const sibling_key = (item) => `${item?.section_tipo}_${item?.section_id}`;

const is_ranked = (item) => item?.is_descriptor !== false;

/**
 * SIBLING_RANKS
 * The number each child shows: its 1-based rank among the DESCRIPTORS. A child held
 * out of place shows the position the server gave it (`order`): its rank is not
 * known before the positions between are loaded. A non-descriptor has no entry.
 * @param {Object|null} children_data - {ar_children_data, out_of_place?}
 * @returns {Map<string, number>} sibling_key → number
 */
export const sibling_ranks = (children_data) => {
	const out_of_place = new Set(children_data?.out_of_place || []);
	const ranks = new Map();
	let rank = 0;
	for (const item of children_data?.ar_children_data || []) {
		if (!is_ranked(item)) {
			continue;
		}
		rank++;
		const key = sibling_key(item);
		const position = Number(item.order);
		ranks.set(key, out_of_place.has(key) && position > 0 ? position : rank);
	}
	return ranks;
}; //end sibling_ranks

/**
 * MOVE_TO_RANK
 * The list with `item` moved so that it is the `rank`-th DESCRIPTOR. Everything
 * else keeps its relative order. A rank past the last descriptor is the last
 * place; one below 1 is the first.
 * @param {Array<Object>} list
 * @param {Object} item - an element OF the list (by identity)
 * @param {number} rank - 1-based, as shown on the order control
 * @returns {Array<Object>} a new array
 */
export const move_to_rank = (list, item, rank) => {
	const rest = list.filter((el) => el !== item);
	const places = [];
	for (const [index, el] of rest.entries()) {
		if (is_ranked(el)) {
			places.push(index);
		}
	}
	const wanted = Math.max(0, rank - 1);
	let at;
	if (wanted < places.length) {
		at = places[wanted];
	} else {
		// after the last descriptor; a level with no other descriptor: the end
		at = places.length > 0 ? places[places.length - 1] + 1 : rest.length;
	}
	rest.splice(at, 0, item);

	return rest;
}; //end move_to_rank

/**
 * OUT_OF_PLACE_KEYS
 * The keys of a search-cut level's children held past its cut: the answer covers the
 * leading `covered` positions, and a hit's path node comes with them carrying its own
 * position (`order`: index + 1, src/core/ts_object/search.ts siblingPage). One with no
 * position is out of place too.
 * @param {Array<Object>} children
 * @param {number} covered - level_pagination limit
 * @returns {Array<string>}
 */
export const out_of_place_keys = (children, covered) =>
	children
		.filter((item) => !(Number(item?.order) > 0 && Number(item.order) <= covered))
		.map(sibling_key);

/**
 * MERGE_CHILDREN_PAGE
 * The level after its NEXT page arrived, in stored order: the children held in
 * place, the page, then those still out of place (their position is further on).
 * A child the page brings is taken FROM the page — never added twice, and never
 * left where it was held.
 * @param {Object|null} held - {ar_children_data, pagination, out_of_place?}
 * @param {Object} page - the children door's answer {ar_children_data, pagination}
 * @returns {{ar_children_data: Array<Object>, pagination: Object|null, out_of_place: Array<string>}}
 */
export const merge_children_page = (held, page) => {
	const page_keys = new Set(page.ar_children_data.map(sibling_key));
	const waiting = new Set(held?.out_of_place || []);
	const kept = (held?.ar_children_data || []).filter((item) => !page_keys.has(sibling_key(item)));
	const in_place = kept.filter((item) => !waiting.has(sibling_key(item)));
	const still_waiting = kept.filter((item) => waiting.has(sibling_key(item)));

	return {
		ar_children_data: [...in_place, ...page.ar_children_data, ...still_waiting],
		pagination: page.pagination ?? null,
		out_of_place: still_waiting.map(sibling_key),
	};
}; //end merge_children_page

// @license-end
