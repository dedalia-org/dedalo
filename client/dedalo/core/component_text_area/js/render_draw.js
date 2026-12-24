// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG */
/*eslint no-undef: "error"*/



// imports
	import {ui} from '../../common/js/ui.js'
	import {render_value} from '../../common/js/utils/render_escape.js'
	import {get_instance, find_instances} from '../../common/js/instances.js'
	import {clone, same_section_id} from '../../common/js/utils/index.js'
	import {get_reuse_values} from './tag_reuse_values.js'
	import {render_layer_selector} from './render_edit_component_text_area.js'



/**
* RENDER_DRAW
* Opens a modal dialog that allows the user to assign or reassign a thesaurus
* locator to an existing 'draw' tag embedded in a component_text_area rich-text
* field, and to select the image layer that the drawing should be linked to.
*
* Flow overview:
*  1. Resolve the sibling component_tags_draw instance (persisted locators).
*  2. Determine the current locator already stored for the clicked tag (if any),
*     and collect all previously used locators in this record for the "Reuse tag"
*     shortcut panel.
*  3. Instantiate a temporary reference portal component (portal-style autocomplete
*     that searches the thesaurus) so the user can pick a new target concept.
*  4. Build a three-section modal:
*       - Header  : tag id + layer id derived from view_tag.label.
*       - Body    : (a) new-tag search portal, (b) reuse-from-history list,
*                   (c) layer selector (delegates to render_layer_selector).
*       - Footer  : "Delete" (unlinks the locator) and "Apply" (saves the locator).
*  5. On "Apply" the chosen locator is injected into component_tags_draw via
*     add_value(), the editor tag is re-created with the new layer, and the modal
*     is closed.
*  6. On modal close, the temporary reference component is cleared and destroyed
*     so it does not pollute the instance registry.
*
* Ontology prerequisites:
*  - The text_area section must have a tags_draw component configured
*    (see rsc30, rsc1368).
*  - context.features must expose references_section_tipo,
*    references_component_tipo, and references_component_model pointing to a
*    portal-type component capable of thesaurus lookup.
*
* Called from view_default_edit_text_area when the user clicks "button_draw"
* on an already-selected draw tag in the CKEditor toolbar.
*
* @param {Object} options
* @param {Object} options.self         - The component_text_area instance that owns the tag.
* @param {Object} options.text_editor  - The active service_ckeditor instance.
* @param {number} options.i            - Index of the active editor within the component
*                                        (used to scope the editor to the right input).
* @param {Object} options.tag          - The view-tag object for the draw tag being edited.
*                                        Shape: { tag_id, tag_type:'draw', label, state, layers, … }
* @returns {Promise<boolean>} Resolves to true on success, false when prerequisites
*                             are missing (no tags_draw component, no permissions).
*/
export const render_draw = async function(options) {

	// options
		const self			= options.self
		const text_editor	= options.text_editor
		const i				= options.i
		const view_tag		= options.tag
		const tags_draw		= self.properties.tags_draw // the component with all locators of draw tags
		const selected_tag	= clone(options.tag)
			selected_tag.reuse = false

	// component with the tag data
	// Locate the already-rendered sibling component_tags_draw for this section/record.
	// This component stores all draw-tag locators for the current record and is
	// responsible for persisting add/unlink operations to the server.
		const tag_component_options = {
			tipo			: tags_draw.tipo,
			section_tipo	: self.section_tipo,
			section_id		: self.section_id,
			mode			: 'edit',
			lang			: page_globals.dedalo_data_nolan
		}
		// get the reference component instance
		const found_instances		= find_instances(tag_component_options)
		const component_tags_draw	= found_instances.length > 0
			? found_instances[0]
			: null

		if(!component_tags_draw){
			console.error("Error! misconfigured text area with draw, the tags draw component is not available, create new one in the ontology, see rsc30 and rsc1368");
			return false
		}

		// found_tag_data: the datum entry whose tipo/section matches this component,
		// giving access to the full entries array of stored draw locators for the record.
		const found_tag_data = component_tags_draw.datum.data.find(el =>
			el.tipo===component_tags_draw.tipo &&
			el.section_tipo===component_tags_draw.section_tipo &&
			el.section_id==component_tags_draw.section_id)

		// all_tag_data: flat array of every draw-tag locator entry stored for this record;
		// used to build the "Reuse tag" list of previously used concepts.
		const all_tag_data = found_tag_data && found_tag_data.entries
			? found_tag_data.entries
			: []

		// ar_tags_values: the component's current live data entries (may differ from
		// datum if unsaved changes are pending in the session).
		const ar_tags_values = component_tags_draw.data.entries

		// locator: the existing stored locator(s) for the specific tag_id the user clicked.
		// ALWAYS an array (empty = the tag has no linked concept yet): the Delete handler
		// reads `locator.length`, which crashed on null for a record without draw locators.
		const locator = (ar_tags_values)
			? ar_tags_values.filter(el => el.tag_id === view_tag.tag_id && el.tag_type === 'draw')
			: []
		// alias used in apply (locator name is shadowed there)
		const current_tag_locators = locator

		// the locators the user can reuse, each with its display_value
		const existing_values = get_reuse_values(component_tags_draw, all_tag_data)

	// get the reference portal
	// used as temporal portal to search into thesaurus and get the locator to be assigned to the tag
		const references_section_tipo		= self.context.features.references_section_tipo // the section with a empty autocomplete to be use to search
		const references_component_tipo		= self.context.features.references_component_tipo // empty autocomplete to be use to search
		const references_component_model	= self.context.features.references_component_model

	// reference_component
	// A transient (is_temporal: true) portal component is spun up so the user can
	// search and select a thesaurus concept without creating a persistent record.
	// section_id is forced to 1 as a SENTINEL — no real section backs this instance,
	// and the server's save/read doors treat it as record-less rather than as an
	// address (WC-059, src/core/section/record/temporal.ts). There is no
	// server-side temporal store in the TS engine.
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
			if(reference_component.permissions<1){
				const label = get_label.no_access  || 'No access here'

				// modal
				// (!) The modal variable assigned here is intentionally unused after this
				// early-return path; it is created solely to display the warning to the user.
				const modal = ui.attach_to_modal({
					header	: get_label.warning || 'Warning',
					body	: label+': '+ render_value(reference_component.label, 'text'), // a string body is parsed as HTML
					footer	: false,
					size	: 'small' // string size big|normal
				})
				return false
			}
			// force to prevent to show tool buttons
			// Tool buttons (save, restore, etc.) must not appear inside the modal panel
			// because the component is transient and saves are managed by component_tags_draw.
			reference_component.show_interface.tools = false

			const reference_component_node = await reference_component.render()

		// save_animation
		// Suppress the spinning save animation — saves are deferred to the modal's Apply action.
			reference_component.show_interface.save_animation = false

		// change data to set empty value in the component (it saved in Session instead DDBB)
		// Pre-populate the reference component with the existing locator for this tag so the
		// user sees the currently linked concept; value is null when no locator exists yet.
			const changed_data = [Object.freeze({
				action	: 'set_data',
				value	: locator.length > 0 ? locator : null
			})]

		// fix instance changed_data
		// Trigger build_autoload so dependent sub-components (autocomplete dropdown, etc.) refresh.
		// (!) The refresh reuses the save response: the read door of a temporal instance serves
		// an EMPTY value by design (WC-059), so a plain refresh re-read wiped the value just set
		// and Apply on the empty picker ran the Delete path.
			const set_data_response = await reference_component.change_value({
				changed_data	: changed_data,
				refresh			: false
			})
			await reference_component.refresh({
				build_autoload		: true,
				tmp_api_response	: set_data_response
			})

	// header
	// The modal header identifies the tag by its numeric id and the linked image layer id.
	// view_tag.label encodes both as "tagId:layerId" (colon-separated), so we split it
	// to present them in a friendlier format.
		const header = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'header'
		})
		// header_label. created label with Title case (first letter to uppercase)
			const ar_info_label = view_tag.label.split(':')
			const header_label = `${get_label.tag || 'Tag'} id: ${render_value(ar_info_label[0], 'text')} | ${get_label.layer || 'Layer'} id: ${render_value(ar_info_label[1], 'text')} `
			ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'label',
				inner_html		: header_label,
				parent			: header
			})

	// body
		const body = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'body content fill_vertical text_area_draw_selector'
		})
	// new tag
	// Upper section: renders the transient reference portal so the user can search
	// for a new concept to link to this draw tag.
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
	// Lower section: lists concepts already linked to other draw tags in this record,
	// letting the user pick one without re-searching the thesaurus.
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
			// ar_existing_value_node: tracks rendered span nodes so the mutual-exclusion
			// logic (only one reuse item selected at a time) can clear sibling .selected_tag.
			const ar_existing_value_node = []
			for (let i = 0; i < existing_values.length; i++) {

				const current_value = existing_values[i]

				// Deduplicate by section_tipo + section_id so that the same concept linked
				// from multiple tags appears only once in the reuse list.
				const same_previous = ar_existing_value_node.find(el =>
					parseInt(el.data.section_id) === parseInt(current_value.section_id) &&
					el.data.section_tipo === current_value.section_tipo
				)

				if(same_previous){
					continue
				}

				const existing_value_node = ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'value',
					inner_html		: render_value(current_value.display_value || `${current_value.section_tipo} ${current_value.section_id}`, 'text'),
					parent			: existing_tags_container
				})
				// existing_value_node.data = current_value
				// Attach the locator data directly to the DOM node so the Apply handler
				// can read it without an additional lookup.
				existing_value_node.data = current_value
				existing_value_node.activated = false
				existing_value_node.key = i
				ar_existing_value_node.push(existing_value_node)
				existing_value_node.addEventListener("mouseup", function(e) {
					e.stopPropagation()
					// remove all selected node classes when user click in one of them
					// Deselect every other node before toggling the clicked one so the
					// selection is always exclusive (radio-button semantics).
					for (let i = ar_existing_value_node.length - 1; i >= 0; i--) {
						if(ar_existing_value_node[i].key !== existing_value_node.key){
							ar_existing_value_node[i].classList.remove('selected_tag')
							ar_existing_value_node[i].activated = false
						}
					}
					if(existing_value_node.activated){
						// Second click on an already-selected node: deselect it and revert
						// selected_tag.reuse to false so Apply falls back to the search portal.
						existing_value_node.activated = false
						existing_value_node.classList.remove('selected_tag')
						selected_tag.reuse = false
					}else{
						// First click: activate this node and store its locator in selected_tag
						// so the Apply handler knows which concept to persist.
						existing_value_node.activated = true
						existing_value_node.classList.add('selected_tag')
						selected_tag.reuse = true
						selected_tag.data = current_value
					}
				})
			}

	// assign layer to tag
	// set_layer_selected is the callback passed to render_layer_selector. It is invoked
	// when the user confirms a layer choice in the layer panel.
	// It deletes the existing editor tag (to replace it) and then calls create_draw_tag
	// to insert a new one with the updated layer, then closes the modal.
		const set_layer_selected = function(options){
				// Remove the old draw tag from the editor before re-inserting with the new layer.
				// The Promise chain ensures the tag is fully removed before create_draw_tag fires.
				text_editor.delete_tag(options.data_tag).then(function(response){
					if(response){
						// Transition state to 'n' (normal) before re-creating, clearing any
						// transient edit states the tag may have carried.
						options.data_tag.state = 'n'
						self.create_draw_tag(options)
					}
				})
			// remove the modal
				modal.remove()
		}

		const layer_selector_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'layer_selector_container',
			parent			: body
		})
		// layer_selector_label
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'label layer_selector_label',
			inner_html		: get_label.set_img_layer || 'Set image layer',
			parent			: layer_selector_container
		})
		// layer_selector_node
		// Renders the list of image layers available in the linked image component.
		// The callback (set_layer_selected) fires when the user selects a layer.
		const layer_selector_node = render_layer_selector({
			self		: self,
			data_tag	: selected_tag,
			text_editor	: text_editor,
			callback	: set_layer_selected
		})
		if (layer_selector_node) {
			layer_selector_container.appendChild(layer_selector_node)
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

					if(locator.length > 0){

						// if the locator is not empty, remove it of the component.
						// unlink_record signals component_tags_draw to remove the locator
						// from its entries array and persist the change to the server.
						// Its ANSWER is READ: on a refusal the locator is still stored, so
						// removing the modal would play the grammar of a deletion that did
						// not happen. Keep the modal open and leave the tag alone.
						// (!) No toast here: the refusal travelled through change_value ->
						// data_manager.request, which published its ApiError, and
						// error_dispatch's deduped_toast rendered it ONCE. A direct
						// render_error_toast would double-notice the same failure.
						const removed = await component_tags_draw.unlink_record(locator[0]);
						if (removed!==true) {
							return
						}
					}

					// remove the modal
						modal.remove()
				}
			})

		// button Apply reference
		// Persists the selected locator (from the search portal or the reuse list) to
		// component_tags_draw via link_records(), then closes the modal.
			const button_apply = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'success apply check',
				text_content	: get_label.apply || 'Apply',
				parent			: footer
			})
			button_apply.addEventListener('mouseup', async function(evt) {

				// save the locator when is a new tag_id
				// if a reuse is active, the locator already exist into the portal
				// Determine the source of the locator:
				//   reuse===false → user picked via the search portal → read from reference_component.data.entries
				//   reuse===true  → user picked a previously used concept → read from selected_tag.data
				const locator = (selected_tag.reuse === false)
					? reference_component.data.entries
					: [selected_tag.data]

				if(!locator || locator.length === 0){
					// No concept selected in either the portal or the reuse list;
					// treat as an intent to remove (mimic the Delete button).
					button_remove.click()
					return
				}

				// set the tag_id and tag_type into the locator to be saved
				// Inject the current tag's identifiers into the locator before persisting,
				// so the server can correlate the locator with the correct draw tag.
				// (cloned: the source value (temporal portal or reuse chip) is kept intact on refusal)
				// (!) The 'type' property (relation type) is deliberately left out here.
				// The server derives the correct relation type from the ontology node properties
				// of the target concept, so a client-supplied value would conflict.
				// Also left out: the reuse chip's client-only `display_value`, and the stored
				// item `id` / `paginated_key` of the OTHER tag entry (the server mints a fresh id,
				// as link_records' own restore does). Destructured out, not deleted: same
				// absence on the wire, without the delete operator.
				const {
					type			: _type,
					display_value	: _display_value,
					id				: _id,
					paginated_key	: _paginated_key,
					...new_locator
				} = clone(locator[0])
				new_locator.tag_id		= view_tag.tag_id
				new_locator.tag_type	= 'draw'

				// unchanged. The tag already has this locator: nothing to save
				const unchanged = current_tag_locators.some(el =>
					el.section_tipo===new_locator.section_tipo && same_section_id(el.section_id, new_locator.section_id)
				)
				if (!unchanged) {
					// Persist through `link_records`, the v7 relation verb: the v6 `add_value` this
					// code shipped with never existed in the v7 client, so Apply threw here.
					// THE OUTCOME IS READ: on a refusal the modal stays open (nothing was saved).
					// `duplicate` is benign (the locator is already linked to this tag).
					// (!) No toast here: a server refusal was already noticed by error_dispatch,
					// and a client data_limit refusal raised its own alert.
					const link_outcome	= await component_tags_draw.link_records([new_locator])
					const already_linked	= link_outcome.refused.some(el => el.reason==='duplicate')
					if (link_outcome.linked.length!==1 && already_linked===false) {
						console.error('(!) [render_draw] draw locator NOT saved: link refused', link_outcome.refused);
						return
					}
				}

				// remove the modal
					modal.remove()
			})

	// save editor changes to prevent conflicts with modal components changes
		// text_editor.save()

	// modal. Create a standard modal with the note information
	// (!) modal must be declared after set_layer_selected and the button handlers because
	// those closures capture `modal` via the outer scope. JavaScript hoisting does not apply
	// to `const`, so any reference to `modal` inside those callbacks is only valid once the
	// declaration below is reached at runtime (the callbacks are never called before that point).
		const modal = ui.attach_to_modal({
			header	: header,
			body	: body,
			footer	: footer
			// size	: 'small' // string size big|normal
		})
		// when the modal is closed the section instance of the note need to be destroyed with all events and components
		// Clean up the transient reference component when the modal is dismissed without
		// pressing Apply — clear its value first so no stale locator remains in the session,
		// then fully destroy the instance (and its sub-context children) to free memory and
		// avoid stale entries in the instance registry.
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
}//end render_draw



// @license-end
