// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL*/
/*eslint no-undef: "error"*/



/**
* MODULE component_dataframe
*
* Client-side extension module for `component_dataframe` — the Dédalo component
* that pairs auxiliary frame records with individual data items of a main component.
*
* On the server, `component_dataframe` is a thin PHP subclass of `component_portal`.
* On the client (this module) it is an **alias** of `component_portal` plus two
* dataframe-specific prototype methods bolted on afterwards:
*
*   - `create_new_section`  — creates a new target frame record and its pairing locator
*                             in ONE save (one server transaction), obeying the
*                             save-then-attach single-writer rule.
*   - `get_rating`          — resolves the rating value for the first entry of this slot
*                             against the `role:"rating"` ddo defined in the `hide` ddo_map
*                             of the slot's request_config.
*
* All portal behaviour (render, navigation, unlink, instance lifecycle, …) is inherited
* from `component_portal` without modification.
*
* Lower-level dataframe helpers (DATAFRAME_TYPE, get_dataframe, attach_item_dataframe,
* delete_dataframe, …) live in `core/component_common/js/dataframe.js`, not here.
*
* @see docs/core/components/component_dataframe.md for the full specification including
*      the pairing contract, storage shape, lifecycle, and ontology instantiation.
* @see core/component_portal/js/component_portal.js for the full portal prototype.
* @see core/component_common/js/dataframe.js for the pairing-contract helpers.
*/



// imports
	import {component_portal} from '../../component_portal/js/component_portal.js'
	import {clone, same_section_id} from '../../common/js/utils/index.js'
	import {create_source} from '../../common/js/common.js'
	import {
		is_earlier_creation, is_in_flight_creation, refresh_after_settle, request_once
	} from '../../common/js/unknown_outcome.js'
	import {client_skipped, request_failed, sent_nothing} from '../../common/js/api_error.js'
	import {handle_api_error} from '../../common/js/error_dispatch.js'



// alias of component_portal
	export const component_dataframe = component_portal



// extend modules
	// component_dataframe.prototype.list = render_list_component_dataframe.prototype.list



/**
* CREATE_NEW_SECTION
* Creates a new target frame record in the ontology-defined frame section AND its
* pairing locator on this slot — in ONE save, so ONE server transaction (P1-3).
*
* **Save-then-attach rule (single-writer, I3).**
* Pairing locators use the item's server-minted `id` as the pairing key (`id_key`).
* Those ids exist only after the main component's data has been persisted.  If the
* caller has unsaved changes (pending `changed_data`) this method saves them first,
* then SKIPS the attach (`caller_saved_first`).  The save triggers a component
* refresh which re-renders the dataframe buttons with the real server-minted item
* ids, so the user can repeat the action on the correctly keyed button.
*
* **One save, no orphan (P1-3, WC-2026-12-20-dataframe-new-frame-one-save).** The
* save sends `add_new_element` with the slot's `caller_dataframe` (common.js
* create_source): the server creates the record and stores its frame locator
* (forced dd490, id_key + main_component_tipo from caller_dataframe) inside the
* save's transaction. A refused pairing — invalid caller context, the per-item cap,
* the create gate — creates NOTHING. It used to be two requests (`create`, then an
* `insert` save), and a refused second one left the record unpaired and opened
* the editor on it.
*
* **A creation, not an edit.** Like component_portal.add_new_element it is sent
* ONCE through request_once (RCY-288), never through save(): a failed save keeps
* its edit to resend (failed_changed_data), and a resent add_new_element would
* create a second record. An unknown outcome is HELD by request_once and the next
* gesture on the same main item replays it (skip `earlier_creation`, the slot
* re-read); a double click shares the running one (skip `in_flight_creation`).
*
* The target section tipo is read from `self.request_config_object.sqo.section_tipo[0].tipo`,
* i.e. the first section tipo declared in the slot node's `source.request_config`;
* the server checks it is a declared target of this slot.
*
* @param {Object} options - Method options bag.
* @param {Object} [options.data] - The caller's pairing keys (`id_key`,
*   `main_component_tipo`): informational — the server stamps the pairing from
*   this instance's `caller_dataframe`, never from the payload.
* @returns {Promise<Object>} ALWAYS an envelope (Q8.1): the save's success envelope
*   (data.created_section_id = the new frame record); a skip (`caller_saved_first`,
*   `earlier_creation`, `in_flight_creation`); or the save's failure. Open the
*   editor only on `!request_failed && !request_skipped`.
*/
component_dataframe.prototype.create_new_section = async function(options) {

	const self = this

	// Save-then-attach: flush the caller's pending changes first (they mint the
	// item ids the pairing needs), then skip — see the rule above.
	const caller = self.caller
	if (caller?.data?.changed_data?.length) {
		await caller.change_value({
			changed_data	: caller.data.changed_data,
			refresh			: true
		})
		console.warn('create_new_section: caller pending changes were saved first; attach aborted (re-rendered with real item ids). Repeat the action.')
		return client_skipped('caller_saved_first')
	}

	const target_section_tipo = self.request_config_object.sqo.section_tipo[0].tipo

	// ONE save: the record and its frame locator commit together, or neither does.
	const data = clone(self.data || {})
	data.changed_data = [{
		action	: 'add_new_element',
		id		: null,
		value	: target_section_tipo
	}]
	const api_response = await request_once(
		'dataframe.add_new_element|' + self.id_base + '|' + String(options?.data?.id_key),
		{
			body	: {
				action	: 'save',
				source	: create_source(self, null),
				data	: data
			},
			// the automatic settle found the frame a lost answer had created
			on_settled	: () => refresh_after_settle(self)
		}
	)
	// a double click: the first gesture creates and opens it
	if (is_in_flight_creation(api_response)) {
		return client_skipped('in_flight_creation')
	}
	if (request_failed(api_response)) {
		// a SERVER refusal (perm.denied, request.invalid_source, the frame cap …):
		// ONE toast, nothing opened — as the portal's add_new_element. The page
		// listener dispatches it page_scope:false with no wrapper, which for a
		// page-panel code (perm.* → no_access_page) draws NOTHING; a code the
		// policy already toasts hits deduped_toast. A local outcome sent nothing
		// and has no server message to show.
		if (!sent_nothing(api_response)) {
			await handle_api_error(api_response.error, {wrapper: null})
		}
		return api_response
	}
	// the HELD earlier creation (RCY-288): its datum is the slot as it stood then —
	// re-read the current state; this gesture created nothing
	if (is_earlier_creation(api_response)) {
		await self.refresh({destroy : false, build_autoload : true})
		return client_skipped('earlier_creation')
	}
	await self.refresh({
		destroy				: false,
		build_autoload		: true,
		tmp_api_response	: api_response
	})

	return api_response
}//end  create_new_section



/**
* GET_RATING
* Resolves the rating value for the first frame entry held by this dataframe slot.
*
* A "rating" is a `component_radio_button` ddo whose `role` property is set to
* `"rating"` inside the slot's `request_config.hide.ddo_map`.  The ddo lives in
* `hide` (not `show`) so the rating component is loaded silently for display
* purposes without being surfaced as an interactive field in the frame modal.
*
* The resolved value is the datum entry from `self.datum.data` that matches the
* rating ddo's tipo and the first entry's (section_tipo, section_id).  Callers
* (typically the frame-button render view) use the returned datum to read the
* rating's datalist label and colour for painting the button.
*
* Returns `null` when:
*  - No `role:"rating"` ddo exists in the hide ddo_map (slot not configured for rating).
*  - `self.data.entries` is empty (no frame record is attached to this item yet).
*  - No matching datum is found in `self.datum.data` (frame section loaded but rating
*    component has no saved value yet).
*
* (!) `self.datum.data` is the flat relations / data bag loaded by the parent
* section record; it is NOT the dataframe's own data. Filtering by (tipo,
* section_tipo, section_id) is required to scope the lookup to the right frame entry
* among potentially many frames attached to different items in the same record,
* and by `row_section_id` to scope it to this slot's own listed row (a TM history
* list emits the same frame target once per row, each as of that row).
*
* When several datum items match (the rating emitted once per ddo naming it, e.g.
* 'edit' + 'solved'), `pick_rating_item` prefers the ddo's mode and a datalist.
*
* @returns {Object|null} The matching datum entry (carrying tipo, section_tipo,
*   section_id, and the rating value), or null if the rating cannot be resolved.
*/
component_dataframe.prototype.get_rating = function() {

	const self = this

	// Look for the rating ddo in the hidden ddo_map of the slot's request_config.
	// Fall back to an empty array so the find() below returns undefined cleanly.
	const ddo_map = self.request_config_object?.hide?.ddo_map || []

	const rating_ddo = ddo_map.find(el => el.role === 'rating')

	if(!rating_ddo){
		return null
	}

	// entries: the array of pairing locators held by this slot for the current item.
	// Only the first entry is used — a single slot holds at most one frame record per item.
	const entries = self.data.entries || []

	if(entries.length >= 1){

		// Use the first entry's (section_tipo, section_id) as the frame target coordinates.
		// The rating component's data lives inside that target section record.
		const locator = entries[0]

		// row — the listed row that owns this slot (the server stamps it on the frame item
		// and on every frame child: row_section_id). The datum is the LIST's, shared by every
		// row, and the same frame target can be emitted once PER ROW with a different value:
		// a time machine history list reads each row's frame children AS OF that row
		// (WC-2026-09-29-tm-preview-frame-children-as-of). Without this key every row linking
		// the same target showed the first-emitted row's rating.
		const row_section_id = self.data.row_section_id

		// Scan the parent datum bag for a data entry that:
		//  - belongs to the rating component (rating_ddo.tipo)
		//  - is scoped to this dataframe slot (from_component_tipo === self.tipo)
		//  - belongs to the first frame entry (section_tipo + section_id match)
		//  - belongs to this slot's row (row_section_id), when both sides carry it
		const candidates = self.datum.data.filter(el =>
			el.tipo === rating_ddo.tipo
			&& el.from_component_tipo === self.tipo
			&& el.section_tipo === locator.section_tipo
			&& same_section_id(el.section_id, locator.section_id)
			&& (
				row_section_id===undefined || row_section_id===null
				|| el.row_section_id===undefined || el.row_section_id===null
				|| same_section_id(el.row_section_id, row_section_id)
			)
		)
		return pick_rating_item(candidates, rating_ddo.mode)
	}

	return null
}//end get_rating



/**
* PICK_RATING_ITEM
* Chooses, among the datum items that are this slot's rating (same tipo, frame
* target and row), the one the chip can paint: the one carrying a `datalist`.
*
* The server may emit the rating component MORE THAN ONCE per frame target —
* one item per ddo that names it (WC-2026-08-05-multi-engine-ddo-expansion):
* e.g. the show ddo in mode 'edit' (with datalist) and the hide `role:"rating"`
* ddo in mode 'solved' (which a server may emit WITHOUT a datalist). Their order in the shared datum is not a
* contract (a refresh merged by update_datum used to append new items REVERSED),
* so taking the first match painted from a datalist-less item and threw.
*
* Order of preference:
*  1. an item in the ddo's own mode (when the ddo declares one) with a datalist
*  2. any matching item with a datalist
*  3. the first item in the ddo's mode, else the first match (the entries are the
*     same stored value; the view guards the missing datalist)
*
* @param {Array<Object>} candidates - matching datum items, datum order
* @param {string|undefined} mode - the rating ddo's declared mode
* @returns {Object|undefined} the chosen item, undefined when there is none
*/
const pick_rating_item = function(candidates, mode) {

	const has_datalist	= el => Array.isArray(el.datalist)
	const in_mode		= mode
		? candidates.filter(el => el.mode === mode)
		: candidates

	return in_mode.find(has_datalist)
		?? candidates.find(has_datalist)
		?? in_mode[0]
		?? candidates[0]
}//end pick_rating_item



// @license-end
