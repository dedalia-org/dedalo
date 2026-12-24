// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG*/
/*eslint no-undef: "error"*/



// imports
	import {event_manager} from '../../common/js/event_manager.js'
	import {create_scope} from '../../common/js/lifecycle.js'
	import {ui} from '../../common/js/ui.js'
	import {get_instance} from '../../common/js/instances.js'
	import {error_text, render_error_toast} from '../../common/js/render_api_error.js'
	import {is_api_error} from '../../common/js/api_error.js'
	import {handle_api_error} from '../../common/js/error_dispatch.js'
	import {format_label} from '../../common/js/common.js'
	import {ROW_WINDOW_MAX_ROWS} from '../../common/js/row_window.js'



/**
* RENDER_COMMON_SECTION
* Namespace for UI helpers shared across all section render modes (edit, list, solved, etc.).
*
* Unlike render_edit_section / render_list_section — which each own a single mode-specific
* render entry-point — this module provides cross-cutting utilities that are called from
* multiple render modes and from section.js itself. Currently exports:
*
*   - render_common_section          – empty namespace constructor (no-op)
*   - render_common_section.render_delete_record_dialog
*       Opens a <dd-modal> that lets the user delete a single record (by section_id) or
*       all currently found records (by sqo). Includes a collapsible relation-list panel
*       that warns about linked records before deletion.
*   - render_relation_list           – standalone helper that builds the collapsed relation-
*       list panel; also used by the inspector panel outside of delete dialogs.
*   - no_records_node                – creates the "No records found" placeholder element.
*   - render_list_after              – builds the `.list_after` sibling of a section list
*       (no_records + print notice; WC-2026-10-30-section-record-row-box).
*   - render_print_notice            – the print-only "rows not printed" notice of a row
*       window above ROW_WINDOW_MAX_ROWS (shared with the portal row views).
*   - NON_EDITABLE_SECTION_TIPOS     – the read-only section tipos whose list toolbar
*       carries only the search controls (no other-buttons drawer/toggle).
*
* All three exported helpers depend on the global `get_label` object for localised strings
* and on `ui` (core/common/js/ui.js) for DOM construction.
*/
export const render_common_section = function() {

	return true
}//end render_common_section



/**
* NON_EDITABLE_SECTION_TIPOS
* Section tipos whose list toolbar carries ONLY the search controls: no
* "other buttons" drawer and no show_other_buttons_button toggle.
*
* They are the read-only system surfaces — the consultation-only logs Activity
* (dd542) and Time machine (dd15) (WC-010 + WC-2026-10-06-consultation-only-no-section-tools)
* plus the registered-tools section (dd1324) — which carry no action buttons and
* no section tools, so the drawer would only ever be an empty, dead affordance.
*
* ONE list for every section list view (view_default_list_section,
* view_graph_list_section): while it lived as two separate literals, dd15 was
* present in neither drawer list and kept a toggle on the Time machine list
* while Activity correctly had none. Keep it here — do not re-inline it.
*/
export const NON_EDITABLE_SECTION_TIPOS = [
	'dd542',  // activity
	'dd15',   // time machine
	'dd1324'  // registered tools
]


/**
* IS_NON_TOOLS_SECTION
* True when a section list view must render ONLY the search controls — no
* other-buttons drawer, no section-tools popover.
*
* Two independent cases, ONE decision:
*   1. The consultation-only / registered-tools tipos above (by tipo).
*   2. A section_tool "process" page (oh81 Transcription, oh83 Indexation, …).
*      The node is a virtual alias: `start` reroutes it to its target section
*      (config.target_section_tipo) and the menu rewrites tipo->target, so the
*      section instance carries the TARGET's tipo while `self.config.source_model
*      === 'section_tool'` is the only surviving marker. Its content is driven by
*      the tool config (config.tool_context), not the target section's own
*      toolbar, so the toolbar's tools would act on the wrong surface.
*
* A helper (not another literal) so both list views share the rule and a
* section_tool can never be suppressed in one view and shown in the other.
*/
export const is_non_tools_section = function(self) {
	return NON_EDITABLE_SECTION_TIPOS.includes(self.tipo)
		|| self?.config?.source_model === 'section_tool'
}



/**
* REGISTRY_SECTION_TIPOS
* The hierarchy and ontology registries. The server refuses to empty their records
* (src/core/section/record/delete_door.ts, ONTOLOGY_MAIN_SECTIONS): the vocabulary would
* stay installed with no name, type or state. They can only be deleted whole.
*/
const REGISTRY_SECTION_TIPOS = [
	'hierarchy1',
	'ontology35'
]



/**
* RENDER_PUBLISHED_COPY_NOTE
* The sentence every delete dialog owes the user about the published copy. Until RDA-887 a
* 'Delete diffusion records' checkbox stood here, which no server code read.
* @param {HTMLElement} parent
* @param {Object} [options]
* @param {boolean} [options.data_only=false] - the note of 'delete data only'
* @returns {HTMLElement}
*/
export const render_published_copy_note = (parent, {data_only=false}={}) => ui.create_dom_element({
	element_type	: 'div',
	class_name		: 'published_copy_note',
	text_content	: data_only
		? (get_label.delete_data_keeps_published || 'Deleting only the data leaves the published copy as it is until the record is published again.')
		: (get_label.delete_withdraws_published || 'Deleting a record also withdraws its published copy.'),
	parent			: parent
})//end render_published_copy_note



/**
* RENDER_DELETE_RECORD_DIALOG
* Builds and opens a <dd-modal> confirmation dialog for deleting section records.
*
* Two deletion modes are supported, determined by whether `options.section_id` is provided:
*
*   - Single-record mode (section_id is set):
*       The dialog header shows "Delete ID: <section_id> [<label>]". The body renders a
*       collapsible `render_relation_list` panel so the user can inspect related records
*       before confirming. Calls `section.delete_section({ delete_mode: 'delete_record', … })`.
*
*   - Batch mode (section_id is NOT set):
*       The dialog header shows a label using `get_label.all_records_found` and the current
*       total. The body shows a prominent warning that ALL currently found records will be
*       deleted. Calls `section.delete_section({ delete_mode: 'delete_data', … })` for the
*       data-only button; record deletion uses `delete_mode: 'delete_record'` and includes
*       the full sqo so the server scopes the batch correctly.
*
* Both modes offer two action buttons:
*   - "Delete record" (danger): removes both data and the record skeleton.
*   - "Delete data only" (warning): wipes component data but leaves the record shell.
*     Not offered for a registry record (REGISTRY_SECTION_TIPOS): the server refuses it.
*
* Both say what happens to the published copy: the record delete withdraws it, the
* data-only delete leaves it (render_published_copy_note). It is not a choice.
*
* After successful deletion the section total is reset to null and the section is
* refreshed before the modal is closed.
*
* (!) `section_id` and `sqo` are both taken from `options`; in batch mode, `section_id`
*     must be falsy so that the sqo-based deletion path is taken server-side.
*
* @param {Object} options - Configuration object
* @param {Object} options.section      - The live section instance (must have get_total,
*                                        delete_section, refresh, and total properties)
* @param {number|string|null} options.section_id   - Record ID for single-record mode;
*                                                    null/undefined triggers batch mode
* @param {string} options.section_tipo - Ontology tipo of the section (e.g. 'oh1')
* @param {Object} options.sqo          - Search Query Object scoping the batch deletion
* @returns {Object} modal - The <dd-modal> instance returned by ui.attach_to_modal
*/
render_common_section.render_delete_record_dialog = async (options) => {

	// options
		const section = options.section
		if (!section) {
			console.error("render_delete_record_dialog: section is required")
			return false
		}
		const section_id	= options.section_id
		const section_tipo	= options.section_tipo
		const sqo			= options.sqo
		const can_empty		= !REGISTRY_SECTION_TIPOS.includes(section_tipo)

	// short vars
		// total. Only BATCH mode (no section_id) needs it, for its summary label.
		// Single-record deletes — the inspector's Delete button — used to pay a
		// get_total round trip BEFORE the modal existed, which read as a hang on a
		// busy server. The modal now opens on the click.
		const total			= section_id ? null : await section.get_total()
		const label 		= section.label || section_tipo

		// In single-record mode use the id directly; in batch mode show a summary string
		// with the current total so the user knows how many records are affected.
		const id_label 		= section_id
			? section_id
			: (get_label.all_records_found || 'All records found') + ' ('+(total ?? '?')+')'

	// header
		const header = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'header'
		})
		// built as nodes: the section label is never spliced into markup
		const header_label = ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'label',
			text_content	: (get_label.delete || 'Delete') + ` ID: ${id_label} `,
			parent			: header
		})
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'note',
			text_content	: `[${label}]`,
			parent			: header_label
		})

	// body
		const body = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'body content delete_record'
		})

		// warning/relation_list
			if (section_id) {

				// relation_list
				// In single-record mode show the collapsible relation list so the user
				// can see what other records reference this one before confirming.
					const relation_list = render_relation_list({
						self			: section,
						section_tipo	: section_tipo,
						section_id		: section_id
					})
					body.appendChild(relation_list)
			}else{

				// warning
				// Batch mode: no per-record relation panel; show an explicit warning
				// with the affected total so the user understands the scope.
					ui.create_dom_element({
						element_type	: 'h3',
						class_name		: 'warning',
						parent			: body,
						text_content	:
							(get_label.warning || 'Warning') + '. ' +
							(get_label.delete_found_records || 'All records found will be deleted.') + ' ' +
							(get_label.total || 'Total') + ': '  + (total ?? '?')
					})
			}

		// what happens to the published copy (the server always withdraws it with the record)
			render_published_copy_note(body)
			if (can_empty) {
				render_published_copy_note(body, {data_only : true})
			}

	// footer
		const footer = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'footer content'
		})

		// button_delete_record
		// "Danger" styled button: removes both data and the record skeleton from the DB.
			const button_delete_record = ui.create_dom_element({
				element_type	: 'button',
				class_name 		: 'danger remove',
				text_content 	: get_label.delete_data_and_record || 'Delete record',
				parent			: footer
			})
			const click_delete_record_handler = (e) => {
				e.stopPropagation()

				if (!confirm(get_label.sure)) {
					return
				}

				// spinner
				const spinner = ui.create_dom_element({
					element_type	: 'div',
					class_name		: 'spinner spinner_modal',
					parent			: body
				})
				body.classList.add('loading')
				footer.classList.add('loading')

				section.delete_section({
					sqo			: sqo,
					delete_mode	: 'delete_record'
				})
				.then(async () => {
					// force recalculation of total records
					section.invalidate_total()
					// refresh section
					await section.refresh()
					// fire modal event on_close
					modal.on_close()
				})
			}
			button_delete_record.addEventListener('click', click_delete_record_handler)

		// button_delete_data
		// "Warning" styled button: wipes component data only; the record shell is preserved.
		// The server does not touch the published copy here (render_published_copy_note).
			if (can_empty) {
				const button_delete_data = ui.create_dom_element({
					element_type	: 'button',
					class_name		: 'warning remove',
					text_content	: get_label.delete_data_only || 'delete data',
					parent			: footer
				})
				// event click
				const click_delete_data_handler = (e) => {
					e.stopPropagation()

					if (!confirm(get_label.sure)) {
						return
					}

					// spinner
					const spinner = ui.create_dom_element({
						element_type	: 'div',
						class_name		: 'spinner spinner_modal',
						parent			: body
					})
					body.classList.add('loading')
					footer.classList.add('loading')

					section.delete_section({
						sqo			: sqo,
						delete_mode	: 'delete_data'
					})
					.then(async () => {
						// force recalculation of total records
						section.invalidate_total()
						// refresh section
						await section.refresh()
						// fire modal on_close
						modal.on_close()
					})
				}
				button_delete_data.addEventListener('click', click_delete_data_handler)
			}

	// modal
	// (!) `modal` is captured here and referenced inside click handlers defined above.
	// The handlers close over this variable via the closure; they run after this line
	// executes, so the forward reference is safe.
		const modal = ui.attach_to_modal({
			header		: header,
			body		: body,
			footer		: footer,
			size		: 'small', // string size small|big|normal
			callback	: (dd_modal) => {
				// `dd_delete_record` carries the width (layout.less `::part(content)`):
				// an inline width beat the phone full-sheet tier and overflowed the page
				dd_modal.classList.add('dd_delete_record')
			}
		})


	return modal
}//end render_delete_record_dialog



/**
* RUN_WHILE_LOADING
* Runs a user's action with the node shown as busy. '.loading' takes no pointer
* events, so it must end with the action, failed or not (RDA-741): left behind, it
* disabled the whole tool until it was closed. A failure is told to the user.
* @param {HTMLElement|null} node - the panel or tool the action belongs to
* @param {Function} action - async, no arguments
* @returns {Promise<*>} the action's own answer; false when it failed
*/
export const run_while_loading = async function(node, action) {

	node?.classList.add('loading')
	try {
		return await action()
	} catch (error) {
		console.error('The action failed:', error)
		if (is_api_error(error)) {
			await handle_api_error(error)
		} else {
			render_error_toast(error)
		}
		return false
	} finally {
		node?.classList.remove('loading')
	}
}//end run_while_loading



/**
* RENDER_RELATION_LIST
* Builds a collapsible panel that lazy-loads a `relation_list` instance for the given
* section record.
*
* The panel is initially collapsed (closed). When the user expands it the first time,
* `get_instance` fetches the `relation_list` model from the server and renders it inside
* the body element. Page turns refresh that mounted block in place (content only,
* under `paginator.paginate`'s height FLIP); the `event_manager` subscription keyed
* on `'relation_list_paginator_' + section_tipo` drives them.
*
* Collapse / expand state is persisted to the local IndexedDB via
* `ui.collapse_toggle_track` with the id `'inspector_relation_list'`. This means the
* state is shared across all records that open this panel in the same browser session;
* the last toggle wins.
*
* The subscription token is pushed onto `options.self.events_tokens` so that the
* parent section's `destroy()` lifecycle tears it down correctly.
*
* Lazy-load detail:
*   - On first expand: calls `get_instance({ model: 'relation_list', … })` with a
*     timestamp-suffixed `id_variant` to ensure a fresh instance per dialog opening.
*   - On pagination events: refreshes the mounted instance in place (build + content
*     render + strip repaint).
*   - Height is preserved during the initial async load via `minHeight` to avoid layout
*     jumps, then cleared after 1 ms.
*
* @param {Object} options
* @param {Object} options.self          - Parent section instance; must expose `events_tokens {Array}`
* @param {string} options.section_tipo  - Ontology tipo of the section (e.g. 'oh1')
* @param {number|string} options.section_id - Record ID whose relations are displayed
* @returns {HTMLElement} relation_list_container - Detached DOM node ready to append
*/
export const render_relation_list = function(options) {

	// options
		const self			= options.self
		const section_tipo	= options.section_tipo
		const section_id	= options.section_id

	// short vars
		const mode			= 'edit'
		// Timestamp suffix ensures each dialog invocation gets a distinct instance key,
		// preventing accidental cache hits from a previous dialog session.
		const id_variant	= section_tipo +'_'+ section_id +'_'+ (new Date()).getTime()

	// wrapper
		const relation_list_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'relation_list_container block'
		})

	// relation_list_head
	// Clickable header that drives the collapse/expand toggle; CSS class 'icon_arrow'
	// renders the disclosure arrow via the design system.
		const relation_list_head = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'relation_list_head icon_arrow',
			inner_html		: get_label.relations || 'Relations',
			parent			: relation_list_container
		})

	// relation_list_body
	// Starts hidden ('hide' class); content is injected lazily on first expand.
		const relation_list_body = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'relation_list_body hide',
			parent			: relation_list_container
		})

	// panel_instance. The relation_list instance THIS panel loaded. The paginator
	// channel is keyed by section_tipo, not by instance, so every panel ever built
	// for this section_tipo hears every page turn — see the handler below.
		let panel_instance = null

	// load_chain. Serializes page turns: two quick clicks on the arrows would
	// otherwise run two content swaps on the same instance.
		let load_chain = Promise.resolve()

	// relation_list events
	// Subscribe to paginator events so that when the embedded paginator fires a page
	// change the panel re-renders with the new page of results without re-init.
		let paginator_token = null
		const relation_list_paginator_handler = (relation_list) => {

			// (!) A dialog that has been closed takes its DOM with it (dd-modal removes
			// itself on close) but NOT its subscription: events_tokens is only drained
			// when the whole caller component is destroyed, so each delete-dialog opening
			// leaves one more listener on this channel. A stale listener re-renders the
			// LIVE instance into its own detached body, stealing the node from the panel
			// the user is looking at and blanking it. Drop it, and unsubscribe on the way.
				if (!relation_list_container.isConnected) {
					if (paginator_token) {
						event_manager.unsubscribe(paginator_token)
					}
					return
				}

			// not this panel's instance (another open panel on the same section_tipo)
				if (relation_list!==panel_instance) {
					return
				}

			// A page turn refreshes IN PLACE (content only): the wrapper — and the
			// paginator strip inside it — stays mounted, the strip repaints its
			// range, and the rows swap under paginator.paginate's height FLIP
			// (smooth_page_swap), the same motion Latest changes has. Rebuilding the
			// whole block here re-created the strip and made the panel jump.
				relation_list_body.classList.add('loading')
				load_chain = load_chain
					.then(async () => {
						// a refused/failed read (build false) takes the recovery path below
						if (await relation_list.build()===false) {
							throw relation_list.build_error || new Error('relation_list build failed')
						}
						await relation_list.render({ render_level: 'content' })
						if (relation_list.paginator) {
							await relation_list.paginator.render({ render_level: 'content' })
						}
					})
					.catch((error) => {
						console.error('[render_relation_list] page turn failed:', error)
						// A failed turn must not leave the strip locked with the page
						// already advanced: reload the block (error panel if it fails
						// again, correct page if the failure was transient).
						return load_relation_list()
					})
					.finally(function(){
						relation_list_body.classList.remove('loading')
					})
					.catch(() => null) // a failed recovery is already painted, not rethrown
		}
		paginator_token = event_manager.subscribe('relation_list_paginator_'+section_tipo, relation_list_paginator_handler)
		self.events_tokens.push(paginator_token)

	// track collapse toggle state of content
	// load_relation_list: async function that (re-)renders the relation_list instance
	// into `relation_list_body`. Called on first expand and by the page-turn failure
	// fallback; a normal page turn refreshes in place and never comes through here.
		const load_relation_list = async function() {

			relation_list_head.classList.add('up')

			// spinner
				const spinner = ui.create_dom_element({
					element_type	: 'div',
					class_name		: 'spinner',
					parent			: relation_list_body
				})

			const relation_list = await get_instance({
				model			: 'relation_list',
				tipo			: section_tipo,
				section_tipo	: section_tipo,
				section_id		: section_id,
				mode			: mode,
				id_variant		:id_variant
			})

			// panel_instance. Binds the instance to this panel, so paginator events
			// published by any other panel of the same section_tipo are ignored.
				panel_instance = relation_list

			// height preserve
			// Snapshot current height before clearing children so the container
			// does not collapse to zero during the async render, causing a layout flash.
				const height = relation_list_body.getBoundingClientRect().height
				relation_list_body.style.minHeight = height + 'px'

			// a refused/failed read paints one muted line, never an empty list
			const built = await relation_list.build()
			const rendered_node = built===false
				? ui.create_dom_element({
					element_type	: 'div',
					class_name		: 'relation_list_failure',
					text_content	: relation_list.build_error ? error_text(relation_list.build_error) : (get_label.relations || 'Relations')
				})
				: await relation_list.render()

			// render can bail out (illegal status) returning false. Appending it would
			// throw AFTER the body was emptied, leaving the panel permanently blank:
			// keep what is on screen instead.
				if (!(rendered_node instanceof Node)) {
					console.warn('[render_relation_list] invalid render node. Keeping current content:', rendered_node);
					spinner.remove()
					relation_list_body.style.minHeight = null
					return
				}

			while (relation_list_body.firstChild) {
				relation_list_body.removeChild(relation_list_body.firstChild)
			}
			relation_list_body.appendChild(rendered_node)

			// height preserve
			// Release the reserved minimum height after one tick so the browser
			// can recalculate the natural height of the new content.
				setTimeout(function(){
					relation_list_body.style.minHeight = null
				}, 1)
		}
		const unload_relation_list = function() {

			while (relation_list_body.firstChild) {
				relation_list_body.removeChild(relation_list_body.firstChild);
			}
			relation_list_head.classList.remove('up')
		}
		// collapse_toggle_track persists open/closed state to IndexedDB under the key
		// 'inspector_relation_list'. default_state: 'closed' means the panel starts
		// collapsed even on first visit (no stored state).
		ui.collapse_toggle_track({
			toggler				: relation_list_head,
			container			: relation_list_body,
			collapsed_id		: 'inspector_relation_list',
			collapse_callback	: unload_relation_list,
			expose_callback		: load_relation_list,
			default_state		: 'closed'
		})


	return relation_list_container
}//end render_relation_list



/**
* NO_RECORDS_NODE
* Creates a placeholder DOM element to display when a section has no records.
*
* Uses the localised string `get_label.no_records` with a hardcoded English fallback.
* The caller is responsible for appending the returned node to the appropriate
* container (typically the section's list body).
*
* @returns {HTMLElement} node - A <div class="no_records"> element with localised text
*/
export const no_records_node = () => {

	const node = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'no_records',
		inner_html		: get_label.no_records || 'No records found'
	})

	return node
}//end no_records_node



/**
* RENDER_LIST_AFTER
* Builds the `.list_after` node of a section list view: the ONE non-row sibling
* placed right after the `list_body` (WC-2026-10-30-section-record-row-box).
* The row invariant keeps `content_data` free of anything but its N
* `.section_record` rows, so what used to be appended into it lives here:
*   - the "No records found" node when the page has no rows;
*   - the print notice while the window holds placeholders (render_print_notice).
* The view hands the result to its content_data as the expando
* `content_data.list_after`; the full render and the common.render 'content'
* swap place it (common.place_list_after).
* @param {Object} self - The section instance
* @param {Object} options
* @param {HTMLElement} options.content_data - The (filled) content_data node
* @param {Object|null} options.record_window - The window handle the door returned
* @returns {HTMLElement|null} The `.list_after` node, or null when it has no content
*/
export const render_list_after = function(self, options) {

	const content_data	= options.content_data
	const record_window	= options.record_window || null
	const size			= record_window ? record_window.size : (self.data?.entries?.length || 0)

	const nodes = []

	// no records found case
		if (size===0) {
			nodes.push(no_records_node())
		}

	// print notice. Only while unbuilt rows (placeholders) exist
		const print_notice = render_print_notice(content_data, record_window)
		if (print_notice) {
			nodes.push(print_notice)
		}

	// bottom pager (phone only, list.less): the end of the list is where a page
	// turn is wanted, the top paginator is a full scroll away
		const list_pager = render_list_pager(self, size)
		if (list_pager) {
			nodes.push(list_pager)
		}

	if (nodes.length===0) {
		return null
	}

	const list_after = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'list_after'
	})
	list_after.append(...nodes)


	return list_after
}//end render_list_after



/**
* RENDER_LIST_PAGER
* A previous / "page X of N" / next strip for the END of a list, so a phone user
* who scrolled through the page does not have to scroll back up to the paginator.
* It lives in `.list_after`, rebuilt on every page ('content' render), so it is
* never stale. Offsets come from the section's own sqo (the paginator instance
* refreshes AFTER this render); the turn goes through `paginator.paginate`, the
* same door as the top strip. The list's top is brought into view on a turn.
* Shown at phone widths only (list.less `.list_pager`).
* @param {Object} self - The section instance
* @param {number} size - Rows on this page
* @returns {HTMLElement|null} div.list_pager, or null (no paginator, no rows, show-all)
*/
export const render_list_pager = function(self, size) {

	const sqo		= self.rqo?.sqo
	const limit		= Number(sqo?.limit) || 0
	const offset	= Number(sqo?.offset) || 0
	if (!self.paginator || size===0 || limit<1) {
		return null
	}

	const pager = ui.create_dom_element({
		element_type	: 'nav',
		class_name		: 'list_pager'
	})

	const turn = (new_offset) => {
		self.paginator.paginate(new_offset)
		self.node?.scrollIntoView({block: 'start'})
	}

	const button_prev = ui.create_dom_element({
		element_type	: 'button',
		class_name		: 'list_pager_prev',
		title			: get_label.previous_page || 'Previous page',
		parent			: pager
	})
	button_prev.setAttribute('aria-label', button_prev.title)
	button_prev.disabled = offset===0
	button_prev.addEventListener('click', () => turn(Math.max(0, offset - limit)))

	const page_info = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'list_pager_info',
		text_content	: (get_label.page || 'Page') + ' ' + (Math.floor(offset / limit) + 1),
		parent			: pager
	})

	const button_next = ui.create_dom_element({
		element_type	: 'button',
		class_name		: 'list_pager_next',
		title			: get_label.next_page || 'Next page',
		parent			: pager
	})
	button_next.setAttribute('aria-label', button_next.title)
	// disabled until the (cached) total says there is a next page
	button_next.disabled = true
	if (typeof self.get_total==='function') {
		self.get_total()
		.then(total => {
			if (total===null) {
				throw new Error('count refused')
			}
			const pages = Math.ceil(total / limit)
			page_info.textContent += ' ' + (get_label.of || 'of') + ' '
				+ new Intl.NumberFormat('es-ES').format(pages)
			button_next.disabled = offset + limit >= total
		})
		.catch(() => {
			// count failed: a full page may have a next one
			button_next.disabled = size<limit
		})
	}
	button_next.addEventListener('click', () => turn(offset + limit))


	return pager
}//end render_list_pager



/**
* RENDER_PRINT_NOTICE
* The print policy of a row window (WC-2026-10-30-section-record-row-box):
* unbuilt rows (placeholders) are not printed and not findable, and a visible
* notice says so instead of narrowing the printout silently. Nothing is built
* on `beforeprint` (synchronous, it cannot await hundreds of row builds); the
* notice only refreshes its count there, from the placeholders the container
* holds at that moment. The listener rides the window's AbortSignal, so it
* dies with the window (retire / destroy).
* Placeholders exist above ROW_WINDOW_MAX_ROWS, and below it only as a FAILED
* row slot (data-failed, retried on reveal): the count is always read from the
* container, never derived from the bound, so a failed row is not dropped from
* the printout silently either. No placeholder (and no chance of one) → no
* notice. CSS shows it in print only (list.less `.list_after >.print_notice`).
* The text belongs here, not in record_window.js: the window is pure (no
* labels); the view owns the notice through this one builder.
* @param {HTMLElement} content_data - The window's container (already filled)
* @param {Object|null} record_window - The window handle
* @returns {HTMLElement|null} span.print_notice, or null
*/
export const render_print_notice = function(content_data, record_window) {

	if (!content_data || !record_window) {
		return null
	}

	const total = record_window.size
	const count_placeholders = () => content_data.querySelectorAll(':scope > .section_record.placeholder').length
	if (total <= ROW_WINDOW_MAX_ROWS && count_placeholders()===0) {
		return null
	}

	const print_notice = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'print_notice'
	})

	const set_text = (count) => {
		// every row built by now (a failed slot retried): nothing to say
		print_notice.textContent = count > 0
			? format_label(
				get_label.rows_not_rendered_print || '${count} of ${total} rows are not printed: only the rows rendered on screen are. Use the print or export tool to get the complete list.',
				{ count, total }
			)
			: ''
	}
	set_text(count_placeholders())

	const print_scope = create_scope({ label : 'print_notice' })
	if (record_window.signal) {
		if (record_window.signal.aborted) {
			print_scope.dispose()
		} else {
			record_window.signal.addEventListener('abort', () => print_scope.dispose(), { once : true })
		}
	}
	print_scope.listen(window, 'beforeprint', () => {
		set_text(count_placeholders())
	})


	return print_notice
}//end render_print_notice



// @license-end
