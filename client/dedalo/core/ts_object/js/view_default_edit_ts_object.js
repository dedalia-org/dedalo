// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL, get_current_url_vars */
/*eslint no-undef: "error"*/



/**
* VIEW_DEFAULT_EDIT_TS_OBJECT
*
* View layer for a single thesaurus/ontology node (ts_object) in edit mode.
* This module owns the DOM construction and event wiring for the full
* ts_object rendering cycle: the outer wrapper, its content row, child
* container, drag-and-drop chrome, expand/collapse arrow, and paginated
* child loading.
*
* Exported symbols consumed by ts_object.js:
*   - view_default_edit_ts_object   constructor stub (no-op; presence signals "view loaded")
*   - render_children               bound as ts_object.prototype.render_children
*   - render_child                  builds one child ts_object instance + its DOM node
*   - render_link_children          creates the expand-arrow element and wires its toggle
*
* DOM hierarchy produced by render():
*   wrap_ts_object                  (div, dataset: section_tipo / section_id / id)
*     content_data                  (div, built by get_content_data)
*       id_column_content           (from render_id_column: add / drag / delete / order / edit buttons)
*       elements_container          (div, class includes caller.model)
*         [ts_line nodes]           (from render_ts_line: term text, arrow, indexation badges, etc.)
*       data_container              (div, hidden initially; component editors mount here)
*       indexations_container       (div, hidden initially; indexation grid mounts here)
*       nd_container                (div, hidden initially; non-descriptor children; descriptor nodes only)
*     children_container            (div, hidden; descriptor nodes only)
*       [wrap_ts_object …]          (recursive ts_object children)
*
* State contract:
*   - is_open is the single source of truth (owned by ts_object.set_open).
*     This view only reads is_open; it never writes it except via the
*     set_open / sync_open_dom entry points.
*   - children_container / data_container / indexations_container / nd_container
*     are DOM pointer properties set on the ts_object instance so that sibling
*     modules (render_ts_line, ts_object) can reach them without querying the DOM.
*/

// imports
	import {a11y} from '../../common/js/a11y.js'
	import {data_manager} from '../../common/js/data_manager.js'
	import {dd_request_idle_callback, when_in_viewport } from '../../common/js/events.js'
	import {create_row_window} from '../../common/js/row_window.js'
	import * as touch_pick from '../../common/js/touch_pick.js'
	import {ui} from '../../common/js/ui.js'
	import {ts_object} from '../../ts_object/js/ts_object.js'
	import {
		on_dragend,
		on_dragleave,
		on_dragover,
		on_dragstart,
		on_drop,
		parse_term_drop,
		term_drop_kind
	} from './drag_and_drop.js'
	import {render_id_column} from './render_ts_id_column.js'
	import {render_ts_line} from './render_ts_line.js'
	import {merge_children_page, sibling_key, sibling_ranks} from './sibling_order.js'



/**
* VIEW_DEFAULT_EDIT_TS_OBJECT
* Manages the component's logic and appearance in client side
*/
export const view_default_edit_ts_object = function() {

	return true
}//end view_default_edit_ts_object



/**
* RENDER
* Entry point for a full ts_object DOM render.
*
* Accepts a `render_level` option that controls how much work is done:
*   - 'content'  — return only the content_data fragment (skips wrapper +
*                  children_container). Used by common.prototype.refresh when
*                  it needs to swap in-place without recreating the outer shell.
*   - 'full'     — (default) build the complete subtree: wrapper → content_data
*                  → children_container (descriptor nodes) and, if the node was
*                  previously open, trigger a non-blocking re-open to reload
*                  its children (is_open continuity after a full re-render).
*
* Side effects on `self`:
*   - self.node is NOT set here; that pointer is set by common.prototype.render
*     after it receives the returned wrapper.
*   - self.children_container is set on the instance for descriptor nodes.
*   - self.is_open is NOT touched: the flag is the single source of truth owned
*     by ts_object.set_open(); this function only reads it.
*
* @param {Object} self - ts_object instance whose properties drive the render.
* @param {Object} options - Render options.
* @param {string} [options.render_level='full'] - 'full' or 'content'.
* @returns {Promise<HTMLElement|DocumentFragment>} wrapper (full) or content_data fragment (content).
*/
view_default_edit_ts_object.render = async function(self, options) {

	// options
		const render_level = options.render_level || 'full'

	// content_data
	// Note: is_open is NOT reset here. The flag is the single source of truth
	// owned by ts_object.set_open(); render only projects it (see below).
		const content_data = get_content_data(self, render_level)
		if (render_level==='content') {
			return content_data
		}

	// wrapper. ts_object wrapper
		const wrapper = render_wrapper(self)
		wrapper.content_data = content_data

		// add content_data
		wrapper.appendChild(content_data)

	// children container
		if ( self.is_descriptor===true ) {
			self.children_container = ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'children_container hide',
				parent			: wrapper
			})

			// is_open continuity. A full re-render created a fresh (empty)
			// container: when the node was open, reload and show its children
			// (async on purpose: do not block the render of this node)
			if (self.is_open===true) {
				self.set_open(true, {persist: false})
				.catch((error) => {
					console.error('[render] Error restoring open children:', self.ts_id, error);
				})
			}
		}//end if (is_descriptor===true)


	return wrapper
}//end render



/**
* GET_CONTENT_DATA
* Assembles the inner content row for one ts_object node into a single
* `content_data` div.
*
* The layout inside content_data (left→right):
*   id_column_content  — action icons (add / drag / delete / order / edit)
*   elements_container — ts_line (term text, expand arrow, indexation badge, etc.)
*   data_container     — initially empty; receives component editors on demand
*   indexations_container — initially hidden; receives indexation grid on demand
*   nd_container       — initially hidden; non-descriptor (ND) children (descriptor nodes only)
*
* Pointer side effects on `self`:
*   self.data_container, self.indexations_container, self.nd_container
*   are set here so that other modules can reach these nodes without a DOM
*   query. (!) Order matters: render_ts_line reads self.indexations_container
*   but is called BEFORE that div is appended, so render_ts_line must look
*   up self.indexations_container at event-time, not at construction-time.
*
* @param {Object} self - ts_object instance.
* @param {string} render_level - 'full' | 'content'
* @returns {HTMLElement} content_data div containing the full content row.
*/
const get_content_data = function(self, render_level) {

	const fragment = new DocumentFragment()

	// id column . id column content (icons for edit, delete, drag, order)
		const id_column_node = render_id_column(self)
		fragment.appendChild(id_column_node)

	// elements container . ts_line (term, buttons, indexations, arrow children, etc.)
		const elements_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: ['elements_container',self.caller?.model].join(' '),
			parent			: fragment
		})
		// Add elements_container > ts_line_node
		const ts_line_node = render_ts_line(self)
		elements_container.appendChild(ts_line_node)

	// data container. Elements data container (component editions place)
		// A content render keeps it: an open editor may hold text not stored (RDA-918)
		const data_container = kept_container(self, 'data_container', render_level)
			|| ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'data_container'
			})
		fragment.appendChild(data_container)
		// set pointer
		self.data_container = data_container

	// indexations container
		const indexations_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'indexations_container hide',
			parent			: fragment
		})
		// Set pointer
		self.indexations_container = indexations_container

	// nd_container. No descriptors container
		if ( self.is_descriptor===true ) {
			// A content render keeps the panel: like children_container it holds
			// child NODES, which only render_children draws (RDA-1218)
			const nd_container = kept_container(self, 'nd_container', render_level)
				|| ui.create_dom_element({
					element_type	: 'div',
					class_name		: 'nd_container hide'
				})
			fragment.appendChild(nd_container)
			// Set pointer
			self.nd_container = nd_container
		}

	// content_data div
		const content_data = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'content_data'
		})
		content_data.appendChild(fragment)


	return content_data
}//end get_content_data



/**
* KEPT_CONTAINER
* @param {Object} self - ts_object instance.
* @param {string} name - the instance's pointer to the container
* @param {string} render_level - 'full' | 'content'
* @returns {HTMLElement|null} the container on screen, on a content render
*/
const kept_container = function(self, name, render_level) {

	return render_level==='content' ? (self[name] || null) : null
}//end kept_container



/**
* RENDER_CHILDREN
* Renders DOM nodes for a list of child terms into the ts_object's
* children_container (and nd_container for non-descriptors).
*
* This function is bound to ts_object.prototype.render_children and called
* with `this` pointing to the parent ts_object instance:
*   await self.render_children({ clean_children_container, children_data })
*
* Data contract for `children_data`:
*   {
*     ar_children_data : Array<Object>  — list of child node descriptors
*     pagination       : {
*       total  : number,  — total matching children on the server
*       limit  : number,  — page size used in the last request
*       offset : number   — starting offset of the last page
*     }
*   }
*
* Each element in ar_children_data is a ts_object data descriptor returned
* by dd_ts_api::get_children_data, e.g.:
*   {
*     section_tipo          : 'hierarchy1',
*     section_id            : '66',
*     is_descriptor         : true,
*     has_descriptor_children: false,
*     order                 : 2,
*     ts_id                 : 'hierarchy1_66',
*     ts_parent             : 'hierarchy1_1',
*     ar_elements           : [{ type:'term', tipo:'hierarchy5', value:'Spain', model:'component_input_text' }]
*   }
*
* Stale-child cleanup (clean_children_container === true):
*   Before emptying the container, every cached child ts_object instance
*   is destroyed via destroy(delete_self=true, delete_dependencies=true,
*   remove_dom=false) — the DOM is then wiped by the container clear.
*   Fresh instances are created by render_child on the next loop.
*
* Recursion guard:
*   Children with the same section_tipo + section_id as the parent are
*   silently skipped to prevent infinite DOM recursion.
*
* Pagination:
*   When `children_data.pagination` indicates more records exist beyond the
*   current page, `render_ts_pagination` is scheduled via
*   dd_request_idle_callback → requestAnimationFrame to append a "Show more"
*   button without blocking the current paint.
*
* Fragment strategy:
*   All rendered nodes are collected into two DocumentFragments
*   (children_fragment for descriptors, nd_fragment for non-descriptors) and
*   appended synchronously after the loop. This ensures callers that await
*   this promise see the children already in the DOM, with a single reflow.
*
* @param {Object} options
* @param {boolean} [options.clean_children_container=false] - When true, destroys stale
*   child instances and empties the containers before rendering. Use true when
*   replacing content (reload); false when the level GREW (pagination page):
*   children_data is the whole merged level either way.
* @param {Object} options.children_data - Children data object (see above). Required.
* @returns {Promise<boolean>} Resolves true on success, false on any recoverable error.
*/
export const render_children = async function(options) {
	if(SHOW_DEBUG===true) {
		console.warn('-> render_children:', this.section_tipo, this.section_id, options);
	}

	const self = this
	if (!self) {
		console.error('Invalid call to self from render_children:', this);
		return false
	}

	// options
		const {
			clean_children_container = false,
			children_data
		} = options;

	// Validate essential data
		if (!children_data?.ar_children_data) {
			console.error("[render_children] Error: Children data is missing or malformed.");
			return false;
		}

	// Get children container element. Is the div container inside current ts_object
	// View-layer error policy: recoverable render conditions log and return
	// false; they never throw (data-layer methods are the ones that throw)
		const children_container = self.children_container
		if (!children_container) {
			console.error("[render_children] The children container could not be found.", self);
			return false;
		}

	// Clean children container before build contents
		if (clean_children_container===true) {

			// the previous row window stops first: its observer must not fire a
			// grow into a container that is being emptied
			if (self.row_window) {
				self.row_window.destroy()
			}

			// destroy stale child instances first (recursive: delete_dependencies
			// reclaims the whole open subtree from the instances map and events).
			// Their DOM is removed by the container cleanup below. Fresh instances
			// are re-created by render_child on the next loop.
			const stale_instances = self.ar_instances.filter(el => el.model==='ts_object')
			for (const stale_instance of stale_instances) {
				await stale_instance.destroy(
					true, // delete_self
					true, // delete_dependencies
					false // remove_dom (container cleanup removes it)
				)
			}

			while (children_container.hasChildNodes()) {
				children_container.removeChild(children_container.lastChild);
			}
			// nd container children belong to this node too
			if (self.nd_container) {
				while (self.nd_container.hasChildNodes()) {
					self.nd_container.removeChild(self.nd_container.lastChild);
				}
			}
		}

	// Pagination
		// const pagination = self.children_data.pagination || {}
		const pagination = children_data?.pagination || {}
		// Is paginated resolution (a search-cut level included: see has_more_children)
		const is_paginated = has_more_children(pagination)

	// --------------------------------------------------------------------------------
	// CHILDREN DATA ITERATION
	// --------------------------------------------------------------------------------

	// Partition the children by container, with their virtual_order (children_entries).
	// The descriptor children (and, on the root node, every child) go through a ROW
	// WINDOW over children_container (common/js/row_window.js): at most
	// ROW_WINDOW_MAX_ROWS nodes exist at once, grown as the viewport approaches
	// an edge and released past the other (audit P2-31 / CLI-30 — a node
	// expansion built up to the whole page, 300 terms by default and the
	// ceiling on the post-duplicate refresh, each a registered instance with
	// its own subtree). The first window is materialized SYNCHRONOUSLY with this
	// call: when render_children resolves, the rows in reach are really in the
	// tree. A consumer that needs a specific child in the DOM — search
	// hierarchization, scroll-to-term — goes through `self.reveal_child(ts_id)`.
	// Non-descriptor children (nd_container) are few and rendered eagerly.
	const {windowed, eager} = children_entries(self, children_data)

	// row window over children_container. The level changed under a live window
	// (a "Show more" page): the window takes the new list and keeps its nodes
	if (clean_children_container!==true && self.row_window) {
		await self.row_window.set_items(windowed, entry_key)
		sync_children_order(self)
	}else{
		const row_window = create_row_window({
			owner		: self,
			container	: children_container,
			items		: windowed,
			spacer		: 'block',
			row_height	: 28,
			materialize	: async (entry) => {
				// a child already in the tree (dropped here: swap_parent moved its
				// node) keeps its node, with its open branch
				const live = live_child(self, entry.child_data)
				if (live?.node?.parentNode===children_container) {
					return live.node
				}
				const node_wrapper = await render_child(self, entry.child_data, entry.virtual_order)
				if (!node_wrapper) {
					console.warn('Error. Ignored invalid node wrapper. child_data:', entry.child_data);
					return null
				}
				return node_wrapper
			},
			release		: async (entry) => {
				// the released child leaves with its whole subtree; revealed again,
				// it is rebuilt from its data (closed)
				const instance = live_child(self, entry.child_data)
				if (instance) {
					await instance.destroy(
						true, // delete_self
						true, // delete_dependencies
						true  // remove_dom
					)
				}
			}
		})
		await row_window.fill()
	}

	// non-descriptors: eager, into nd_container (those not there yet)
	const nd_fragment = new DocumentFragment()
	for (const entry of eager) {
		if (clean_children_container!==true && self.nd_container && live_child(self, entry.child_data)?.node?.parentNode===self.nd_container) {
			continue
		}
		const node_wrapper = await render_child(self, entry.child_data, entry.virtual_order);
		if (node_wrapper) {
			nd_fragment.appendChild( node_wrapper )
		}else{
			console.warn('Error. Ignored invalid node wrapper. child_data:', entry.child_data);
		}
	}
	if (nd_fragment.hasChildNodes() && self.nd_container) {
		self.nd_container.appendChild(nd_fragment)
	}

	// --------------------------------------------------------------------------------
	// END CHILDREN DATA ITERATION
	// --------------------------------------------------------------------------------

	// pagination
		if (is_paginated) {
			dd_request_idle_callback(
				() => {
					requestAnimationFrame(
						() => {
							render_ts_pagination({
								self		: self,
								pagination	: pagination
							})
						}
					)
				}
			);
		}

	// Removes arrow spinner if already exists
		const arrow_icon = self.node.querySelector('.loading_spinner');
		if (arrow_icon) {
			arrow_icon.classList.remove('loading_spinner');
		}


	return true
}//end render_children



/**
* CHILDREN_ENTRIES
* A level's children, partitioned by the container they render into, in list order:
* the row window's items and the eager non-descriptors. THE one partition
* (render_children, reveal_child, sync_children_window), and virtual_order comes from
* the one numbering (sibling_order.js sibling_ranks).
* @param {Object} self - the parent ts_object
* @param {Object} children_data - {ar_children_data, out_of_place?}
* @returns {{windowed: Array<Object>, eager: Array<Object>}} {child_data, virtual_order}
*/
const children_entries = function(self, children_data) {

	const ranks		= sibling_ranks(children_data)
	const windowed	= []
	const eager		= []
	for (const child_data of children_data.ar_children_data) {

		// Ignore recursions. A child with the same properties of the parent can destroy the parent instance.
		if (child_data.section_tipo===self.section_tipo && parseInt(child_data.section_id)===parseInt(self.section_id)) {
			console.error('Ignored recursion in children data. ar_children_data:', children_data.ar_children_data);
			continue;
		}

		const list = (child_data.is_descriptor || self.is_root_node) ? windowed : eager
		list.push({
			child_data		: child_data,
			virtual_order	: ranks.get(sibling_key(child_data)) ?? null
		})
	}


	return {windowed, eager}
}//end children_entries



const entry_key = (entry) => sibling_key(entry.child_data)

// the live instance of one child of `self`, if any
const live_child = (self, child_data) => self.ar_instances.find(el =>
	el.model==='ts_object' && el.status!=='destroyed' && sibling_key(el)===sibling_key(child_data)
)



/**
* SYNC_CHILDREN_ORDER
* Projects the held list's order onto the live children: each one's virtual_order
* (what the next order change starts from) and the number it shows.
* @param {Object} self - the parent ts_object
* @returns {boolean}
*/
export const sync_children_order = function(self) {

	const ranks = sibling_ranks(self.children_data)
	for (const child of self.ar_instances || []) {
		if (child.model!=='ts_object' || child.status==='destroyed') {
			continue
		}
		const rank = ranks.get(sibling_key(child))
		if (rank===undefined) {
			continue
		}
		child.virtual_order = rank
		if (child.order_number_link) {
			child.order_number_link.textContent = String(rank)
		}
	}


	return true
}//end sync_children_order



/**
* SYNC_CHILDREN_WINDOW
* After the held list changed (a reorder, a child added or gone): the row window
* takes the list as it is now — the rows on screen keep their nodes and open
* branches, in their new places — and every live child its number. Without it the
* window kept materializing from the list it was created with: a reordered level
* scrolled back into its old order, and a deleted term came back.
* @param {Object} self - the parent ts_object
* @returns {Promise<boolean>}
*/
export const sync_children_window = async function(self) {

	if (self.row_window && self.children_data?.ar_children_data) {
		const {windowed} = children_entries(self, self.children_data)
		await self.row_window.set_items(windowed, entry_key)
	}


	return sync_children_order(self)
}//end sync_children_window



/**
* REVEAL_CHILD
* Makes the child `ts_id` of this node MATERIALIZED — the row window
* re-centres on it when it is out of reach — and resolves its wrapper node, or
* null when it is not a child of this node. The door for every consumer that
* needs a specific child in the DOM (search hierarchization opens branches by
* instance; a windowed container holds only the rows in reach).
*
* Bound to ts_object.prototype.reveal_child.
*
* @param {string} ts_id - `<section_tipo>_<section_id>` of the child.
* @returns {Promise<HTMLElement|null>}
*/
export const reveal_child = async function(ts_id) {

	const self = this

	if (!self.row_window || !self.children_data?.ar_children_data) {
		return null
	}

	// the window's item list — the same partition render_children made
	const {windowed} = children_entries(self, self.children_data)
	const index = windowed.findIndex(entry => entry_key(entry)===ts_id)
	if (index===-1) {
		return null
	}

	return self.row_window.reveal(index)
}//end reveal_child



/**
* RENDER_CHILD
* Creates, builds, and renders a single child ts_object node.
*
* Workflow:
*   1. ts_object.get_instance() is called with the child's key parts. When
*      an instance already exists in the global cache (same node previously
*      rendered), it is returned immediately. Otherwise a fresh instance is
*      created and cached.
*   2. caller is always refreshed on the returned instance to prevent stale
*      parent references after a parent re-render (cache-hit guard).
*   3. The instance is registered in self.ar_instances so that
*      destroy(delete_dependencies=true) on the parent reclaims the whole
*      open subtree.
*   4. build(false) populates instance data (from injected child_data.data
*      or from the API if data is absent).
*   5. render(render_level:'full') produces and returns the wrapper DOM node.
*
* Key parts forwarded to ts_object.get_instance:
*   section_tipo, section_id, children_tipo, target_section_tipo (null),
*   thesaurus_mode, ts_parent (parent's ts_id string).
*
* The `data` property is injected from child_data so that the build step can
* skip an extra API round-trip for freshly loaded children.
*
* @param {Object} self - Parent ts_object instance.
* @param {Object} child_data - Raw child descriptor from ar_children_data
*   (see render_children for the full shape).
* @param {number} virtual_order - 1-based display order of this child within
*   the current page of results.
* @returns {Promise<HTMLElement>} The rendered wrap_ts_object div for the child.
*/
export const render_child = async function(self, child_data, virtual_order) {

	// Creates an ts_object instance for each child
	const ts_object_instance = await ts_object.get_instance({
		// key_parts
		section_tipo			: child_data.section_tipo,
		section_id				: child_data.section_id,
		children_tipo			: child_data.children_tipo,
		target_section_tipo		: null,
		thesaurus_mode			: self.thesaurus_mode,
		ts_parent				: self.section_tipo + '_' + self.section_id,
		// Others
		caller					: self,
		linker					: self.linker, // usually a portal component instance
		thesaurus_view_mode		: self.thesaurus_view_mode,
		mode					: self.mode, // children inherit the parent mode (e.g. 'search')
		is_root_node			: false,
		is_ontology				: self.is_ontology,
		virtual_order			: virtual_order,
		has_descriptor_children	: child_data.has_descriptor_children,
		area_model				: self.area_model,
		ts_id					: child_data.section_tipo + '_' + child_data.section_id,
		data					: child_data // inject data to prevent calculate it again on build
	})

	// cache-hit case: refresh the caller pointer (the cached instance may
	// hold a reference to a previously destroyed parent of the same key)
	ts_object_instance.caller = self

	// register in the standard destroy cascade: destroying the parent
	// (delete_dependencies) now reclaims the whole subtree
	if (!self.ar_instances.includes(ts_object_instance)) {
		self.ar_instances.push(ts_object_instance)
	}

	await ts_object_instance.build(false)

	const node_wrapper = await ts_object_instance.render({
		render_level : 'full'
	})


	return node_wrapper
}//end render_child



/**
* HAS_MORE_CHILDREN
* Whether a children level holds fewer children than its parent has, i.e.
* offers "Show more".
*  - a children-door page ({total, limit, offset}): more when offset + limit
*    is short of total (limit 0 is not a page: an unpaged read held them all);
*  - a SEARCH-CUT level (`cut: true`, open_search_branches, RCY-224): the
*    answer covers the leading `limit` positions — possibly NONE (the node
*    budget refused every sibling but the hit's own path node), and still the
*    rest is the parent's to show. Its limit is the COVERED count, never a
*    page size.
* @param {Object|null} pagination
* @returns {boolean}
*/
export const has_more_children = function(pagination) {
	const total		= Number(pagination?.total) || 0
	const limit		= Number(pagination?.limit) || 0
	const offset	= Number(pagination?.offset) || 0
	if (pagination?.cut===true) {
		return total > offset + limit
	}
	return limit > 0 && (offset + limit) < total
}//end has_more_children



/**
* NEXT_CHILDREN_PAGE
* The pagination "Show more" asks for: the next page from offset + limit.
* A SEARCH-CUT level asks NO page size — its limit counts the positions the
* search answer covered (1, 7, 0 …), not a page: the children door then
* serves its own default page (300, ts_api clampChildrenPagination) from the
* first position not covered, and ECHOES the page size it served — its answer
* is a normal page again (WC-2026-09-04-client-limit-bound addendum, RCY-224).
* Built by value: the received object is the cached children_data.pagination.
* @param {Object} pagination
* @returns {Object}
*/
export const next_children_page = function(pagination) {
	const offset = (Number(pagination?.offset) || 0) + (Number(pagination?.limit) || 0)
	if (pagination?.cut===true) {
		return { total : pagination.total, offset }
	}
	return { ...pagination, offset }
}//end next_children_page



/**
* SHIFT_CHILDREN_PAGE
* The held page after the level gained (+1) or lost (-1) ONE child client-side, in
* place (the page object is the live one the "Show more" button reads).
* `covered`: whether that child stood in the positions already loaded — then the next
* page starts one position further on or back, or it would repeat or SKIP a term and
* the level could never be complete (a reorder is refused on an incomplete list).
* An offset of -1 is legitimate: only offset + limit is ever sent.
* @param {Object|null} pagination
* @param {number} change - 1 | -1
* @param {boolean} covered
* @returns {void}
*/
export const shift_children_page = function(pagination, change, covered) {
	if (!pagination) {
		return
	}
	pagination.total = Math.max(0, (Number(pagination.total) || 0) + change)
	if (covered!==true) {
		return
	}
	if (pagination.cut===true) {
		pagination.limit = Math.max(0, (Number(pagination.limit) || 0) + change)
		return
	}
	pagination.offset = (Number(pagination.offset) || 0) + change
}//end shift_children_page



/**
* RENDER_TS_PAGINATION
* Appends a "Show more" button to the children_container when the server has
* more children than the current page covers.
*
* The button is removed once its page loads successfully. While a load is
* in progress the button acquires the 'loading_spinner' CSS class and any
* further clicks are ignored (in-flight guard).
*
* Pagination object shape (received from the API and stored on the instance):
*   {
*     total  : number,   — total children count on the server
*     limit  : number,   — page size used for the last request
*     offset : number    — starting offset of the last page
*   }
*
* When the "Show more" button is clicked:
*   1. A new pagination object is built with offset += limit.
*      The original object is NOT mutated (built-by-value) because it is the
*      cached children_data.pagination.
*   2. get_children_data fetches the next page (cache: false).
*   3. The page is merged into self.children_data IN STORED ORDER
*      (sibling_order.js merge_children_page): a search-opened level carries the
*      hit past its cut, and the page that holds its position moves it there.
*   4. render_children is called with clean_children_container=false: the row
*      window takes the merged level and keeps the nodes already rendered.
*   5. On success the button removes itself.
*
* @param {Object} options
* @param {Object} options.self - ts_object instance owning the children_container.
* @param {Object} options.pagination - Pagination descriptor from children_data.
* @returns {HTMLElement} The appended "Show more" button div.
*/
const render_ts_pagination = function(options) {

	// options
		const self			= options.self
		const pagination	= options.pagination

	// button_show_more
		const button_show_more = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'button show_more',
			inner_html		: get_label.show_more || 'Show more',
			parent			: self.children_container
		})
		// mousedown event
		const mousedown_handler = (e) => {
			e.stopPropagation()

			// in-flight guard. Ignore further clicks while loading
			if (button_show_more.classList.contains('loading_spinner')) {
				return
			}

			// loading
			button_show_more.classList.add('loading_spinner')

			// next_pagination. Built by value: never mutate the received
			// pagination object (it is the cached children_data.pagination)
			const next_pagination = next_children_page(pagination)

			// children_data - render_children_data from API
			return self.get_children_data({
				pagination	: next_pagination,
				children	: null,
				cache		: false
			})
			.then(function(children_data){

				// Fix children_data: the page joins the held list IN STORED ORDER, and
				// a child held out of its place (a search hit past the cut) moves to
				// the one the page gives it — the next reorder of any sibling saves
				// this list whole (sibling_order.js)
				self.children_data = merge_children_page(self.children_data, children_data)

				// render children: the live window takes the merged level
				return self.render_children({
					clean_children_container	: false,
					children_data				: self.children_data
				})
			})
			.then(function(){
				button_show_more.remove()
			})
			.catch(function(error){
				// the transport told the failure: the button is live again (RDA-1120)
				console.error('[render_ts_pagination] next page failed:', self.ts_id, error)
				button_show_more.classList.remove('loading_spinner')
			})
		}
		a11y.make_activable(button_show_more, {
			pointer_event	: 'mousedown',
			on_activate		: mousedown_handler
		})


	return button_show_more
}//end render_ts_pagination



/**
* RENDER_WRAPPER
* Builds the outermost `wrap_ts_object` div for a ts_object node and wires
* all HTML drag-and-drop events onto it.
*
* Data attributes set on the wrapper:
*   data-section_tipo  — section_tipo of the node
*   data-section_id    — section_id of the node
*   data-id            — instance cache key (self.id); read by drag_and_drop.on_drop
*                        to look up the target instance in the global instances map.
*
* CSS class variants:
*   'wrap_ts_object'              — descriptor nodes
*   'wrap_ts_object wrap_ts_object_nd' — non-descriptor (ND) nodes
*
* Drag-and-drop mechanics (descriptor nodes only):
*   The wrapper itself is NOT draggable by default. It becomes draggable only
*   after the user presses mousedown on the drag-icon (rendered by
*   render_id_column), which sets wrapper.event_handle = e and
*   wrapper.draggable = true. The dragstart handler checks event_handle; if it
*   is null the drag is rejected via preventDefault (prevents accidental drags
*   from clicking the term text or buttons). dragend/drop/dragleave all reset
*   event_handle to null so that the next interaction starts clean.
*
* @param {Object} self - ts_object instance.
* @returns {HTMLElement} The configured wrap_ts_object div.
*/
const render_wrapper = function(self) {

	// options
		const is_descriptor = self.is_descriptor ?? true

	// short vars
		const section_tipo		= self.section_tipo
		const section_id		= self.section_id
		// const children_tipo	= self.children_tipo

	// dataset
		const dataset = {
			section_tipo	: section_tipo,
			section_id		: section_id,
			id				: self.id
		}

	// class_name
		const class_name = is_descriptor===true ? 'wrap_ts_object' : 'wrap_ts_object wrap_ts_object_nd'

	// wrap_ts_object
		const wrap_ts_object = ui.create_dom_element({
			element_type	: 'div',
			class_name		: class_name,
			data_set		: dataset
		})
		// set pointer to common render
		// wrap_ts_object.content_data = wrap_ts_object
		// drag events attach
		if (is_descriptor===true) {

			// dragstart event. Activated on dragger click
			const dragstart_handler = (e) => {
				on_dragstart(self, e)
			}
			wrap_ts_object.addEventListener('dragstart', dragstart_handler)

			// dragend event
			const dragend_handler = (e) => {
				// deactivate wrapper event_handle (forces to select from drag icon)
				wrap_ts_object.event_handle = null
				on_dragend(self, e)
			}
			wrap_ts_object.addEventListener('dragend', dragend_handler)

			// drop event
			const drop_event = (e) => {
				// deactivate wrapper event_handle (forces to select from drag icon)
				wrap_ts_object.event_handle = null
				on_drop(self, e, wrap_ts_object)
			}
			wrap_ts_object.addEventListener('drop', drop_event)

			// dragover event
			const dragover_handler = (e) => {
				on_dragover(self, e)
			}
			wrap_ts_object.addEventListener('dragover', dragover_handler)

			// dragleave
			const dragleave_handler = (e) => {
				// deactivate wrapper event_handle (forces to select from drag icon)
				wrap_ts_object.event_handle = null
				on_dragleave(self, e)
			}
			wrap_ts_object.addEventListener('dragleave', dragleave_handler)

			// touch placement: while a payload is picked (touch_pick.js — a
			// finger cannot drag), a tap on a term IS the drop, through the same
			// on_drop. Only the innermost term handles it.
			const touch_place_handler = (e) => {
				if (!touch_pick.active()) {
					return
				}
				if (e.target.closest('.wrap_ts_object:not(.wrap_ts_object_nd)')!==wrap_ts_object) {
					return
				}
				// the row's other controls keep working while carrying (the arrow
				// opens a branch to reach the target); the term text is the target
				const control = e.target.closest('[role="button"], a, button, input, select, textarea, .id_column_link')
				if (control && wrap_ts_object.contains(control) && !control.closest('.term')) {
					return
				}
				// decide on a PEEK (touch_pick.js): a foreign pick (a portal row,
				// a coin) is left picked for its own receiver, never consumed here
				// and never turned into a new term (RCX-169)
				if (term_drop_kind(parse_term_drop(touch_pick.peek()), {section_tipo : self.node?.dataset?.section_tipo})===null) {
					return
				}
				e.preventDefault()
				e.stopPropagation()
				on_drop(self, touch_pick.as_drop_event(), wrap_ts_object)
			}
			// role null + tabindex -1: the wrapper is a tree row, not a button,
			// and must not become a tab stop; Enter/Space on a focused term drops too.
			a11y.make_activable(wrap_ts_object, {
				on_activate	: touch_place_handler,
				role		: null,
				tabindex	: -1
			})
			// capture: the term text stops its own click / Enter (it opens the editor)
			wrap_ts_object.addEventListener('click', touch_place_handler, true)
			wrap_ts_object.addEventListener('keydown', (e) => {
				if (e.key==='Enter' || e.key===' ') {
					touch_place_handler(e)
				}
			}, true)
		}


	return wrap_ts_object
}//end render_wrapper



/**
* RENDER_LINK_CHILDREN
* Builds the expand/collapse arrow icon element for descriptor nodes and
* wires the toggle interaction.
*
* The arrow icon is the visual indicator that the node has children and
* allows the user to open/close the children_container. It uses the
* ts_object.set_open() single entry point exclusively — this function
* never modifies is_open or children_container directly.
*
* Open/close mechanics:
*   - On mousedown: calls self.set_open(!self.is_open, options).
*     Holding Alt while clicking a collapsed node sets force_reload=true
*     so that the children data is re-fetched from the server even if it
*     was previously loaded and cached.
*   - Visual state (CSS class 'open' on the element) is immediately
*     synchronised by set_open → sync_open_dom after the state update.
*
* Persisted expand state (non-search mode only):
*   After the element enters the viewport, the function checks the
*   local_db 'status' table for a persisted open flag (written by
*   set_open(true)). If found and the node is not already open it calls
*   set_open(true, { persist: false }) to restore the previous user's
*   expanded state without overwriting the stored value.
*
*   (!) In 'search' mode this restore is skipped to avoid inadvertently
*   expanding nodes that happen to match a search but were never opened
*   in the regular tree view.
*
* @param {Object} self - ts_object instance. Must have: id, is_open,
*   set_open, sync_open_dom, mode, ts_id, link_children_element.
* @returns {HTMLElement} The link_children_element div (also set as
*   self.link_children_element for external access by sync_open_dom and
*   set_open).
*/
export const render_link_children = function (self) {

	// local_db_id. If thesaurus_mode is defined use a different status track
	// to prevent overwrite the main status of the ts_object element
		const local_db_id = self.open_state_id

	// link_children_element. Open children arrow icon.
		const link_children_element = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'link_children unselectable'
		})
		// fix pointer
		self.link_children_element = link_children_element

	// sync style with is_open status.
	// All open/close logic lives in ts_object.set_open / sync_open_dom
		self.sync_open_dom()

	// mousedown event. Toggle through the single entry point
		const mousedown_handler = (e) => {
			e.stopPropagation()

			self.set_open(!self.is_open, {
				force_reload : e.altKey===true && self.is_open===false
			})
			.catch((error) => {
				console.error('[link_children] Error toggling children:', self.ts_id, error);
			})
		}
		// a11y (CLI-11): the expand/collapse arrow is an icon-only div — without a
		// name and an expanded state it announces nothing at all. `aria-expanded` is
		// projected from the ONE open/close entry point (ts_object.sync_open_dom).
		a11y.make_activable(link_children_element, {
			pointer_event	: 'mousedown',
			on_activate		: mousedown_handler,
			label			: (typeof get_label!=='undefined' ? (get_label.children || 'Children') : 'Children'),
			expanded		: self.is_open===true
		})

	// restore open arrow status from the persisted local db state
		if (self.mode!=='search') {
			dd_request_idle_callback(
				() => {
					data_manager.peek_local_db_data(local_db_id, 'status')
					.then((status) => {
						if (!status?.value) {
							return
						}
						when_in_viewport(
							link_children_element,
							() => {
								if (!self.is_open) {
									// open without re-persisting the already persisted state
									self.set_open(true, {persist: false})
									.catch((error) => {
										console.error('[link_children] Error restoring open state:', self.ts_id, error);
									})
								}
							}
						);
					})
				}
			);
		}


	return link_children_element
}//end render_link_children



// @license-end
