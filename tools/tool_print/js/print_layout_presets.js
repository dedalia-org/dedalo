// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global page_globals, SHOW_DEBUG */
/*eslint no-undef: "error"*/



/**
* PRINT_LAYOUT_PRESETS
*
* Persistence layer for tool_print layout templates. A "template" is an ordinary
* section record in dd25 (LAYOUTS_SECTION_TIPO):
*   - dd625 (component_json)          the layout blob: the v2 document flow plus
*                                     its `name` and `target_section_tipo`
*   - dd654 (component_select)        the owner: dd128/<user_id>
*   - dd640 (component_radio_button)  Public: dd64/1 = shared with every user
*
* dd654 and dd640 are what the server judges a preset section by (read = owner,
* creator or public; write = owner or creator), so a template is shared exactly
* when the server shares it, as an export preset is (RDA-1337). A template saved
* before that holds no dd654: its author is the record's creator, and the blob's
* old `owner_user_id` names them.
*
* Design choices:
*  - The name and the target section stay INSIDE the dd625 blob, so the picker
*    reads every dd25 record in one bulk fetch and filters them here.
*  - All writes use the generic core data API (action:'create'/'save'/'delete'),
*    which is already permission- and scope-checked server-side. No bespoke
*    tool_print API endpoint is needed.
*  - query_layouts increments query_counter (id_variant) on every call so the
*    instance cache always issues a fresh read — newly saved or deleted templates
*    appear immediately.
*
* Directly adapted from tools/tool_export/js/export_user_presets.js, which uses
* a richer dd1781 multi-component approach.
*
* Main exports consumed by render_tool_print.js:
*   query_layouts       – list available templates for the picker
*   load_layout         – retrieve a specific template blob by section_id
*   create_new_layout   – create a new dd25 record from a layout blob
*   save_layout         – overwrite the dd625 blob of an existing record
*   save_layout_public  – share an existing record, or stop sharing it (dd640)
*   delete_layout       – delete a dd25 record
*   LAYOUTS_SECTION_TIPO – exported constant 'dd25' used by callers
*/

	import {data_manager} from '../../../core/common/js/data_manager.js'
	import {request_once, is_earlier_creation} from '../../../core/common/js/unknown_outcome.js'
	import {request_failed, response_data} from '../../../core/common/js/api_error.js'
	import {get_instance} from '../../../core/common/js/instances.js'
	import {assemble_record, read_stored_entries} from '../../../core/common/js/record_assembly.js'

	// monotonic counter → unique id_variant for fresh (uncached) layout-list reads
	let query_counter = 0



// ontology constants (single source of truth) ------------------------------

	// LAYOUTS_SECTION_TIPO. Section that stores the layout-template records.
	// Exported so callers (render_tool_print.js, canvas_tool_print.js) can
	// reference the section tipo without importing a magic string.
	export const LAYOUTS_SECTION_TIPO			= 'dd25'
	// LAYOUT_COMPONENT_JSON_TIPO. Where the layout blob is stored (component_json).
	// Not exported — all blob I/O is encapsulated within this module.
	const LAYOUT_COMPONENT_JSON_TIPO			= 'dd625'
	// LAYOUT_OWNER_TIPO. The template's owner, a dd128 locator (component_select).
	const LAYOUT_OWNER_TIPO						= 'dd654'
	// LAYOUT_PUBLIC_TIPO. Shared with every user, a dd64 yes / no locator (component_radio_button).
	const LAYOUT_PUBLIC_TIPO					= 'dd640'



/**
* PUBLIC_LOCATOR
* The dd640 value: dd64/1 = yes, dd64/2 = no.
* @param {boolean} is_public
* @returns {Object}
*/
const public_locator = (is_public) => ({
	section_id		: is_public ? '1' : '2',
	section_tipo	: 'dd64'
})//end public_locator



/**
* USER_LOCATOR
* The dd654 value: the current user.
* @returns {Object}
*/
const user_locator = () => ({
	section_id		: '' + page_globals.user_id,
	section_tipo	: 'dd128'
})//end user_locator



/**
* UNWRAP_LAYOUT
* component_json entries are stored as wrapper objects {id, value}: the layout
* is under `value`. An entry that carries the layout directly is returned as is.
* @param {Array|null|undefined} entries
* @returns {Object|null}
*/
const unwrap_layout = (entries) => {
	const entry = entries?.[0]
	if (!entry || typeof entry!=='object') return null
	return !('pages' in entry) && entry.value && typeof entry.value==='object'
		? entry.value
		: entry
}//end unwrap_layout



/**
* GET_TARGET_SECTION_TIPO
* Normalizes the tool's target_section_tipo (which can be an array) to the
* scalar string used as the template scope. The scalar is stored inside the
* layout blob (as blob.target_section_tipo) and is matched during the
* client-side filter in query_layouts.
*
* tool_print.target_section_tipo can be either a string (single target) or an
* array (multi-target). When it is an array, only the first element is used as
* the scope key — the same convention as export_user_presets.js.
* @param {Object} self - The tool_print instance
* @returns {string} The scalar section tipo, e.g. 'dd75'
*/
const get_target_section_tipo = function(self) {
	return Array.isArray(self.target_section_tipo)
		? self.target_section_tipo[0]
		: self.target_section_tipo
}//end get_target_section_tipo



/**
* QUERY_LAYOUTS
* The templates the picker offers for the tool's section: the user's own ones and
* the public ones.
*
* The server withholds another user's private template from everyone but a global
* admin, so a plain user's list is offered whole. An administrator is asked the
* same question here (is_own): their picker is their own, not everybody's.
* Which ones are public is asked of dd640, as the export presets do: a list read
* answers a relation as its text, so the flag is a filter and never a value.
*
* @param {Object} self - The tool_print instance (reads target_section_tipo)
* @returns {Promise<Array>} [{section_id: string, name: string, is_public: boolean}],
*   in the order returned by the server.
*/
export const query_layouts = async function(self) {

	const target	= get_target_section_tipo(self)
	const is_admin	= page_globals.is_global_admin===true

	const [layouts, shared, owned] = await Promise.all([
		read_layouts(),
		read_layout_ids(LAYOUT_PUBLIC_TIPO, 'component_radio_button', public_locator(true)),
		is_admin
			? read_layout_ids(LAYOUT_OWNER_TIPO, 'component_select', user_locator())
			: new Set()
	])

	const in_scope = (layout) => !layout.target_section_tipo || layout.target_section_tipo===target
	const is_own = (section_id, layout) => !is_admin
		|| owned.has(section_id)
		|| ('' + layout.owner_user_id)===('' + page_globals.user_id) // saved before dd654


	return [...layouts]
		.filter(([section_id, layout]) => in_scope(layout) && (shared.has(section_id) || is_own(section_id, layout)))
		.map(([section_id, layout]) => ({
			section_id	: section_id,
			name		: layout.name || ('Template ' + section_id),
			is_public	: shared.has(section_id)
		}))
}//end query_layouts



/**
* READ_LAYOUTS
* One section list read of the dd25 records the user may read, with their blobs.
* Fresh every time: a unique id_variant per call and session_save:false, so newly
* created or deleted templates appear immediately (no stale cache).
* limit:500 is a pragmatic cap: templates are lightweight and few.
* @param {Object} [filter] - an SQO filter; every record when absent
* @returns {Promise<Map<string, Object>>} section_id → layout blob, in the server's order
*/
const read_layouts = async function(filter) {

	const section = await get_instance({
		model			: 'section',
		tipo			: LAYOUTS_SECTION_TIPO,
		section_tipo	: LAYOUTS_SECTION_TIPO,
		section_id		: null,
		mode			: 'list',
		lang			: page_globals.dedalo_data_nolan,
		request_config	: [{
			sqo			: {
				section_tipo	: [{ tipo: LAYOUTS_SECTION_TIPO }],
				...(filter ? { filter: filter } : {}),
				limit			: 500,
				offset			: 0
			},
			api_engine	: 'dedalo',
			type		: 'main',
			show		: { ddo_map: [{ tipo: LAYOUT_COMPONENT_JSON_TIPO, section_tipo: LAYOUTS_SECTION_TIPO, parent: LAYOUTS_SECTION_TIPO }] }
		}],
		add_show		: true,
		id_variant		: 'print_layouts_' + (++query_counter),
		inspector		: false,
		filter			: false,
		session_save	: false
	})
	await section.build(true)

	const data = (section.datum && Array.isArray(section.datum.data)) ? section.datum.data : []

	try { section.destroy() } catch (e) { /* noop */ }

	// one item per dd625 record; component_json is mono-value: the first item wins
	const layouts = new Map()
	for (const el of data) {
		if (el?.tipo!==LAYOUT_COMPONENT_JSON_TIPO || el.section_tipo!==LAYOUTS_SECTION_TIPO) continue
		const layout = unwrap_layout(el.entries)
		if (layout && !layouts.has('' + el.section_id)) layouts.set('' + el.section_id, layout)
	}

	return layouts
}//end read_layouts



/**
* READ_LAYOUT_IDS
* The records whose relation component points at a locator. A profile that may not
* read the component gets none: its own templates are still offered.
* @param {string} tipo - dd640 | dd654
* @param {string} model
* @param {Object} locator
* @returns {Promise<Set<string>>}
*/
const read_layout_ids = async function(tipo, model, locator) {

	try {
		const layouts = await read_layouts({
			$and : [{
				q		: { ...locator, from_component_tipo: tipo },
				path	: [{ section_tipo: LAYOUTS_SECTION_TIPO, component_tipo: tipo, model: model, name: model }],
				type	: 'jsonb'
			}]
		})
		return new Set(layouts.keys())
	} catch (error) {
		console.error('tool_print: could not read the templates by', tipo, error)
		return new Set()
	}
}//end read_layout_ids



/**
* LOAD_LAYOUT
* Retrieves the full layout blob for a specific saved template by loading the
* dd625 component_json instance directly (single-record read, edit mode).
*
* Blob envelope unwrapping: component_json entries are stored server-side as
* wrapper objects { id, value } where `value` holds the actual payload. This
* function unwraps that envelope when present. An already-unwrapped entry is
* detected by the presence of a 'pages' key at the top level (v2 blobs always
* carry layout.pages or layout.flow) and returned as-is for forward compatibility.
*
* The language-neutral key (page_globals.dedalo_data_nolan) is used because
* the layout blob is not language-specific — it references component tipos, not
* translated labels.
*
* @param {Object} options
* @param {string} options.section_id - The section_id of the dd25 template record to load
* @returns {Promise<Object|null>} The unwrapped layout blob, or null if entries is empty
*/
export const load_layout = async function(options) {

	// options
		const section_id = options.section_id

	// component_json (lg-nolan)
		const instance_options = {
			tipo			: LAYOUT_COMPONENT_JSON_TIPO,
			section_tipo	: LAYOUTS_SECTION_TIPO,
			section_id		: section_id,
			model			: 'component_json',
			mode			: 'edit',
			lang			: page_globals.dedalo_data_nolan
		}
		// read from the server every time, never a page-wide instance (RDA-764)
		const entries = await read_stored_entries(instance_options)


	return unwrap_layout(entries)
}//end load_layout



/**
* CREATE_NEW_LAYOUT
* Creates a new layout-template record in dd25 and saves what makes it one: the
* layout blob (dd625), its owner (dd654) and, when it is shared, Public (dd640).
*
* Flow:
*  1. Set the name and the target section on the layout object, in place.
*  2. POST action:'create' to obtain a new section_id from the API.
*  3. assemble_record writes the fields and judges every answer: a refused one
*     deletes the new record (P2-25) and this answers false. So saving a template
*     needs write permission on dd654, and on dd640 to share it.
*  4. Return the new section_id so the caller can immediately set it as the
*     active template (self.current_layout_section_id in render_tool_print.js).
*
* @param {Object} options
* @param {Object} options.self   - The tool_print instance
* @param {string} options.name   - Human-readable template name
* @param {Object} options.layout - The v2 document-flow layout blob to persist
* @param {boolean} [options.is_public=false] - Share it with every user (dd640)
* @returns {Promise<string|boolean|null>} The new section_id string, false on API
*   error or a refused blob (the record rolled back), or null when the answer is the EARLIER attempt's record (RCY-288: this
*   gesture created nothing and the notice already said so — the caller shows no
*   error of its own)
*/
export const create_new_layout = async function(options) {

	// options
		const self		= options.self
		const name		= options.name || 'Untitled'
		const layout	= options.layout || {}
		const is_public	= options.is_public===true

	// the name and the target section live INSIDE the blob: the picker reads
	// them there (see query_layouts)
		layout.name					= name
		layout.target_section_tipo	= get_target_section_tipo(self)
		delete layout.owner_user_id // a copy is the user's own, whoever the original names (dd654)

	// create the section record. The API answers the new section_id as the
	// envelope payload (a positive integer on success).
		const rqo = {
			action	: 'create',
			source	: {
				section_tipo : LAYOUTS_SECTION_TIPO
			}
		}
		// ONCE (RCY-288): an unknown-outcome creation is replayed, never re-run
		const api_response = await request_once('print_layout.create|' + LAYOUTS_SECTION_TIPO, {
			body : rqo
		})

		// the earlier record (RCY-288 review): this gesture created nothing; never write into a record the operator may have catalogued since — the notice said so, the repeat creates anew
		if (is_earlier_creation(api_response)) {
			return null
		}
		const new_section_id = response_data(api_response)
		if (!new_section_id || new_section_id <= 0) {
			console.error('Error on create new print layout section. api_response:', api_response);
			return false
		}

	// save the template's fields — EVERY answer judged; a refused field rolls the
	// record back (P2-25), so the picker never lists a half-made template
		const assembled = await assemble_record({
			section_tipo	: LAYOUTS_SECTION_TIPO,
			section_id		: new_section_id,
			fields			: [
				{ // the layout blob (dd625)
					tipo			: LAYOUT_COMPONENT_JSON_TIPO,
					model			: 'component_json',
					changed_data	: [{ action:'insert', id:null, value: { value: layout } }] // the entry shape save_layout stores
				},
				{ // the owner (dd654)
					tipo			: LAYOUT_OWNER_TIPO,
					model			: 'component_select',
					changed_data	: [{ action:'insert', id:null, value: user_locator() }]
				},
				// Public (dd640): only when shared, an absent flag is private
				...(is_public ? [{
					tipo			: LAYOUT_PUBLIC_TIPO,
					model			: 'component_radio_button',
					changed_data	: [{ action:'insert', id:null, value: public_locator(true) }]
				}] : [])
			]
		})
		if (request_failed(assembled)) {
			return false
		}


	return new_section_id
}//end create_new_layout



/**
* SAVE_LAYOUT
* Overwrites the layout blob of an existing dd25 template record. Uses the
* 'set_data' changed_data action, which replaces the entire component_json
* entries array atomically. This prevents duplicate entries that would
* accumulate if 'insert' were used repeatedly on a single-value component.
*
* The value is wrapped in [ { value: layout } ] matching the component_json
* storage envelope that load_layout knows how to unwrap. The lang key is
* dedalo_data_nolan because layout blobs are language-neutral.
*
* (!) This function does NOT set the name inside the blob — the caller does,
* before passing the layout object. Sharing is not in the blob: save_layout_public.
*
* @param {Object} options
* @param {string} options.section_id - The section_id of the dd25 record to update
* @param {Object} options.layout     - The full layout blob to persist (with metadata)
* @returns {Promise<Object|boolean>} The raw API response object, or false on error
*/
export const save_layout = async function(options) {

	return save_layout_field(options.section_id, LAYOUT_COMPONENT_JSON_TIPO, { value : options.layout })
}//end save_layout



/**
* SAVE_LAYOUT_PUBLIC
* Shares an existing template with every user, or stops sharing it (dd640).
* @param {Object} options
* @param {string} options.section_id - The section_id of the dd25 record
* @param {boolean} options.is_public
* @returns {Promise<Object|boolean>} The raw API response object, or false on error
*/
export const save_layout_public = async function(options) {

	return save_layout_field(options.section_id, LAYOUT_PUBLIC_TIPO, public_locator(options.is_public===true))
}//end save_layout_public



/**
* SAVE_LAYOUT_FIELD
* Replaces the one value of one component of a dd25 record ('set_data').
* @param {string|number} section_id
* @param {string} tipo - dd625 | dd640
* @param {Object} value - the whole stored entry
* @returns {Promise<Object|boolean>} The raw API response object, or false on error
*/
const save_layout_field = async function(section_id, tipo, value) {

	// verify
		if (!section_id) {
			console.error('save_layout_field: invalid section_id:', section_id);
			return false
		}

	// rqo. save (set_data replaces the entire entries array)
		const rqo = {
			action	: 'save',
			source	: {
				tipo			: tipo,
				section_tipo	: LAYOUTS_SECTION_TIPO,
				section_id		: section_id,
				lang			: page_globals.dedalo_data_nolan,
				type			: 'component'
			},
			data	: {
				changed_data : [
					{
						action	: 'set_data',
						id		: null,
						value	: [ value ]
					}
				]
			}
		}

	// API request
		const api_response = await data_manager.request({
			body		: rqo
		})

		if (request_failed(api_response) || !response_data(api_response)) {
			console.error(`Error on save print layout (${section_id}, ${tipo}). api_response:`, api_response);
			return false
		}

		if(SHOW_DEBUG===true) {
			console.log('Print layout field saved!', tipo, api_response);
		}


	return api_response
}//end save_layout_field



/**
* DELETE_LAYOUT
* Deletes a dd25 layout-template record and its dd625 child data via the
* section model's delete_section method.
*
* Implementation: rather than a raw action:'delete' RQO (as in
* delete_user_export_preset), this function uses section.delete_section() with
* a filter_by_locators sqo and delete_mode:'delete_record'. This is the proven
* path that correctly invokes create_source and the delete_record sqo, matching
* the convention used across other section deletions in the codebase.
*
* The section instance is destroyed after the delete call to free memory; any
* destruction error is silently swallowed since the record is already gone.
*
* @param {string} section_id - The section_id of the dd25 template record to delete
* @returns {Promise<Object|boolean>} The result from delete_section, or false when
*   section_id is falsy
*/
export const delete_layout = async function(section_id) {

	if (!section_id) {
		console.error('delete_layout: invalid section_id:', section_id);
		return false
	}

	// use the proven section.delete_section() (same path the export tool uses):
	// it builds the correct source via create_source and the delete_record sqo.
	// (!) lang uses dedalo_data_lang (current UI language) rather than
	// dedalo_data_nolan (language-neutral). For a delete operation the lang
	// argument has no effect on the outcome, but the inconsistency with the
	// other functions in this file is noted here for review.
	const section = await get_instance({
		model			: 'section',
		tipo			: LAYOUTS_SECTION_TIPO,
		section_tipo	: LAYOUTS_SECTION_TIPO,
		section_id		: section_id,
		mode			: 'list',
		lang			: page_globals.dedalo_data_lang,
		id_variant		: 'print_layout_delete_' + section_id,
		session_save	: false
	})
	await section.build(true)

	const ok = await section.delete_section({
		sqo	: {
			section_tipo		: [ LAYOUTS_SECTION_TIPO ],
			filter_by_locators	: [{ section_tipo: LAYOUTS_SECTION_TIPO, section_id: section_id }],
			limit				: 1
		},
		delete_mode	: 'delete_record'
	})

	try { section.destroy() } catch (e) { /* noop */ }


	return ok
}//end delete_layout



// @license-end
