// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0


/**
* DRAG_AND_DROP
* HTML5 drag-and-drop event handlers for the ts_object (thesaurus/ontology) tree.
*
* This module exports five named functions that are wired to the native browser
* drag events on each `wrap_ts_object` DIV inside `render_wrapper` (see
* `view_default_edit_ts_object.js`). Only descriptor nodes (is_descriptor===true)
* receive these listeners; non-descriptor (ND) nodes are excluded at attachment time.
*
* Two drop scenarios are handled by `on_drop`:
*   1. "Default" — inter-thesaurus move: the dragged term's ts_object instance is
*      relocated under a new parent within the same thesaurus/ontology tree by
*      calling `ts_object.prototype.swap_parent`.
*   2. "External caller" — e.g. tool_cataloging drops a cataloguing record onto a
*      thesaurus term node: a new child section is created via
*      `ts_object.prototype.add_child`, then the originating component is updated
*      through an `event_manager.publish` event keyed `ts_add_child_<caller_name>`.
*
* The `event_handle` DOM property is a temporary flag set on the `wrap_ts_object`
* element by the drag-icon `mousedown` listener in `render_wrapper`. It acts as a
* gate in `on_dragstart`: a drag is only initiated when the user presses the
* dedicated drag-handle icon; clicking elsewhere on the term row leaves the
* event_handle null and cancels the drag via `event.preventDefault()`.
*
* Any other payload is refused before anything is created (`term_drop_kind`,
* RCX-169): other drag sources on the same page (portal rows, coins) put JSON
* in text/plain too.
*
* Exports: on_dragstart, on_dragend, on_drop, on_dragover, on_dragleave,
* term_drop_kind, parse_term_drop, get_move_payload
*/

// imports
	import {get_instance_by_id} from '../../common/js/instances.js'
	import {dd_request_idle_callback} from '../../common/js/events.js'
	import {event_manager} from '../../common/js/event_manager.js'
	import {find_up_tag} from '../../common/js/utils/util.js'
	import {response_data} from '../../common/js/api_error.js'
	import {is_earlier_creation} from '../../common/js/unknown_outcome.js'



/**
* ON_DRAGSTART
* Initiates a thesaurus term drag operation and serialises the drag payload.
*
* The handler is attached to the `wrap_ts_object` DIV (the outer wrapper of each
* tree row). Because `dragstart` bubbles, `event.target` here IS the
* `wrap_ts_object` element — NOT the inner drag-handle icon that originally fired.
*
* The `event_handle` DOM property acts as a guard: it is set to a truthy value only
* when the user presses the dedicated drag-icon (mousedown in `render_wrapper`).
* If the user drags from anywhere else on the row the property is null/falsy, and
* this handler cancels the operation via `event.preventDefault()` and returns.
*
* When dragging is allowed the payload is JSON-stringified and stored in
* `dataTransfer` as `text/plain`.  The payload shape is:
* ```json
* {
*   "source_type"       : "default",
*   "moving_instance_id": "<ts_object instance id>",
*   "parent_instance_id": "<caller ts_object instance id | undefined>"
* }
* ```
* `parent_instance_id` may be undefined when `self.caller` has no `id` (e.g. the
* dragged node is a root attached directly to an area_thesaurus).
*
* @param {Object}    self  - The ts_object instance being dragged.
* @param {DragEvent} event - Native browser dragstart event fired on the wrap_ts_object DIV.
* @returns {void}
*/
export const on_dragstart = function(self, event) {
	event.stopPropagation()

	// wrap_ts_object. Find parent wrapper. Note that 'ts_object' is not an instance
	const wrap_ts_object = event.target

	// event_handle (it's activated on user mousedown drag icon)
	const event_handle = wrap_ts_object.event_handle

	// if not event_handle
	if (!event_handle) {
		event.preventDefault();
		return
	}

	// if event_handle set to move
	event.dataTransfer.effectAllowed = 'move';

	// Transfer data as JSON stringified string
	event.dataTransfer.setData('text/plain', get_move_payload(self));
}//end on_dragstart



/**
* GET_MOVE_PAYLOAD
* The 'move' payload of a term, shared by the drag and its touch twin (touch_pick).
* @param {Object} self - The ts_object instance being moved.
* @returns {string} JSON string read by on_drop
*/
export const get_move_payload = function(self) {
	return JSON.stringify({
		source_type			: 'default',
		moving_instance_id	: self.id, // moving instance is self
		parent_instance_id	: self.caller?.id // parent is the current caller
	})
}//end get_move_payload



/**
* ON_DRAGEND
* Cleans up ts_object drag state when a drag sequence completes.
*
* Called regardless of whether the drop was accepted or cancelled (native browser
* behaviour). Resets the two mutable drag-state properties on the ts_object
* instance so that a subsequent drag always starts from a clean slate:
*   - `self.target` is reset to false (no active drop target)
*   - `self.source` is reset to null (no dragged node)
*
* `event_handle` on the `wrap_ts_object` DOM element is nulled out by the dragend
* listener in `render_wrapper` before this function is called, so no cleanup is
* needed here.
*
* @param {Object}    self  - The ts_object instance whose drag has ended.
* @param {DragEvent} event - Native browser dragend event.
* @returns {void}
*/
export const on_dragend = function(self, event) {
	event.preventDefault()
	event.stopPropagation()

	// target set as false
	self.target = false;

	// source. set as blank
	self.source = null;
}//end on_dragend



/**
* LINK GUARDS (RCX-169 class)
* A 'link' drop births the term (add_child) BEFORE the caller's handler links
* the record into it. A handler that then bails out — a tool without its
* config — leaves an EMPTY term in the thesaurus that nobody asked for. So the
* caller that links states what it can link, and a drop it cannot link is
* refused BEFORE add_child, like a foreign payload. A caller with no guard
* cannot link at all.
* caller_name → (link) => boolean, link: {locator, target}
*/
const term_link_guards = new Map()

/**
* REGISTER_TERM_LINK_GUARD
* @param {string} caller_name - the `ts_add_child_<caller_name>` handler's name
* @param {function} guard - ({locator, target}) => true when the handler can link it.
*   target: {section_tipo} the section the term would be created in (RCZ-228: without
*   it the guard could not see a section that does not store the link)
* @returns {function} release: removes THIS guard (a later registration stays)
*/
export const register_term_link_guard = function(caller_name, guard) {
	term_link_guards.set(caller_name, guard)
	return () => {
		if (term_link_guards.get(caller_name)===guard) {
			term_link_guards.delete(caller_name)
		}
	}
}//end register_term_link_guard



/**
* TERM_DROP_KIND
* The ONLY two payload shapes a term accepts (RCX-169). Every other drag source
* on the page (a portal row reorder, a coin tile, a section-list record) puts
* JSON in text/plain too, and a drop that births a record cannot be undone in
* the tree — so anything that is not one of these is refused BEFORE add_child:
*   'move' — a tree term (on_dragstart: source_type 'default');
*   'link' — a tool row naming the tool whose `ts_add_child_<caller>` handler
*            links the record into the new term (get_row_transfer_data with a
*            caller_name), carrying the locator it links, never a portal row
*            (`kind`), only while that handler is subscribed, and only when
*            the caller's link guard (register_term_link_guard) says it can
*            link that record.
* @param {*} payload - the parsed text/plain data
* @param {{section_tipo:string}|null} [target=null] - the term dropped on: a new term is
*   created in ITS section (the guard judges it)
* @returns {'move'|'link'|null} null: foreign, refuse
*/
export const term_drop_kind = function(payload, target=null) {
	if (!payload || typeof payload!=='object' || Array.isArray(payload)) {
		return null
	}
	if (payload.source_type==='default') {
		return 'move'
	}
	if (payload.kind!==undefined) {
		return null // a portal row (PORTAL_ROW_KIND) or another typed payload
	}
	const caller	= payload.caller
	const locator	= payload.locator
	if (typeof caller!=='string' || caller.length===0) {
		return null
	}
	if (!locator || typeof locator!=='object'
		|| typeof locator.section_tipo!=='string' || locator.section_tipo.length===0
		|| (locator.section_id ?? '')==='') {
		return null
	}
	if (event_manager.get_event_count(`ts_add_child_${caller}`) < 1) {
		return null // nobody would link the record: the new term would stay empty
	}
	const guard = term_link_guards.get(caller)
	if (typeof guard!=='function' || guard({ locator, target })!==true) {
		return null // the handler could not link it: the new term would stay empty
	}
	return 'link'
}//end term_drop_kind



/**
* PARSE_TERM_DROP
* @param {string|null} data - text/plain drag data / a touch_pick peek
* @returns {*} the parsed payload, or null when it is not JSON
*/
export const parse_term_drop = function(data) {
	if (typeof data!=='string' || data.length===0) {
		return null
	}
	try {
		return JSON.parse(data)
	} catch (error) {
		return null
	}
}//end parse_term_drop



/**
* ON_DROP
* Handles a drop event on a thesaurus tree node and dispatches to one of two flows.
*
* This is an async handler because both dispatch paths ultimately await server calls.
* The `wrap_ts_object` parameter is the target element that received the drop — it is
* passed explicitly (not derived from event.target) because the listener in
* `render_wrapper` already holds a stable reference to it.
*
* Flow 1 — default (source_type === 'default'):
*   The dragged term is being re-parented within the same thesaurus/ontology tree.
*   Both the moving instance (`moving_instance_id`) and its old parent instance
*   (`parent_instance_id`) are resolved from the global instances map.  If either
*   lookup fails, the drop is aborted with an error log.
*   `self.swap_parent()` is then called, with `self` acting as the new target parent;
*   it handles the server update, old-parent child list refresh, and new-parent child
*   list update.
*
* Flow 2 — external caller (source_type !== 'default', e.g. tool_cataloging):
*   An external component is dropping an item onto a thesaurus node to create a new
*   child term and link the component to it.  The drop target's `section_tipo`,
*   `section_id`, and `children_tipo` are read from the node's dataset.
*   `self.add_child()` is awaited to create the new section on the server.  If the
*   `data_transfer_json.caller` field is present the handler also resolves the parent
*   instance from `wrap_ts_object.dataset.id`, then publishes an
*   `event_manager` event named `ts_add_child_<caller_name>` with:
*   - `locator`        {Object}   — component locator from the data transfer payload
*   - `new_ts_section` {Object}   — `{section_id, section_tipo}` of the new child
*   - `callback`       {Function} — called by the subscriber; inside it, the parent
*                                   ts_object triggers a children-state refresh via
*                                   `dd_request_idle_callback` to avoid blocking the
*                                   drop animation frame.
*
* The `drag_over` CSS class is removed from `wrap_ts_object` at entry, before any
* async work, so the visual hover highlight is cleared immediately on drop.
*
* (!) The `button_obj` navigation in flow 2 (`wrap_target.firstChild?.firstChild`)
* relies on a stable DOM structure inside the drop target. If `render_wrapper`
* internals change this path will silently return false.
*
* @param {Object}      self           - The ts_object instance acting as the drop target.
* @param {DragEvent}   event          - Native browser drop event.
* @param {HTMLElement} wrap_ts_object - The wrap_ts_object DIV element that received the drop.
* @returns {Promise<boolean>} true on a successful default-flow re-parent; false on any error or unhandled path.
*/
export const on_drop = async function(self, event, wrap_ts_object) {
	event.preventDefault();
	event.stopPropagation();

	// Remove 'drag_over' class from the target element.
	wrap_ts_object.classList.remove('drag_over');

	try {

		const data_transfer_string	= event.dataTransfer.getData('text/plain');
		const data_transfer_json	= parse_term_drop(data_transfer_string);

		// only the two known shapes (RCX-169): a foreign payload never births a term
		const drop_kind = term_drop_kind(data_transfer_json, {section_tipo : self.node?.dataset?.section_tipo})
		if (drop_kind===null) {
			console.warn('[ts_object.on_drop] Refused a foreign drop payload (not a tree move nor a linked tool row).', data_transfer_json);
			return false
		}

		if (drop_kind==='move') {

			// default scenario, dragging from self thesaurus / ontology

			// data_transfer vars
			const moving_instance_id	= data_transfer_json.moving_instance_id
			const old_parent_id			= data_transfer_json.parent_instance_id

			// Get moving_instance
			const moving_instance = get_instance_by_id( moving_instance_id )
			if (!moving_instance) {
				console.error('[ts_object.on_drop] No moving_instance found in instances map cache.', moving_instance_id);
				return false;
			}

			// Get old_parent_instance
			const old_parent_instance = get_instance_by_id( old_parent_id )
			if (!old_parent_instance) {
				console.error('[ts_object.on_drop] No old_parent_instance found in instances map cache.', old_parent_id);
				return false;
			}

			// swap_parent from self (target_instance)
			// this function already refresh the moving instance to display
			// updated information about order etc.
			const result = await self.swap_parent({
				moving_instance,
				old_parent_instance
			});

			return result
		}else{

			// tool_cataloging and similar using event dataTransfer case

			const wrap_target = self.node

			// short vars
			const section_id	= wrap_target.dataset.section_id
			const section_tipo	= wrap_target.dataset.section_tipo
			const children_tipo	= wrap_target.dataset.children_tipo

			// Find the button that triggers adding a child.
			// add children, create new section and his node in the tree
			// go deep in the tree to point base to get back into the wrap by the add_child method
			// (it will use parentNode.parentNode to find the wrap)
			const button_obj = wrap_target.firstChild?.firstChild
			if (!button_obj) {
				console.warn('[ts_object.onDrop] Could not find the add child button in the target.');
				return false;
			}
			// Set the mode for adding the child, based on whether it's a root element.
			button_obj.dataset.mode = self.is_root( section_tipo ) // hierarchy1
				? 'add_child_from_hierarchy'
				: 'add_child';

			// Initiate the add_child operation.
			const response = await self.add_child({
				section_tipo	: section_tipo,
				section_id		: section_id
			});

			 // Handle the response from add_child. Caller e.g. 'tool_cataloging'
			// (term_drop_kind 'link' guarantees caller + locator)
			{

				// new_section_id . Generated as response by the trigger add_child
				const new_section_id = response_data(response)
				if(!new_section_id){
					console.error('[ts_object.onDrop] add_child did not return a new section ID.');
					return false;
				}

				const parent_id = wrap_ts_object.dataset.id
				const parent_instance = get_instance_by_id(parent_id)
				if (!parent_instance) {
					console.error('[ts_object.onDrop] No parent_instance found in instances map cache.', parent_id);
					return false;
				}

				// Show the new term NOW, whatever the caller's handler does: a
				// handler that bails out (e.g. a tool without its config) never
				// calls the callback below, and the created term must not stay
				// invisible until a reload (RCX-169)
				dd_request_idle_callback(
					async () => {
						await parent_instance.update_children_state({
							fetch_data: true,
							render: true,
							refresh_content: true,
							show_children: true
						})
					}
				)

				// the term is the EARLIER attempt's (a replayed '+' hold, RCY-288
				// review): shown above, but the drop's locator is never written into
				// it — the operator may have catalogued it since. The notice said
				// this action created nothing; the repeated drop creates anew.
				if (is_earlier_creation(response)) {
					return false;
				}

				const caller_name	= data_transfer_json.caller
				const locator		= data_transfer_json.locator

				// Publish an event to update the component used as term in the new section
				event_manager.publish(`ts_add_child_${caller_name}`, {
					locator			: locator,
					new_ts_section	: {
						section_id : new_section_id,
						section_tipo : section_tipo
					},
					callback : async (api_response) => {
						// Refresh parent_instance to display the newly added child
						dd_request_idle_callback(
							async () => {
								await parent_instance.update_children_state({
									fetch_data: true,
									render: true,
									refresh_content: true,
									show_children: true
								})
							}
						)
					},
					// the handler could not link: the term this drop created is empty.
					// Removes it and shows the node again (RCZ-228)
					discard : async () => {
						const deleted = await self.delete_term_record({
							section_tipo	: section_tipo,
							section_id		: new_section_id
						})
						await parent_instance.update_children_state({
							fetch_data: true,
							render: true,
							refresh_content: true,
							show_children: true
						})
						return deleted
					}
				});
			}
		}

	} catch (e) {
		console.error('Failed to parse JSON data:', e);
	}


	return false;
}//end on_drop



/**
* ON_DRAGOVER
* Allows a dragged term to be dropped on the current node and marks it visually.
*
* Called repeatedly while the pointer moves over the target element. The early
* return on `drag_over` already being set avoids redundant classList mutations on
* every pointermove tick, which keeps the handler cheap.
*
* The `find_up_tag` utility walks up the DOM from `event.target` (which may be a
* deeply-nested child of the row) to locate the `wrap_ts_object` ancestor.
*
* `event.preventDefault()` is required by the HTML5 drag-and-drop spec to signal
* that this element accepts drops; without it, the browser will show a "not allowed"
* cursor and `on_drop` will never fire.
*
* @param {Object}    self  - The ts_object instance over which the pointer is moving.
* @param {DragEvent} event - Native browser dragover event.
* @returns {void|boolean} Returns false early when drag_over is already active (no-op).
*/
export const on_dragover = function(self, event) {
	event.preventDefault();
	event.stopPropagation();

	// wrap_ts_object. Find parent wrapper. Note that 'ts_object' is not an instance
	const wrap_ts_object = find_up_tag(event.target, 'wrap_ts_object')
	if (wrap_ts_object.classList.contains('drag_over')) {
		return false
	}

	// dataTransfer
	event.dataTransfer.dropEffect = 'move'; // See the section on the DataTransfer object.

	// Add drag_over class
	wrap_ts_object.classList.add('drag_over')
}//end on_dragover



/**
* ON_DRAGLEAVE
* Removes the visual drop-target highlight when the drag pointer exits the node.
*
* The `drag_over` CSS class is removed unconditionally when the pointer truly leaves
* the `wrap_ts_object` element.  If the class was not present (e.g. the leave fired
* for a child element that did not trigger `on_dragover`), the handler falls back to
* `event.preventDefault()` to stay in a consistent drag-protocol state.
*
* (!) `dragleave` fires for EVERY child boundary crossing, not only when the pointer
* exits the outer wrapper.  Calling `find_up_tag` here re-anchors the check to the
* `wrap_ts_object` ancestor so that crossing inner borders does not spuriously strip
* the highlight.  A full enter/leave counter-based solution is not used; the current
* approach is "good enough" for the thesaurus tree row size.
*
* @param {Object}    self  - The ts_object instance the pointer is leaving.
* @param {DragEvent} event - Native browser dragleave event.
* @returns {void}
*/
export const on_dragleave = function(self, event) {
	event.stopPropagation();

	// wrap_ts_object. Find parent wrapper. Note that 'ts_object' is not an instance
	const wrap_ts_object = find_up_tag(event.target, 'wrap_ts_object')

	// Remove drag_over class
	if (wrap_ts_object.classList.contains('drag_over')) {
		wrap_ts_object.classList.remove('drag_over')
	}else{
		event.preventDefault();
	}
}//end on_dragleave



// @license-end
