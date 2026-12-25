// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL, DEDALO_ROOT_WEB, console, alert, window */
/*eslint no-undef: "error"*/



// imports
	import {ui} from '../../../core/common/js/ui.js'
	import {is_in_flight_creation, request_once} from '../../../core/common/js/unknown_outcome.js'
	import {create_source} from '../../../core/common/js/common.js'
	import {broadcast_record_save, report_record_write} from '../../../core/common/js/utils/index.js'
	import {show_import_answer} from '../../../core/tools_common/js/import_report.js'



/**
* RENDER_TOOL_IMPORT_ZOTERO
*
* Client-side render module for the Zotero bibliographic import tool.
*
* Exports:
*   render_tool_import_zotero — hollow constructor whose prototype methods are
*     mixed into tool_import_zotero via prototype assignment (see tool_import_zotero.js).
*
* Prototype methods (assigned externally to tool_import_zotero.prototype):
*   edit — builds the full tool wrapper + content area in 'edit' mode.
*
* Internal helpers (module-private, not exported):
*   get_content_data_edit — assembles the file drop-zone, temporary-section
*     component inputs, and the "Import" button; wires the server request.
* Data flow:
*   1. tool_import_zotero.build() constructs service_upload in multi-file mode
*      (handles file uploads to the server's tmp dir) and service_tmp_section (renders a live
*      edit interface for optional metadata to be applied to every imported
*      record — e.g. project assignment).
*   2. render_tool_import_zotero.prototype.edit (→ get_content_data_edit) renders
*      both services and adds the "Import" button.
*   3. On button click the tool collects self.files_data (populated by
*      service_upload) and service_tmp_section.get_components_data(), then
*      issues a dd_tools_api / tool_request RQO to the PHP
*      tool_import_zotero::import_files() action.
*   4. The run's report is shown (tools_common/js/import_report.js); its button
*      reloads the page so the user can see the newly imported records.
*
* Key instance properties consumed here (set by tool_import_zotero):
*   self.files_data          {Array}  — the upload queue's ENTRY ARRAY, adopted
*     verbatim; each entry has at least { name, status, tmp_name, previewElement }.
*   self.service_upload      {Object} — service_upload instance (multiple:true);
*     render() returns an HTMLElement with the upload queue UI.
*   self.service_tmp_section {Object} — service_tmp_section instance; render()
*     returns component nodes; get_components_data() extracts current values.
*   self.tool_config         {Object} — Registered tool configuration from dd1633;
*     contains ddo_map (component descriptors) and import_mode ('section' | null).
*   self.key_dir             {string} — Temporary upload directory key built from
*     caller.tipo + '_' + caller.section_tipo (e.g. 'oh17_oh1'); tells the
*     server where to find the uploaded files.
*   self.caller              {Object} — The component or section that opened the
*     tool; provides tipo, section_tipo, section_id for the server RQO.
*/
export const render_tool_import_zotero = function() {

	return true
}//end render_tool_import_zotero



/**
* EDIT
* Render node for use in current mode
*
* Builds the full tool wrapper for 'edit' mode. If options.render_level is
* 'content', the raw content_data node is returned immediately without a
* wrapper (used by callers that embed the tool inside another container).
*
* @param {Object} options - Render options
* @param {string} [options.render_level='full'] - 'full' returns the complete
*   wrapper; 'content' returns only the inner content_data node.
* @returns {Promise<HTMLElement>} Resolves to the wrapper (render_level='full')
*   or to the content_data node (render_level='content').
*/
render_tool_import_zotero.prototype.edit = async function(options) {

	const self = this

	// options
		const render_level = options.render_level || 'full'

	// content_data
		const content_data = await get_content_data_edit(self)
		if (render_level==='content') {
			return content_data
		}

	// wrapper. ui build_edit returns component wrapper
		const wrapper = ui.tool.build_wrapper_edit(self, {
			content_data : content_data
		})
		wrapper.content_data	= content_data


	return wrapper
}//end render_tool_import_zotero



/**
* GET_CONTENT_DATA_EDIT
*
* Assembles the content area for the Zotero import tool in edit mode.
*
* The content area contains (in DOM order, appended to a DocumentFragment):
*   1. options_wrapper — reserved container for configuration controls.
*      Currently it may be hidden (class_name_configuration='' | 'hide')
*      depending on whether the tool was opened in 'section' import_mode.
*      (!) class_name_configuration is built but never applied to any node —
*      see flags.
*   2. drop_zone — placeholder div that the service_upload template is NOT
*      appended to; both appear side-by-side inside the fragment. (!) The
*      drop_zone element is created but left empty; see flags. The queue brings
*      its own drop target, so nothing is lost by it staying empty.
*   3. template_container — receives the rendered service_upload node, which
*      carries the actual multi-file upload queue UI.
*   4. inputs_container — renders service_tmp_section components (metadata
*      fields the user fills before import) with a localised caption label.
*   5. buttons_bottom_container — holds the "Import" button.
*
* The "Import" button click handler:
*   - Guards against empty files_data (no files uploaded).
*   - Adds a CSS 'loading' class to self.node to block further interaction.
*   - Collects components_temp_data from service_tmp_section.
*   - Builds an RQO targeting dd_tools_api / tool_request / import_files with
*     a 1-hour timeout (Zotero imports can be large).
*   - On success, replaces the loading overlay with a localised result message
*     and installs a click handler on self.node that reloads the page.
*
* @param {Object} self - The tool_import_zotero instance (this-context of the
*   caller, passed explicitly so the closure does not capture the wrong this).
* @returns {Promise<HTMLElement>} Resolves to the content_data div node.
*/
const get_content_data_edit = async function(self) {

	const fragment = new DocumentFragment()

	// options container
		const options_wrapper = ui.create_dom_element({
			element_type	: 'div',
			class_name 		: 'component options',
			parent 			: fragment
		})

	// file name control
		// hide the options when the tool is caller by components, the import_mode is defined in preferences.
			const class_name_configuration = (self.tool_config.import_mode && self.tool_config.import_mode==='section')
				? ''
				: ' hide'

	// components container
		const drop_zone = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'drop_zone',
			parent			: fragment
		})

	// template_container
		const template_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'template_container',
			parent			: fragment
		})
		// service_upload render (multi-file queue)
		const template = await self.service_upload.render()
		template_container.appendChild(template)

	// inputs components container label
		const inputs_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'inputs_container',
			parent			: fragment
		})
		const inputs_container_caption = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'inputs_container_caption',
			inner_html		: get_label.values || 'Values',
			parent			: inputs_container
		})
		// service_tmp_section
		const inputs_nodes = await self.service_tmp_section.render()
		inputs_container.appendChild(inputs_nodes)

	// buttons_bottom_container
		const buttons_bottom_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'buttons_bottom_container success',
			parent			: fragment
		})

	// button process import
		const button_process_import = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'processing_import success',
			inner_html		: get_label.import || 'IMPORT',
			parent			: buttons_bottom_container
		})
		button_process_import.addEventListener('click', async function(){
			if(self.files_data.length < 1){
				return
			}
			// add loading class to wrapper to block all actions for the user
				self.node.classList.add('loading')

			// get the options from the every file uploaded
			for (let i = self.files_data.length - 1; i >= 0; i--) {
				const current_value = self.files_data[i]
			}
			// files_data: JSON-SAFE projection of the upload queue's entries.
			// A queue entry carries a DOM node (`previewElement`, non-enumerable) and
			// a pile of transfer bookkeeping; posting it verbatim sends junk over the
			// wire. Only these four keys are read server-side, and
			// `tmp_name` is now LOAD-BEARING: the staged name is server-assigned
			// (two client names that sanitize alike become 'x.EXT' and 'x-1.EXT'),
			// so the server can no longer re-derive it from the display name.
				const safe_files_data = (self.files_data || []).map(el => {
					return {
						name		: encodeURI(el.name),
						tmp_name	: el.tmp_name || null,
						key_dir		: el.key_dir || null,
						extension	: el.extension || null
					}
				})

			// get the data from every component used to propagate to every file uploaded
			const components_temp_data = self.service_tmp_section.get_components_data()

			// source. Note that second argument is the name of the function to manage the tool request like 'delete_tag'
			// this generates a call as my_tool_name::my_function_name(options)
				const source = create_source(self, 'import_files')

			// process the images in the server (uploaded previously)
			// rqo
				const rqo = {
					dd_api	: 'dd_tools_api',
					action	: 'tool_request',
					source	: source,
					options	: {
						tipo					: self.caller.tipo,
						section_tipo			: self.caller.section_tipo,
						section_id				: self.caller.section_id,
						tool_config				: self.tool_config,
						files_data				: safe_files_data,
						components_temp_data	: components_temp_data,
						key_dir					: self.key_dir
					}
				}

			// call to the API, fetch data and get response
				const show_answer = function(response) {

					if(SHOW_DEBUG===true) {
						console.warn("-> API response:",response);
					}
					// a double click: the first one shows the outcome
					if (is_in_flight_creation(response)) {
						return
					}
					show_import_answer(self, response)
				}//end show_answer

			// ONCE (RCZ-288): an import whose answer is lost is asked about, never run again
				const what = [self.caller.section_tipo, ...safe_files_data.map(el => el.tmp_name || el.name)].join('|')
				// (the list that opened this window shows the new records once the run ends)
				const response = await report_record_write(self.caller, () => request_once('import_zotero.import_files|' + what, {
					body		: rqo,
					timeout		: 3600 * 1000, // 3600 secs waiting response
					// the run's warnings are rendered HERE, above its report, where
					// they stay readable (a page toast would be gone before the report is read)
					notices		: 'caller',
					run			: true,
					// the lost answer is known now: the records are there, the list reads again
					on_settled	: (settled) => {
						broadcast_record_save('saved', self.caller)
						show_answer(settled)
					}
				}))
				show_answer(response)

				return response
		})

	// content_data
		const content_data = ui.tool.build_content_data(self)
		content_data.appendChild(fragment)


	return content_data
}//end get_content_data_edit



// @license-end
