// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG */
/*eslint no-undef: "error"*/



// imports
	import {ui} from '../../common/js/ui.js'
	import {render_value} from '../../common/js/utils/render_escape.js'
	import {get_instance, find_instances} from '../../common/js/instances.js'
	import {clone, same_section_id} from '../../common/js/utils/index.js'
	import {get_display_value, get_reuse_values} from './tag_reuse_values.js'



/**
* RENDER_REFERENCE
* Renders a modal dialog that lets the user assign or replace a "reference" tag
* inside a rich-text component_text_area (CKEditor) selection.
*
* A "reference" tag is a locator-based annotation: a span of text in the editor
* is decorated with a `reference` CKEditor attribute whose value is a view-tag
* object produced by `build_view_tag_obj`. That object points, via a locator, to
* a thesaurus or catalogue record managed by a companion portal component
* (the "tags_reference" component declared in the ontology under
* `self.properties.tags_reference`).
*
* The dialog has three sections:
*  1. NEW TAG — a live autocomplete portal (rendered as a temporal component with
*     `section_id: 1`) that lets the user search and pick a new record to link.
*  2. REUSE TAG — a list of locators that already exist inside the tags_reference
*     portal for this text-area record, so the user can share a locator across
*     multiple text spans without creating duplicates.
*  3. FOOTER — "Delete" (removes the reference attribute and unlinks the locator)
*     and "Apply" (saves the locator and writes the reference attribute via
*     `text_editor.set_reference`).
*
* Called as `self.render_reference(options)` on a component_text_area instance.
* The function is assigned to `component_text_area.prototype.render_reference`
* in component_text_area.js.
*
* @module render_reference
*/



/**
* SET_TEMPORAL_VALUE
* Sets the value of the temporal (is_temporal) picker component and renders it.
* (!) The refresh MUST reuse the save response: the read door of a temporal instance
* serves an EMPTY value by design (WC-059), so a plain `refresh:true, build_autoload:true`
* re-read wiped the value just set. The picker then opened empty for a tag that has a
* locator, and Apply on that empty picker ran the Delete path — unlinking the tag locator.
* @param {Object} reference_component - the temporal picker component instance
* @param {Array<Object>} changed_data - frozen 'set_data' changes
* @returns {Promise<Object>} the change_value API response
*/
const set_temporal_value = async (reference_component, changed_data) => {

	const api_response = await reference_component.change_value({
		changed_data	: changed_data,
		refresh			: false
	})
	await reference_component.refresh({
		build_autoload		: true,
		tmp_api_response	: api_response // the save echo carries the value (the read door would not)
	})

	return api_response
}//end set_temporal_value



/**
* IS_TAG_USED_OUT_OF_SELECTION
* Whether any text fragment OUTSIDE the current editor selection carries a reference
* tag with the given tag_id. A reused tag_id is shared by several fragments that point
* at ONE locator, so the locator may only be unlinked when the fragment being deleted
* (or moved to another tag) is the last one.
* The selection is resolved exactly as service_ckeditor.remove_reference / set_reference
* resolve it: collapsed → the whole attribute range under the caret; else the ranges.
* (!) Only the current editor (lang and value key) is checked. Other langs of the text
* could carry the same tag_id because the tags component is not translatable (nolan).
* @param {Object} text_editor - service_ckeditor instance
* @param {string} tag_id
* @returns {boolean}
*/
const is_tag_used_out_of_selection = (text_editor, tag_id) => {

	const editor	= text_editor.editor
	const model		= editor.model
	const selection	= model.document.selection

	// selected ranges (the fragment that is being changed)
	const selected_ranges = selection.isCollapsed
		? (selection.hasAttribute('reference')
			? [editor.plugins.get('reference_editing').findAttributeRange(
				selection.getFirstPosition(),
				'reference',
				selection.getAttribute('reference'),
				model
			  )]
			: [])
		: [...selection.getRanges()]

	const range = model.createRangeIn( model.document.getRoot() )
	for (const value of range.getWalker({ ignoreElementEnd: true })) {
		const item		= value.item
		const reference	= item.getAttribute('reference')
		// the attribute carries the tag_id as a string; String() keeps the coercion
		if (!reference || String(reference.tag_id) !== String(tag_id)) {
			continue
		}
		const item_range	= model.createRangeOn(item)
		const in_selection	= selected_ranges.some(el => el.containsRange(item_range, true))
		if (!in_selection) {
			return true
		}
	}

	return false
}//end is_tag_used_out_of_selection



/**
* RENDER_REFERENCE
* Opens a modal for assigning or editing a "reference" tag on the active text
* selection in the CKEditor instance.
*
* Flow:
*  1. Locate the tags_reference companion component from the shared datum to
*     retrieve existing locators (`datum.data` entries keyed by
*     from_component_tipo / section_tipo / section_id).
*  2. Build a temporal autocomplete component
*     (`references_component_tipo` at `references_section_tipo`, section_id=1)
*     and pre-populate it with the locator currently attached to `view_tag`,
*     if any.
*  3. Render the modal. "Apply" either:
*       - saves a brand-new locator via `component_tags_reference.link_records()`,
*         REPLACING any previous locator of the tag (one locator per tag), and
*         writes a view-tag to the editor via `text_editor.set_reference()`,
*       - or reuses an existing locator (selected from the "Reuse" list) without
*         writing a new entry (the original tag locators are unlinked).
*  4. "Delete" calls `component_tags_reference.unlink_record()` to remove ALL the
*     tag locator entries then `text_editor.remove_reference()` to strip the attribute.
*  5. On modal close the temporal component is reset and destroyed so its
*     Session-side data is cleared and instance memory is released.
*
* @param {Object} options - Configuration bundle passed by the caller.
* @param {Object} options.self - The component_text_area instance that owns this
*   reference tag (provides `section_tipo`, `section_id`, `context`, `properties`,
*   and helper methods such as `build_view_tag_obj`).
* @param {Object} options.text_editor - Active service_ckeditor instance whose
*   `set_reference()`, `remove_reference()`, and `set_dirty()` methods are called
*   to mutate the editor model.
* @param {number} options.i - Index of the tag inside the text_editor's internal
*   tag list (passed through for caller reference; not used internally here).
* @param {Object} options.tag - The view-tag object for the reference span that
*   was clicked. Shape: `{ tag_id, tag_type, label, state, data, reuse? }`.
*   `tag_id` identifies the reference span in both the editor markup and the
*   locator entries stored in the tags_reference component.
* @returns {Promise<boolean>} Resolves to `true` when the modal has been built
*   and attached successfully; `false` when a prerequisite is missing (e.g.
*   the tags_reference component instance cannot be found, or the user lacks
*   permissions for the autocomplete component).
*/
export const render_reference = async function(options) {

	// options
		const self				= options.self
		const text_editor		= options.text_editor
		const i					= options.i
		const view_tag			= options.tag
		const tags_reference	= self.properties.tags_reference // the component with all locator references
		const selected_tag 		= clone(options.tag)
			  selected_tag.reuse = false

	// component with the tag data
		const tag_component_options = {
			tipo			: tags_reference.tipo,
			section_tipo	: self.section_tipo,
			section_id		: self.section_id,
			mode			: 'edit',
			lang			: page_globals.dedalo_data_nolan
		}

		// get the reference component instance
		const found_instances			= find_instances(tag_component_options)
		const component_tags_reference	= found_instances.length > 0
			? found_instances[0]
			: null

		// (!) The tags_reference companion component must already be built (it lives in
		// the same section context). If it is absent the ontology is misconfigured — the
		// component tipo declared in `self.properties.tags_reference` must exist.
		if(!component_tags_reference){
			console.error("Error! misconfigured text area with references, the tags reference component is not available, create new one in the ontology, see rsc36 and rsc1368");
			return false
		}
	
		// Locate this text-area's own datum entry inside the shared datum.data array.
		// datum.data is the flat array shared across the section; entries are keyed by
		// tipo + section_tipo + section_id. `found_tag_data.entries` holds the array of
		// locator objects for all reference tags recorded in this component.
		const found_tag_data = component_tags_reference.datum.data.find(el =>
			el.tipo===component_tags_reference.tipo &&
			el.section_tipo===component_tags_reference.section_tipo &&
			el.section_id==component_tags_reference.section_id)

		const all_tag_data = found_tag_data && found_tag_data.entries
			? found_tag_data.entries
			: []

		// The tag locators are read from the datum entries (all_tag_data), NOT from
		// component_tags_reference.data.entries: filter_data_by_tag_id narrows data.entries
		// to the active tag, so a tag other than the active one found no locators there and
		// Apply added a second locator to it instead of replacing (and Delete left an orphan).
		// Each entry carries: id, tag_id, tag_type, from_component_tipo, section_tipo, section_id.
		const ar_tags_values = all_tag_data

		// Find the locator entry that corresponds to the clicked reference span.
		// `tag_type === 'reference'` distinguishes these from index/note/draw tags.
		// ALWAYS an array: a record whose tags_reference holds no locators yet
		// (the FIRST reference of a text) has data.entries null, and the Delete
		// handler — also reached by Apply-with-empty-selection — reads
		// `locator.length`, which crashed on null instead of cleanly removing
		// the half-created tag from the editor.
		const locator = (ar_tags_values)
			? ar_tags_values.filter(el => el.tag_id === view_tag.tag_id && el.tag_type === 'reference')
			: []

		// the locators the user can reuse, each with its display_value
		const existing_values = get_reuse_values(component_tags_reference, all_tag_data)

	// get the reference portal
	// used as temporal portal to search into thesaurus and get the locator to be assigned to the tag
		const references_section_tipo		= self.context.features.references_section_tipo // the section with a empty autocomplete to be use to search
		const references_component_tipo		= self.context.features.references_component_tipo // empty autocomplete to be use to search
		const references_component_model	= self.context.features.references_component_model

	// reference_component
		// Build a temporal (non-persisted) component instance to serve as the
		// autocomplete search widget. `is_temporal: true` makes the server's save
		// door RESOLVE + ECHO the picked value without persisting it, and its read
		// door serve an empty value (WC-059, src/core/section/record/temporal.ts) —
		// this picker sends NO temporal_scope, so nothing is persisted for it
		// (WC-079: only service_tmp_section opts into the scratch store — a
		// restored value here would stamp a stale locator into a tag).
		// `section_id: 1` is a SENTINEL, not an address: until 2026-07-28 it was
		// taken as one, and this widget's `set_data` (which sends null to CLEAR)
		// wrote to the real record 1 of references_section_tipo.
		const instance_options = {
			model			: references_component_model,
			tipo			: references_component_tipo,
			section_tipo	: references_section_tipo,
			section_id		: 1, // Fake section_id for temporal component
			mode			: 'edit',
			lang			: page_globals.dedalo_data_nolan,
			is_temporal		: true,
			caller			: self
		}
		// get the instance, built and render
			const reference_component = await get_instance(instance_options)
										await reference_component.build(true)

			// Permission guard: users without read access to the autocomplete component
			// see a "No access" warning modal and we bail out early.
			if(reference_component.permissions<1){
				const label = get_label.no_access  || 'No access here'

				// modal
				ui.attach_to_modal({
					header	: get_label.warning || 'Warning',
					body	: label+': '+ render_value(reference_component.label, 'text'), // a string body is parsed as HTML
					footer	: false,
					size	: 'small' // string size big|normal
				})
				return false
			}
			// data_limit. Only one locator is allowed by reference tag. Instance only:
			// the ontology node is shared, so it is not set there. Read by the
			// client cap data_limit_reached (autocomplete / add_new_element paths).
			reference_component.context.properties = Object.assign({}, reference_component.context.properties, {data_limit : 1})
			// force to prevent to show tool buttons
			reference_component.show_interface.tools = false

			const reference_component_node = await reference_component.render()

		// save_animation
			reference_component.show_interface.save_animation = false

		// change data to set empty value in the component (it saved in Session instead DDBB)
			// Pre-populate the autocomplete with the locator already attached to this tag
			// (if any), so the user sees the current selection and can change or clear it.
			// `action: 'set_data'` replaces the component's in-memory value without a
			// server round-trip; `value: null` clears if no prior locator exists.
			const changed_data = [Object.freeze({
				action	: 'set_data',
				// locator is ALWAYS an array now (see its construction): an empty
				// one must still clear the autocomplete, exactly as null did.
				value	: locator.length > 0 ? locator : null
			})]

		// fix instance changed_data (see set_temporal_value: a plain refresh re-read an empty value)
			await set_temporal_value(reference_component, changed_data)

	// header
		const header = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'header'
		})
		// header_label. created label with Title case (first letter to uppercase)
			const header_label		= render_value(view_tag.label || 'Reference', 'text')
			ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'label',
				inner_html		: header_label,
				parent			: header
			})

	// body
		const body = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'body content fill_vertical text_area_reference_selector'
		})
	// new tag
		const new_tags_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'new_tags_container',
			parent			: body
		})
			const new_tags_label = ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'label new_tags_label',
				inner_html		: get_label.new_tag || 'New tag',
				parent			: new_tags_container
			})
			new_tags_container.appendChild(reference_component_node)

	// Previous values to be reused
		const existing_tags_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'existing_tags_container',
			parent			: body
		})
			const existing_tags_label = ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'label existing_tags_label',
				inner_html		: get_label.reuse_tag || 'Reuse tag',
				parent			: existing_tags_container
			})
			// Build one clickable chip per reusable locator. The chip stores its locator
			// as `.data` and uses a boolean `.activated` flag to track toggle state.
			// Only one chip can be selected at a time; selecting a chip sets
			// `selected_tag.reuse = true` and overwrites `selected_tag.tag_id` so that
			// "Apply" uses the existing locator instead of creating a new one.
			const ar_existing_value_node =[]
			for (let i = 0; i < existing_values.length; i++) {

				const current_value = existing_values[i]
				const existing_value_node = ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'value',
					// tag_id is appended to tell apart the same term used by several tags
					inner_html		: render_value(current_value.display_value + ' [' + current_value.tag_id + ']', 'text'),
					parent			: existing_tags_container
				})
				existing_value_node.data = current_value

				existing_value_node.activated = false
				existing_value_node.key = i
				ar_existing_value_node.push(existing_value_node)
				existing_value_node.addEventListener("mouseup", async function(e) {
					e.stopPropagation()
					// remove all selected node classes
					for (let i = ar_existing_value_node.length - 1; i >= 0; i--) {
						if(ar_existing_value_node[i].key !== existing_value_node.key){
							ar_existing_value_node[i].classList.remove('selected_tag')
							ar_existing_value_node[i].activated = false
						}
					}
					if(existing_value_node.activated){
						// Second click on the same chip: deselect and revert to new-tag mode.
						existing_value_node.activated = false
						existing_value_node.classList.remove('selected_tag')
						// reset the selected tag_id with the original tag_id
						selected_tag.tag_id = view_tag.tag_id
						selected_tag.reuse = false
						selected_tag.fallback_value = null
					}else{
						// First click: select this chip. Override selected_tag so "Apply"
						// will reuse this locator's tag_id rather than creating a new one.
						existing_value_node.activated = true
						existing_value_node.classList.add('selected_tag')
						// set the selected tag_id with the selection
						selected_tag.tag_id = existing_value_node.data.tag_id
						selected_tag.reuse = true
						selected_tag.fallback_value = existing_value_node.data.display_value
					}
					// temporal portal. Shows the reused term (or the tag original value on
					// deselect) so the 'New tag' field never contradicts the selection.
					// Same shape as the initial set_data (the stored entry), minus the client-only display_value.
					const { display_value: _display_value, ...reused } = clone(existing_value_node.data)
					const temp_value = existing_value_node.activated
						? [reused]
						: (locator.length > 0 ? locator : null)
					await set_temporal_value(reference_component, [Object.freeze({
						action	: 'set_data',
						value	: temp_value
					})])
				})
			}

	// footer
		const footer = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'footer content'
		})

		// button remove
			const button_remove = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'danger remove',
				text_content	: get_label.delete || 'Delete',
				parent			: footer
			})
			// When the user click on remove button, two actions happens:
			// first, delete the section in the server
			// second, remove the tag from the text_area
			button_remove.addEventListener("click", async function(e){
				e.stopPropagation()
				// ask to user if really want delete the note
				const delete_label = get_label.are_you_sure_to_delete_reference || 'Are you sure you want to delete this reference?'
				// if yes, delete the note section in the server
				if(window.confirm(delete_label)) {

					// shared tag. A reused tag_id is carried by several text fragments that share
					// ONE locator: deleting one fragment must not unlink the locator the others
					// still point at. Checked BEFORE the unlink so its answer is still read first.
					const used_elsewhere = is_tag_used_out_of_selection(text_editor, view_tag.tag_id)

					if(locator.length > 0 && !used_elsewhere){

						// if the locator is not empty, remove it of the component.
						// Its ANSWER is READ: on a refusal the locator is still linked, so
						// stripping the reference attribute from the text and closing the
						// modal would leave the prose without a reference while the
						// relation survives in the database — the screen asserting the
						// version that did not happen.
						// (!) No toast here: the refusal travelled through change_value ->
						// data_manager.request, which published its ApiError, and
						// error_dispatch's deduped_toast rendered it ONCE. A direct
						// render_error_toast would double-notice the same failure.
						// ALL the tag locators are removed in one save: legacy data can hold
					// more than one locator by tag, and unlinking only the first one
					// left the rest alive in the tags_reference portal.
					const removed = await component_tags_reference.unlink_record(locator);
						// refresh the component of the tags to get the real data
						// component_tags_reference.reset_filter_data()
						if (removed!==true) {
							return
						}
					}
					// remove the reference attribute of the text selected in the component_text_area
						text_editor.remove_reference()

					// text_area. Prepare the text_editor to save setting it in dirty mode and save the change
						text_editor.set_dirty(true)
						// text_editor.save()

					// remove the modal
						modal.remove()
				}
			})

		// button Apply reference
			const button_apply = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'success apply check',
				text_content	: get_label.apply || 'Apply',
				parent			: footer
			})
			button_apply.addEventListener('mouseup', async function(e) {
				e.stopPropagation()

				// reuse check. The temporal portal shows the reused term, but the user can still
				// change it after selecting a reuse chip: then the reuse is discarded and the
				// temporal portal value is applied to this tag (what the screen shows is applied).
				if (selected_tag.reuse===true) {
					const temp_entries	= reference_component.data.entries || []
					const reused_data	= existing_values.find(el => el.tag_id===selected_tag.tag_id)
					const is_reused		= reused_data && temp_entries.length===1
						&& temp_entries[0].section_tipo===reused_data.section_tipo
						&& same_section_id(temp_entries[0].section_id, reused_data.section_id)
					if (!is_reused) {
						selected_tag.tag_id	= view_tag.tag_id
						selected_tag.reuse	= false
					}
				}

				// save the locator when is a new tag_id
				// if a reuse is active, the locator already exist into the portal
				if(selected_tag.reuse === false){

					const temp_entries = reference_component.data.entries

					// If the autocomplete is empty (user clicked Apply without selecting
					// a record), treat this as a delete: remove the tag from the editor.
					if(!temp_entries || temp_entries.length === 0){
						button_remove.click()
						return
					}

					// set the tag_id and tag_type into the locator to be saved
					// Stamp the tag_id and tag_type from the clicked view-tag onto the
					// new locator so the server can correlate it back to this text span.
					// (cloned: the temporal portal value is kept intact if the link is refused)
					const new_locator = clone(temp_entries[0])
						new_locator.tag_id = view_tag.tag_id
						new_locator.tag_type = 'reference'

					// remove type from locator to be set as preferences says in server.
					// see the ontology node properties
					delete new_locator.type

					// Persist the locator into the tags_reference portal. `link_records`
					// is the v7 relation verb (it stamps from_component_tipo and saves
					// through the normal portal change_value path); the v6 `add_value`
					// this code shipped with never existed in the v7 client, so Apply
					// crashed here and the reference never reached the text.
					// THE OUTCOME IS READ. `link_record`'s bare boolean cannot tell the
					// one benign non-landing — `duplicate`, the locator is ALREADY linked,
					// and the span must still be stamped — from a real refusal
					// (data_limit, api_error, refused_by_server), which must NOT stamp
					// anything: a reference attribute over an unsaved relation points the
					// prose at a link the database does not hold. So the door is called by
					// its outcome-returning name and the refusal reason decides.
					// (!) No toast here: a refusal that came from the server travelled
					// through change_value -> data_manager.request, which published its
					// ApiError, and error_dispatch's deduped_toast rendered it ONCE. A
					// direct render_error_toast would double-notice the same failure.
					// ONE LOCATOR BY TAG. The previous tag locators are replaced, not kept:
					// keeping them piled up every pick of the tag in the tags_reference
					// portal, and a value deleted in this modal (temporal) never left it.
					// - new locator already linked to the tag: only the others are unlinked
					//   (link_records would refuse it as `duplicate` before its removes run).
					// - else: `replace_entries` removes them in the SAME save as the insert.
					const same_locator = (el) => el.section_tipo===new_locator.section_tipo
						&& same_section_id(el.section_id, new_locator.section_id)
					const already_in_tag = locator.some(same_locator)
					if (already_in_tag) {
						const stale_entries = locator.filter(el => !same_locator(el))
						if (stale_entries.length > 0) {
							const unlinked = await component_tags_reference.unlink_record(stale_entries)
							if (unlinked!==true) {
								return
							}
						}
					}else{
						const link_outcome	= await component_tags_reference.link_records([new_locator], {
							replace_entries : locator
						});
						const already_linked	= link_outcome.refused.some(el => el.reason==='duplicate')
						if (link_outcome.linked.length!==1 && already_linked===false) {
							console.error('(!) [render_reference] reference NOT stamped: link refused', link_outcome.refused);
							return
						}
					}

					// get the data from the new locator
					// Look up the datum.data entry for the newly added locator so we can
					// resolve its display string (entries / fallback_value).
					// Matching on section_id + section_tipo is sufficient here because the
					// portal has already disambiguated the entry by the time we reach this
					// point (from_component_tipo is commented out — left for reference).
					const locator_data = new_locator
					 	? reference_component.datum.data.find(el =>
					 		// el.from_component_tipo === new_locator.from_component_tipo &&
							same_section_id(el.section_id, new_locator.section_id) &&
 							el.section_tipo	=== new_locator.section_tipo
					 	  )
					 	: null

					 // is possible that user don't select any text (collapse selection), in those cases it will insert a text value of the locator or empty text.
					 // get the resolution of the new locator (entries in current lang, else
					 // the server fallback slice — see get_display_value wire notes)
					 // if nothing resolves, empty space is used to create the text for the collapse selection
					 selected_tag.fallback_value = get_display_value(locator_data) || ' '
				 }else if (selected_tag.tag_id!==view_tag.tag_id && locator.length > 0
					&& !is_tag_used_out_of_selection(text_editor, view_tag.tag_id)) {
					// reuse case. The span moves to another tag_id: unlink the original
					// tag locators to prevent orphan values in the tags_reference portal
					// (only when no other text fragment still carries the original tag_id)
					const unlinked = await component_tags_reference.unlink_record(locator)
					if (unlinked!==true) {
						return
					}
				 }

				// create the new tag for the reference, it's necessary to change the referenceIn tag only
					const tag_type		='reference'

				// Build a fresh view-tag object from selected_tag's resolved state and
				// pass it to `text_editor.set_reference()`. The view-tag's `data` field
				// carries the tag_id that CKEditor serialises into the rich-text model.
				const reference_tag = {
					type	: tag_type,
					// reuse case. The label follows the reused tag_id (else 'reference 5' labelled tag 3)
					label	: selected_tag.reuse===true
						? 'reference ' + selected_tag.tag_id
						: selected_tag.label,
					tag_id	: selected_tag.tag_id,
					state	: selected_tag.state,
					data	: selected_tag.tag_id
				}
				const tag = self.build_view_tag_obj(reference_tag, reference_tag.tag_id)
				const reference_obj = {
					locator_text_value	: selected_tag.fallback_value,
					new_data_obj		: tag
				}

				text_editor.set_reference(reference_obj)

				// text_area. Prepare the text_editor to save setting it in dirty mode and save the change
					text_editor.set_dirty(true)
					// text_editor.save()

				// remove the modal
					modal.remove()
			})

	// save editor changes to prevent conflicts with modal components changes
		// text_editor.save()

	// modal. Create a standard modal with the note information
		const modal = ui.attach_to_modal({
			header	: header,
			body	: body,
			footer	: footer
			// size	: 'small' // string size big|normal
		})
		// when the modal is closed the section instance of the note need to be destroyed with all events and components
		// (!) The temporal component holds Session-side state on the server. It must be
		// explicitly reset (value → null) and then destroyed so the Session entry is
		// cleared and the instance is removed from the instance registry. Failure to do
		// so would leak the temporal component across navigation events.
		modal.on_close = async () => {

			if( reference_component.data.entries){
				// change data to set empty value in the component (it saved in Session instead DDBB)
					const changed_data = [Object.freeze({
						action	: 'set_data',
						id		: null,
						value	: null
					})]

				// fix instance changed_data
					await reference_component.change_value({
						changed_data	: changed_data,
						refresh			: false
					})
				// destroy all of the component, it and his own subcontext instances
					reference_component.destroy(true,true,true)
			}
		}


	return true
}//end render_note



// @license-end
