// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL, DEDALO_API_URL */
/*eslint no-undef: "error"*/



// imports
	import {ui} from '../../../../common/js/ui.js'
	import {object_to_url_vars, open_window} from '../../../../common/js/utils/index.js'
	import {may_run, root_only_note} from '../../../js/door_capability.js'
	import {render_hierarchies_import_block} from './render_hierarchies_import.js'



/**
* RENDER_ADD_HIERARCHY
* Client-side renderer for the `add_hierarchy` maintenance widget.
*
* This widget lets administrators import thesaurus hierarchy files into a
* running Dédalo installation from the Area Maintenance panel (the terminal
* installer offers the same choice at install time).
*
* Architecture notes:
*   - The constructor is a no-op stub. All logic lives on the prototype.
*   - `add_hierarchy.js` assigns `render_add_hierarchy.prototype.list` to both
*     `add_hierarchy.prototype.edit` and `add_hierarchy.prototype.list`, so
*     this single render method serves both render modes.
*   - Widget data is fetched by `area_maintenance.prototype.get_value` (shared),
*     which calls the `dd_area_maintenance_api` / `get_widget_value` action and
*     returns the `add_hierarchy::get_value()` payload:
*       {
*         hierarchies              : Array   – available hierarchy file descriptors
*         installed_hierarchies    : Array   – hierarchies whose term data is imported (each has a `tld` property)
*         hierarchy_files_dir_path : string  – server-side path shown for reference
*         hierarchy_typologies     : Array   – grouping categories for the hierarchy list
*         root_profile_grants      : Object|null – hierarchies the profile of root may write
*       }
*   - The actual import UI (checkbox list + "Import hierarchies" button) is
*     rendered by `render_hierarchies_import_block` (./render_hierarchies_import.js),
*     this widget's own module.
*
* Exported symbols:
*   - render_add_hierarchy  (constructor, prototype assigned to add_hierarchy)
*/
export const render_add_hierarchy = function() {

	return true
}//end render_add_hierarchy



/**
* LIST
* Creates the nodes of current widget.
* The created wrapper will be append to the widget body in area_maintenance
* @param {Object} options
* 	Sample:
* 	{
*		render_level : "full"
*		render_mode : "list"
*   }
* @returns {HTMLElement} wrapper
* 	To append to the widget body node (area_maintenance)
*/
render_add_hierarchy.prototype.list = async function(options) {

	const self = this

	const render_level = options.render_level || 'full'

	// content_data
		const content_data = await get_content_data_edit(self)
		if (render_level==='content') {
			return content_data
		}

	// wrapper. ui build_edit returns widget wrapper
		const wrapper = ui.widget.build_wrapper_edit(self, {
			content_data : content_data
		})
		// set pointers
		wrapper.content_data = content_data


	return wrapper
}//end list



/**
* GET_CONTENT_DATA_EDIT
* Builds the inner content DOM tree for the add_hierarchy widget.
*
* Responsibilities:
*   1. Reads the widget's current value (populated by `add_hierarchy.get_value`
*      via the shared `area_maintenance.prototype.get_value` method).
*   2. Flattens the `installed_hierarchies` array into a plain lowercase-TLD array
*      so that `render_hierarchies_import_block` can mark already-installed
*      hierarchies without performing a deep object comparison.
*   3. Defines a post-import callback (`fn_callback`) that appends a "Reload"
*      button to `body_response` after a successful import, triggering a
*      content-only widget refresh.
*   4. Delegates the hierarchy checkbox list and import button to
*      `render_hierarchies_import_block` (./render_hierarchies_import.js).
*   5. Appends a `body_response` div after the import block to receive
*      post-import feedback and the reload button injected by `fn_callback`.
*
* Data shape expected in `self.value`:
*   {
*     hierarchies              : Array<{label:string, tld:string, typology:number, has_data:boolean}>  // hierarchy.json client view
*     installed_hierarchies    : Array<{tld:string, ...}>  // <tld>1 term data present, or an active empty-by-design thesaurus
*     hierarchy_files_dir_path : string
*     hierarchy_typologies     : Array<{label:string, typology:number}>
*   }
*
* (!) `fn_callback` closes over `body_response`, which is only appended to
*     `content_data` AFTER the callback is defined. The reference is resolved at
*     call time (not definition time), so the closure is safe — but take care
*     when reordering DOM construction below.
*
* @param {Object} self - The `add_hierarchy` widget instance (carries `self.value`).
* @returns {HTMLElement} content_data - Root div containing the hierarchy import UI.
*/
const get_content_data_edit = async function(self) {

	// short vars
		const value = self.value || {}

	// content_data
		const content_data = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'content_data add_hierarchy_content'
		})

	// section heading (kit eyebrow — matches the other maintenance widgets)
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'dd_eyebrow',
			inner_html		: get_label.import_hierarchies || 'Import hierarchies',
			parent			: content_data
		})

	// short vars
		const hierarchies				= value.hierarchies
		const hierarchy_files_dir_path	= value.hierarchy_files_dir_path
		const hierarchy_typologies		= value.hierarchy_typologies
		const installed_hierarchies			= []
		const installed_hierarchies_length	= value.installed_hierarchies?.length
		// Flatten installed_hierarchies objects to lowercase TLD strings.
		// render_hierarchies_import_block uses Array.includes() for installed-state detection,
		// so a plain string array is required (not the full server objects).
		for (let i = 0; i < installed_hierarchies_length; i++) {
			const item = value.installed_hierarchies[i]
			if (item.tld) {
				installed_hierarchies.push( item.tld.toLowerCase() )
			}else{
				// Guard: items without a tld property are skipped to avoid pushing
				// undefined into the array, which would break the includes() check.
				console.error('Ignored empty tld item from installed_hierarchies:', item);
			}
		}

	// callback. If exec on success
		// This function is called by render_hierarchies_import_block after a fully
		// successful import. It adds a "Reload" button so the operator can refresh
		// the widget without a full page reload.
		function fn_callback(api_response) {
			// add button refresh
			const button_refresh = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'light button_refresh',
				inner_html		: get_label.reload || 'Reload',
				parent			: body_response
			})
			button_refresh.addEventListener('click', async function(e) {
				e.stopPropagation()

				// the value on hand is older than the import: read it again, or the rows
				// just imported still show as not installed. A failed read is said by the
				// refresh (render_read_state) — never the old rows
				button_refresh.classList.add('button_spinner')
				try {
					self.value = await self.get_value()
				} catch (error) {
					console.error(error)
				} finally {
					button_refresh.classList.remove('button_spinner')
				}

				// render_level:'content' swaps only content_data, avoiding a full DOM rebuild.
				// destroy:true ensures old event listeners are cleaned up before re-render.
				self.refresh({
					build_autoload	: false,
					render_level	: 'content',
					destroy			: true
				})
			})
		}

	// the re-import of an installed hierarchy is the superuser's (server capability):
	// its rows are listed but cannot be ticked, and the panel says who may
		root_only_note(value, 'reset_hierarchies', content_data, get_label.reimport_hierarchies_title || 'Re-import installed hierarchies')

	// hierarchies_import_node (./render_hierarchies_import.js).
		// Passes the flattened installed_hierarchies array and the post-import callback.
		// default_checked is empty ([]) so no hierarchies are pre-selected on open —
		// the operator must explicitly choose which ones to import.
		const hierarchies_import_options = {
			hierarchies					: hierarchies,
			installed_hierarchies		: installed_hierarchies,
			hierarchy_files_dir_path	: hierarchy_files_dir_path,
			hierarchy_typologies 		: hierarchy_typologies,
			default_checked				: [],
			callback					: fn_callback,
			may_reset					: may_run(value, 'reset_hierarchies'),
			// live name/TLD filter — admins locate a hierarchy in the long list fast
			show_filter					: true,
			// Route the import through the maintenance widget action (widget_request →
			// add_hierarchy::install_hierarchies).
			import_request				: {
				dd_api	: 'dd_area_maintenance_api',
				action	: 'widget_request',
				source	: {
					type	: 'widget',
					model	: 'add_hierarchy',
					action	: 'install_hierarchies'
				}
			},
			// Destructive re-import of ticked, already-installed hierarchies (the additive
			// import skips those; this deletes and re-seeds them). Routes to add_hierarchy::reset_hierarchies.
			reset_request				: {
				dd_api	: 'dd_area_maintenance_api',
				action	: 'widget_request',
				source	: {
					type	: 'widget',
					model	: 'add_hierarchy',
					action	: 'reset_hierarchies'
				}
			}
		}
		const hierarchies_import_node = render_hierarchies_import_block(hierarchies_import_options)
		content_data.appendChild(hierarchies_import_node)

	// the write access earlier versions gave to the profile of root (RDA-929)
		const grants_node = render_root_profile_grants(value.root_profile_grants)
		if (grants_node) {
			content_data.appendChild(grants_node)
		}

	// body_response
		// Placeholder div that receives dynamic content after a successful import
		// (the "Reload" button injected by fn_callback above).
		const body_response = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'body_response'
		})
		// add at end body_response
		content_data.appendChild(body_response)


	return content_data
}//end get_content_data_edit



/**
* RENDER_ROOT_PROFILE_GRANTS
* The hierarchies the profile of root may write, for an administrator to judge: nothing
* is changed here (RDA-929; producer: area_maintenance/widgets/root_profile_grants.ts).
*
* (!) `null` is NOT an empty list: root has no profile, or the list was not read. The panel
* then shows nothing, and never says "none".
*
* @param {Object|null|undefined} grants
* 	{profile:{section_tipo, section_id, label}, users:number, hierarchies:[{tld, label, section_tipos}]}
* @returns {HTMLElement|null} null when there is nothing to show
*/
const render_root_profile_grants = function(grants) {

	if (!grants?.hierarchies?.length) {
		return null
	}
	const {profile, users, hierarchies} = grants

	const node = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'root_profile_grants'
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		text_content	: get_label.root_profile_grants || 'Access given to the profile of root',
		parent			: node
	})
	const profile_name	= profile.label || String(profile.section_id)
	const info			= get_label.root_profile_grants_info || 'Earlier versions gave the profile of root write access to every hierarchy that root or the installer set up. That profile is "${profile}", and ${users} other users have it. Access an administrator gave on purpose is listed too. Nothing is changed here: open the profile and remove the access those users should not have.'
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_note state_warning',
		// functions, not strings: a '$' in a stored name is not a replacement pattern
		text_content	: info.replace('${profile}', () => profile_name).replace('${users}', () => String(users)),
		parent			: node
	})
	const list = ui.create_dom_element({
		element_type	: 'ul',
		class_name		: 'root_profile_grants_list',
		parent			: node
	})
	hierarchies.forEach(({tld, label, section_tipos}) => {
		ui.create_dom_element({
			element_type	: 'li',
			text_content	: `${label || tld} [${tld}]: ${section_tipos.join(', ')}`,
			parent			: list
		})
	})
	const button_open = ui.create_dom_element({
		element_type	: 'button',
		class_name		: 'light button_open_profile',
		text_content	: `${get_label.open || 'Open'}: ${profile_name}`,
		parent			: node
	})
	button_open.addEventListener('click', (e) => {
		e.stopPropagation()
		open_window({
			url		: DEDALO_CORE_URL + '/page/?' + object_to_url_vars({
				tipo			: profile.section_tipo,
				id				: profile.section_id,
				mode			: 'edit',
				menu			: false,
				session_save	: false
			}),
			name	: 'record_view_' + profile.section_id
		})
	})

	return node
}//end render_root_profile_grants



// @license-end
