// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL, DEDALO_API_URL */
/*eslint no-undef: "error"*/



// imports
	import {ui} from '../../../../common/js/ui.js'
	import {object_to_url_vars} from '../../../../common/js/utils/index.js'



/**
* RENDER_PUBLICATION_API
* Client-side render module for the `publication_api` maintenance widget.
*
* This widget is the administrative view of Dédalo's publication server API
* configuration. It gives maintenance administrators two things:
*
*   1. One "Open Swagger UI" button per configured API web user (entry in
*      `API_WEB_USER_CODE_MULTIPLE`). Each button opens the Swagger interactive
*      documentation UI for that API endpoint in a new browser tab, passing the
*      database name, access code, and current UI language as query parameters.
*      The Swagger UI URL is taken from the per-entry `api_ui` property when
*      present (off-server publication endpoints) and falls back to the default
*      `DEDALO_ROOT_WEB`-relative path `publication/server_api/v1/docu/ui/`.
*
*   2. The configuration facts in words (render_publication_api_facts): the
*      diffusion domain, the publication languages, the resolve levels, the
*      API v1 databases (names only, never their access codes) and how many
*      sections the ontology publishes. Never a raw JSON dump of `value`.
*
* Widget data flow:
*   widget_common.load() → `self.value` is populated with a diffusion config
*   snapshot from the server → widget_common.render() →
*   render_publication_api.prototype.list(options) →
*   get_content_data_edit(self) returns a content_data <div> →
*   ui.widget.build_wrapper_edit wraps it into the final widget wrapper.
*
* `self.value` shape (set by `class.area_maintenance.php`):
* {
*   dedalo_diffusion_domain       : string,   // DEDALO_DIFFUSION_DOMAIN constant
*   dedalo_diffusion_resolve_levels: number,  // DEDALO_DIFFUSION_RESOLVE_LEVELS constant
*   dedalo_diffusion_langs        : string[], // DEDALO_DIFFUSION_LANGS constant
*   api_web_user_code_multiple    : Array<{   // API_WEB_USER_CODE_MULTIPLE constant
*     db_name : string,  // target publication database name, e.g. 'web_my_entity'
*     code    : string,  // authentication token for the publication API
*     api_ui  : string|null // optional override URL for the Swagger UI; null → use default
*   }>,
*   publication_api_docs : Array<{   // one entry per PAIRED publication host (registry)
*     name        : string,       // registry name of the host
*     public_url  : string|null,  // the host's public origin; null → no button
*     v2_docs_url : string|null,  // <origin><v2 path>/docs
*     v1_docs_url : string|null,  // <origin><v1 path>/docu/ui/; null → the host serves no v1 (or unknown)
*     paths_from  : 'draft'|'default'|'drafts_unreadable' // API paths from the paired panel draft, the agent defaults, or the defaults because the drafts are unreadable
*   }>,
*   publication_api_docs_problem : {store:'registry'|'drafts', reason:string}|null, // unreadable store
*   publication_api_v2_url : string|null, // DEDALO_PUBLICATION_API_V2_URL override (absolute http(s)); null → no override button
*   (WC-2026-11-28-publication-api-docs-from-pairing)
*   diffusion_map: Object  // result of diffusion_utils::get_diffusion_map() with connection status
* }
*
* @module render_publication_api
*/



/**
* RENDER_PUBLICATION_API
* Constructor function (empty shell). Follows the Dédalo prototype-assign
* pattern: render methods are attached to `render_publication_api.prototype`
* below and then copied onto `publication_api.prototype` in
* `publication_api.js` (both `edit` and `list` are mapped to `list` here).
* @returns {boolean} Always true — nothing to initialise in the constructor.
*/
export const render_publication_api = function() {

	return true
}//end render_publication_api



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
render_publication_api.prototype.list = async function(options) {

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
* RENDER_PUBLICATION_API_DOCS
* Appends the API docs launchers to `parent`: one v2 (and, when served, one v1) button per
* paired publication host (`value.publication_api_docs`), the DEDALO_PUBLICATION_API_V2_URL
* override button (`value.publication_api_v2_url`), and a note when a store could not be read
* (`value.publication_api_docs_problem`). Every label is text, never HTML.
* @param {Object} value - the widget value
* @param {HTMLElement} parent
* @returns {HTMLElement[]} the created buttons, in order
*/
export const render_publication_api_docs = function(value, parent) {

	const buttons = []
	const add_button = (text, url) => {
		const button = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'light',
			text_content	: text,
			parent			: parent
		})
		button.dataset.url = url
		button.addEventListener('click', (e) => {
			e.stopPropagation()
			window.open(url)
		})
		buttons.push(button)
	}

	const docs = Array.isArray(value.publication_api_docs) ? value.publication_api_docs : []
	for (const host of docs) {
		if (!host) {
			continue
		}
		if (!host.v2_docs_url) {
			// Paired, but no public address recorded: say so, never a silent gap.
			ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'warning',
				text_content	: `API docs of ${host.name}: no public address is recorded for this host. Set it in Publication hosts.`,
				parent			: parent
			})
			continue
		}
		const assumed = host.paths_from === 'default'
			? ' (default path)'
			: host.paths_from === 'drafts_unreadable'
				? ' (default path: drafts unreadable)'
				: ''
		add_button(`Open API v2 docs ${host.name} ${host.public_url}${assumed}`, host.v2_docs_url)
		if (host.v1_docs_url) {
			const lang = (typeof page_globals!=='undefined' && page_globals.dedalo_application_lang)
				? '?' + object_to_url_vars({lang : page_globals.dedalo_application_lang})
				: ''
			add_button(`Open API v1 docs ${host.name} ${host.public_url}`, host.v1_docs_url + lang)
		}
	}

	if (value.publication_api_v2_url) {
		add_button(
			`Open API v2 docs ${value.publication_api_v2_url}`,
			value.publication_api_v2_url + '/docs'
		)
	}

	const problem = value.publication_api_docs_problem
	if (problem && problem.store) {
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'error',
			text_content	: `Publication hosts ${problem.store} could not be read (${problem.reason}): API docs buttons may be missing or use default paths.`,
			parent			: parent
		})
	}

	return buttons
}//end render_publication_api_docs



/**
* RENDER_PUBLICATION_API_FACTS
* Appends what THIS WORK SYSTEM publishes with (said so above the list: never a publication host's
* facts), one labelled row per fact in the maintenance kit's key/value readout (`.dd_readout` >
* `.dd_row` > `.dd_k` + `.dd_v`, as every other widget: C11 S4 F6, the bare <dl> rendered as
* run-together small lines), to `parent`: the diffusion
* domain, the publication languages, the resolve levels, the API v1 databases (by name: an access
* code is never shown) and the number of sections the ontology publishes. An unset value is said
* as such ("not set"), never left blank. Every value is text, never HTML.
* @param {Object} value - the widget value
* @param {HTMLElement} parent
* @returns {HTMLElement} the facts list
*/
export const render_publication_api_facts = function(value, parent) {

	// WHOSE facts (C10 S1 F5): these are THIS work system's publication settings, read from its own
	// configuration — never a publication host's. "API v1 databases: none" beside a paired host whose
	// v1 reads a database read as a fact of that host; each host's APIs, releases and databases are
	// in Maintenance › Publication › Publication hosts.
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_note publication_api_facts_scope',
		text_content	: 'This work system\'s publication settings. Each publication host\'s APIs, releases and databases: Maintenance › Publication › Publication hosts.',
		parent			: parent
	})

	const list = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout publication_api_facts',
		parent			: parent
	})
	const fact = (label, text) => {
		const row = ui.create_dom_element({ element_type : 'div', class_name : 'dd_row', parent : list })
		ui.create_dom_element({ element_type : 'span', class_name : 'dd_k', text_content : label, parent : row })
		ui.create_dom_element({ element_type : 'span', class_name : 'dd_v', text_content : text, parent : row })
	}
	const listed = (items) => items.length > 0 ? items.join(', ') : 'none'

	const domain = value.dedalo_diffusion_domain
	fact('Diffusion domain', domain ? String(domain) : 'not set')

	const langs = Array.isArray(value.dedalo_diffusion_langs) ? value.dedalo_diffusion_langs.map(String) : []
	fact('Publication languages', listed(langs))

	const levels = value.dedalo_diffusion_resolve_levels
	fact('Resolve levels', (levels === null || levels === undefined) ? 'not set (the default applies)' : String(levels))

	const users = Array.isArray(value.api_web_user_code_multiple) ? value.api_web_user_code_multiple : []
	const v1_databases = users.filter(Boolean).map(user => String(user.db_name))
	fact('API v1 databases of this work system', v1_databases.length > 0 ? v1_databases.join(', ') : 'none on this work system')

	const sections = value.diffusion_map && Array.isArray(value.diffusion_map.sections)
		? value.diffusion_map.sections.length
		: 0
	fact('Sections the ontology publishes', String(sections))

	return list
}//end render_publication_api_facts



/**
* GET_CONTENT_DATA_EDIT
* Builds the inner content DOM for the publication_api widget.
*
* Produces a <div> containing:
*   - The API docs launchers (render_publication_api_docs): per paired
*     publication host, "Open API v2 docs" (+ v1 when served), plus the
*     DEDALO_PUBLICATION_API_V2_URL override button.
*   - One "Open Swagger UI <db_name>" button for each entry in
*     `self.value.api_web_user_code_multiple`. Clicking a button builds a
*     query-string from the entry's `code`, `db_name`, and the current
*     application language (`page_globals.dedalo_application_lang`), then
*     opens the resulting Swagger UI URL in a new browser tab.
*   - The configuration facts in words (render_publication_api_facts).
*   - An empty `body_response` <div> appended after the dump. It exists as
*     a placeholder that callers or future code may use to display async
*     feedback; it is not populated by this render path.
*
* Swagger UI URL resolution (per entry):
*   - If `item.api_ui` is truthy: use it directly (supports off-server
*     publication endpoints, e.g. `https://dedalo.dev/dedalo/publication/...`).
*   - Otherwise: build the default URL as
*     `${DEDALO_ROOT_WEB}/publication/server_api/v1/docu/ui/`.
*     (!) `DEDALO_ROOT_WEB` is declared in the `/*global*\/` directive at the
*     top of this file but is NOT listed there — it is injected by
*     `environment.js.php` as a plain JS variable, not via page_globals, so
*     it is a legitimate global reference even though eslint-no-undef will
*     flag it.
*
* @param {Object} self - The `publication_api` widget instance. The method
*   reads `self.value` (an object) and `self.value.api_web_user_code_multiple`
*   (an Array of API user entries). Both default to empty safely.
* @returns {Promise<HTMLElement>} content_data - A <div> containing the per-
*   database Swagger buttons, the configuration facts, and the body_response
*   placeholder; intended to be passed to `ui.widget.build_wrapper_edit`.
*/
const get_content_data_edit = async function(self) {

	// short vars
		const value							= self.value || {}
		const api_web_user_code_multiple	= value.api_web_user_code_multiple || []

	// content_data
		const content_data = ui.create_dom_element({
			element_type : 'div',
			class_name	 : 'content_data'
		})

	// publication_api_docs
	// One "Open API v2 docs" button per PAIRED publication host, built server-side from the
	// host's public origin + its v2 mount path (the v2 API serves its own Swagger UI / Scalar
	// page at <BASE_PATH>/docs), plus "Open API v1 docs" when that host serves v1.
		render_publication_api_docs(value, content_data)

	// api_web_user_code_multiple iterate
	// Each entry represents one configured publication database endpoint; we
	// render one Swagger UI launch button per entry.
		const api_web_user_code_multiple_length = api_web_user_code_multiple.length
		for (let i = 0; i < api_web_user_code_multiple_length; i++) {

			const item = api_web_user_code_multiple[i]

			// button_open
			// Opens the Swagger interactive documentation UI for this database's
			// publication API in a new tab. Label includes the db_name so admins
			// can distinguish entries at a glance in multi-database setups.
				const button_open = ui.create_dom_element({
					element_type	: 'button',
					class_name		: 'light',
					text_content	: `Open Swagger UI ${item.db_name}`,
					parent			: content_data
				})
				// click event
				// A dedicated handler variable is used (rather than an inline arrow
				// passed directly) so a reference is held for potential future
				// removeEventListener calls.
				const click_handler = (e) => {
					e.stopPropagation()

					// url
					// Build the Swagger UI query-string: code authenticates the
					// request; db_name selects the target publication database;
					// lang ensures the UI renders labels in the current locale.
						const url_vars = object_to_url_vars({
							code	: item.code,
							db_name	: item.db_name,
							lang	: page_globals.dedalo_application_lang
						})

					// api_ui. Normally is in the same server, but it is possible to define other in config.php
					// (!) DEDALO_ROOT_WEB is a plain JS global injected by environment.js.php;
					// it is not in the /*global*/ list above, which causes eslint no-undef to
					// flag this line. Do NOT add it to the eslint comment unless it is also
					// added to the /*global*/ directive.
					const api_ui = item.api_ui
						? item.api_ui
						: `${DEDALO_ROOT_WEB}/publication/server_api/v1/docu/ui/`

					const url = api_ui + '?' + url_vars

					window.open(url)
				}
				button_open.addEventListener('click', click_handler)
		}

	// configuration facts
	// What the publication runs with, in words — never a raw JSON dump of the value (C8 F6 / C9 F8:
	// the panel printed the whole object under the buttons, API access codes included).
		render_publication_api_facts(value, content_data)

	// body_response
	// Empty placeholder <div> reserved for async feedback or future UI additions.
	// Currently unused by this render path.
		const body_response = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'body_response'
		})
		// add at end body_response
		content_data.appendChild(body_response)


	return content_data
}//end get_content_data_edit


// @license-end
