// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL*/
/*eslint no-undef: "error"*/



// import
	import {attach_picker} from '../../../core/area_thesaurus/js/thesaurus_picker.js'
	import {request_failed, request_skipped} from '../../../core/common/js/api_error.js'
	import {common} from '../../../core/common/js/common.js'
	import {outcome_unknown} from '../../../core/common/js/error_dispatch.js'
	import {event_manager} from '../../../core/common/js/event_manager.js'
	import {get_instance} from '../../../core/common/js/instances.js'
	import {ui} from '../../../core/common/js/ui.js'
	import {drop_unsaved_edit, settle_unknown_save} from '../../../core/component_common/js/component_common.js'
	import {tool_common} from '../../../core/tools_common/js/tool_common.js'
	import {register_term_link_guard} from '../../../core/ts_object/js/drag_and_drop.js'
	import {render_tool_cataloging} from './render_tool_cataloging.js'
	import {
		get_catalog_target_tipos,
		refresh_used_state,
		subscribe_used_triggers,
		unsubscribe_used_triggers
	} from './used_state.js'



/**
* TOOL_CATALOGING
*
* Split-panel cataloging tool that lets users build and maintain hierarchical thesaurus
* structures by dragging records from a source section (left panel) onto thesaurus nodes
* (right panel). When a user drops a record onto the thesaurus, a new thesaurus term section
* is created and the dragged locator is written into a configured component_portal on that
* new section via the `ts_add_child_tool_cataloging` event.
*
* Typical use-case: organising numismatic types within specific mints, producing a tree catalog
* like "types → mints".
*
* Configuration (tool_config / ddo_map):
*   - A ddo entry with role `"section_to_cataloging"` drives the left panel; its `tipo` and
*     `section_tipo` determine which section records are displayed as draggable tiles.
*   - A ddo entry with role `"area_thesaurus"` drives the right panel; the instance must be
*     an area component that owns a thesaurus tree.
*   - A ddo entry with role `"indexing_component"` (same role name tool_indexation uses)
*     names the component that receives a picked term. It is what makes the thesaurus
*     panel a term PICKER; without it the tool still catalogues by drag-and-drop, and the
*     missing role is reported instead of leaving a half-wired tree.
*   - `tool_config.set_new_thesaurus_value` is an object `{ tipo, section_tipo }` identifying
*     the component_portal inside the new thesaurus term section that should receive the
*     dragged locator. This key is mandatory for drag-and-drop to work.
*
* Prototype chain (methods delegated to shared implementations):
*   - render  → tool_common.prototype.render
*   - destroy → common.prototype.destroy (own wrapper: removes the window listener)
*   - refresh → common.prototype.refresh
*   - edit    → render_tool_cataloging.prototype.edit
*
* Own instance properties:
*   @var {string|null}   id                    - Unique instance identifier assigned by get_instance.
*   @var {string|null}   model                 - Always `"tool_cataloging"`.
*   @var {string|null}   mode                  - Active render mode (e.g. `"edit"`).
*   @var {HTMLElement|null} node               - Root DOM node once rendered.
*   @var {Array|null}    ar_instances          - Child component/section instances managed by this tool.
*   @var {string|null}   status                - Lifecycle status (`"initializing"`, `"ready"`, etc.).
*   @var {Array}         events_tokens         - Tokens returned by event_manager.subscribe(); used to
*                                               unsubscribe all listeners on destroy.
*   @var {string|null}   type                  - Instance type; always `"tool"`.
*   @var {string|null}   source_lang           - Source language code inherited from the caller's lang
*                                               (e.g. `"lg-eng"`). Preserved for future translation
*                                               features; currently set but not acted upon.
*   @var {string|null}   target_lang           - Target language code for translation workflows; set to
*                                               null during init and intended for future use.
*   @var {Array|null}    langs                 - Full list of project languages from
*                                               `page_globals.dedalo_projects_default_langs`.
*   @var {Object|null}   caller                - The button or component that opened this tool.
*   @var {Object|null}   section_to_cataloging - Section instance for the left panel (loaded in build).
*   @var {Object|null}   area_thesaurus        - Area/thesaurus instance for the right panel (resolved
*                                               from ar_instances in build).
*   @var {Object|null}   indexing_component    - Component that receives a term picked in the
*                                               thesaurus panel (resolved from the ddo_map role
*                                               `indexing_component` in build; null when the
*                                               install does not configure that role).
*   @var {Function|null} used_focus_handler    - window focus / visibilitychange listener that
*                                               re-reads the cards' "used" marker (removed on
*                                               destroy).
*   @var {number|null}   used_focus_timer      - debounce timer of used_focus_handler.
*/
export const tool_cataloging = function () {

	this.id						= null
	this.model					= null
	this.mode					= null
	this.node					= null
	this.ar_instances			= null
	this.status					= null
	this.events_tokens			= []
	this.type					= null
	this.source_lang			= null
	this.target_lang			= null
	this.langs					= null
	this.caller					= null

	this.section_to_cataloging	= null // main section to be cataloging
	this.link_sections			= new Set() // sections whose terms can hold a dropped record (get_link_sections)
	this.link_sections_unread	= new Set() // sections the server did not answer for (refuse_drop asks again)
	this.components_list		= [] // common.get_section_elements_context
	this.area_thesaurus			= null
	this.indexing_component		= null // component that receives a term picked in the thesaurus panel
	this.used_focus_handler		= null // window listener re-reading the cards' used marker
	this.used_focus_timer		= null // debounce timer of used_focus_handler
}//end tool_cataloging



/**
* COMMON FUNCTIONS
* extend component functions from component common
*/
// prototypes assign
	tool_cataloging.prototype.render	= tool_common.prototype.render
	tool_cataloging.prototype.refresh	= common.prototype.refresh
	tool_cataloging.prototype.get_section_elements_context	= common.prototype.get_section_elements_context
	tool_cataloging.prototype.edit		= render_tool_cataloging.prototype.edit



/**
* INIT
* Initialises a tool_cataloging instance by delegating to the shared tool_common init and
* then setting cataloging-specific state.
*
* Beyond the generic init (which populates `id`, `model`, `mode`, `tool_config`, `ar_instances`,
* etc.), this method:
*   1. Resolves `langs` from `page_globals.dedalo_projects_default_langs`.
*   2. Derives `source_lang` from the caller's current language (falls back to null when no
*      caller is present — e.g. when the tool is opened from a section button with no lang
*      context).
*   3. Subscribes to the `ts_add_child_tool_cataloging` global event, which the thesaurus tree
*      fires whenever the user drops a record onto a node, triggering a new child-term creation
*      flow (see the handler inline docs below).
*   4. Wires the "used" marker recalculation triggers (used_state.subscribe_used_triggers):
*      a catalog term deleted, a term link saved, the window regaining focus.
*
* @param {Object} options - Initialisation options forwarded verbatim to tool_common.prototype.init.
* @returns {Promise<boolean>} Resolves to the boolean returned by the common init (`true` on success).
*/
tool_cataloging.prototype.init = async function(options) {

	const self = this

	// call the generic common tool init
		const common_init = await tool_common.prototype.init.call(this, options);

	try {
		// set the self specific vars not defined by the generic init (in tool_common)
			self.langs			= page_globals.dedalo_projects_default_langs
			self.source_lang	= self.caller && self.caller.lang
				? self.caller.lang
				: null
			self.target_lang	= null

	} catch (error) {
		self.error = error
		console.error(error)
	}

	// used marker recalculation triggers (term deleted, link saved, window
	// focus).
		subscribe_used_triggers(self)

	// ts_add_child_tool_cataloging event subscription
		// listen the thesaurus to update the data of the component_portal when the locator drag by user
		// the cataloging section has a portal that point to any other section to be ordered
		// when the user drag the section to be placed in the thesaurus the thesaurus create new term (new section)
		// this new section has a portal that need to be updated with the locator received
		/**
		* TS_ADD_CHILD_TOOL_CATALOGING_HANDLER
		* Handles the `ts_add_child_tool_cataloging` event emitted by the thesaurus tree when the
		* user successfully drags a source-section record and drops it onto a thesaurus node,
		* causing the tree to create a new child term (a new thesaurus section).
		*
		* Flow:
		*   1. Reads `new_ts_section` (the just-created thesaurus term section), `locator` (the
		*      source record the user dragged), and an optional `callback` from the event payload.
		*   2. Looks up `tool_config.set_new_thesaurus_value` — a `{ tipo, section_tipo }` object
		*      that identifies the component_portal inside the new term section that should receive
		*      the dragged locator. Aborts with a console error if this config key is absent.
		*   3. Obtains a live component_portal instance for that component via `get_instance`, then
		*      calls `build(true)` to hydrate it with server data.
		*   4. Constructs a single `insert` change-record and submits it via `component.change_value`,
		*      which persists the locator to the database in the same call.
		*   5. On success, if a `callback` was provided, forwards the server response to it so the
		*      thesaurus tree can refresh the newly-created node.
		*
		* @param {Object} options                        - Event payload from the thesaurus.
		* @param {Object} options.new_ts_section         - Descriptor of the newly created thesaurus section.
		* @param {string} options.new_ts_section.section_tipo - Section tipo of the new term.
		* @param {string} options.new_ts_section.section_id   - Section ID of the new term.
		* @param {Object} options.locator                - The locator that was dragged by the user.
		* @param {string} options.locator.section_id     - Section ID of the dragged record.
		* @param {string} options.locator.section_tipo   - Section tipo of the dragged record.
		* @param {Function|undefined} options.callback   - Optional callback the thesaurus passes to
		*                                                  receive the save response for node refresh.
		* @returns {Promise<void>}
		*/
		const link_dropped_record = async function(options) {

			// options
				// new_ts_section. The new section created by the thesaurus
				const new_ts_section = options.new_ts_section
				// locator. The locator drag by the user (the section as the term of the ts)
				const locator = options.locator
				// callback. Dispatch the callback to the thesaurus to update the node in the thesaurus tree
				const callback = options.callback
				// discard. Removes the term the drop created (see ts_object on_drop)
				const discard = options.discard

			// set_new_thesaurus_value. Get the thesaurus value defined in properties
				const set_new_thesaurus_value = self.tool_config.set_new_thesaurus_value
				// check if the tool_config has the new thesaurus value
				if(!set_new_thesaurus_value){
					console.error('Error, set_new_thesaurus_value is not present in properties.tool_config of the tool_cataloging ontology');
					return
				}

			// component to inject the locator
				const component = await get_instance({
					model			: 'component_portal',
					mode 			: 'edit',
					tipo			: set_new_thesaurus_value.tipo,
					section_tipo	: new_ts_section.section_tipo,
					section_id		: new_ts_section.section_id,
					lang			: page_globals.dedalo_data_nolan,
					type			: 'component'
				})
				await component.build(true);

			// insert the locator in the data of the component
				const changed_data = [Object.freeze({
					action	: 'insert',
					id		: null,
					value	: {
						section_id		: locator.section_id,
						section_tipo	: locator.section_tipo
					}
				})]
				// change_value (implies saves too)
				const response = await component.change_value({
					changed_data	: changed_data,
					refresh			: false
				})
				// not linked: the save said why; the term it was for is empty (RCZ-228).
				// A lost answer says neither: the server is asked what became of it
				if (request_failed(response) || request_skipped(response)) {
					const linked = outcome_unknown(response.error)
						? await holds_link(component, locator)
						: false
					if (linked!==true) {
						const error = new Error('the dropped record was not linked to the new term')
						error.term_is_empty = linked===false
						error.component = component
						throw error
					}
				}
			// used marker of the dragged card, from the server (dd1596)
				self.refresh_used_state([locator])
			// dispatch the callback to the thesaurus to update the node in the thesaurus tree
				if (callback) {
					callback(response)
				}
		}
		const ts_add_child_tool_cataloging_handler = async function(options) {
			try {
				await link_dropped_record(options)
			} catch (error) {
				console.error('[tool_cataloging] the drop was not linked:', error)
				// whatever stopped it (refused, not built), the new term holds nothing;
				// one whose link may still be stored (a lost answer) is never offered for deletion
				if (error.term_is_empty!==false && await confirm_discard_term(options.new_ts_section)===true) {
					const discarded = await options.discard?.()
					// the term went with the link it was waiting for
					if (discarded && error.component) {
						drop_unsaved_edit(error.component)
					}
				}
			}
		}
		self.events_tokens.push(
			event_manager.subscribe('ts_add_child_tool_cataloging', ts_add_child_tool_cataloging_handler)
		)
		// the link guard (RCX-169 class): the tree refuses a drop BEFORE it
		// creates the term when this handler would bail out (no
		// set_new_thesaurus_value: nowhere to put the locator) — an empty term
		// nobody asked for is never born. The term is created in the section of the
		// node dropped on, which must hold the link component (RCZ-228). Released in destroy.
		self.release_link_guard = register_term_link_guard('tool_cataloging', function({target}) {
			const link = self.tool_config && self.tool_config.set_new_thesaurus_value
			const can_link = !!link && typeof link.tipo==='string' && link.tipo.length>0
				&& (target?.section_tipo===link.section_tipo || self.link_sections.has(target?.section_tipo))
			if (!can_link) {
				refuse_drop(self, target?.section_tipo)
			}
			return can_link
		})


	return common_init
}//end init



/**
* BUILD
* Builds the tool's data model and sub-instances after the shared tool_common build runs.
*
* In addition to the generic build (which instantiates the components listed in `ddo_map`
* via `tool_common.prototype.build`), this method:
*   1. Loads and builds the "section to cataloging" sub-section (left panel). This step is
*      performed manually — not via tool_common — because the target section may be the same
*      tipo as the caller, which tool_common explicitly excludes from its auto-instantiation
*      loop. See `load_section` for the options resolution logic.
*   2. Propagates the CSS class from the ddo entry's `properties.css` onto the section's context
*      so that the render layer can apply it to the panel container.
*   3. Resolves `indexing_component` from the ddo_map role of the same name — the component a
*      picked term is published to. (!) This resolution is the fix for a long-standing defect:
*      the tool wired `area_thesaurus.linker = self.indexing_component` while nothing in the
*      repo ever assigned that property, so the linker was always undefined and the panel
*      could not pick. It is resolved here exactly as `area_thesaurus` is.
*   4. Resolves `area_thesaurus` from the already-built `ar_instances` array (the thesaurus
*      area is instantiated by tool_common) and wires it as a term picker for the
*      indexing_component through `attach_picker` (thesaurus_picker.js), which owns the
*      thesaurus mode, the caller pointer and the linker pointer.
*      When the install configures no `indexing_component` role there is nothing to pick
*      INTO: the wiring is skipped with a named report and the drag-and-drop cataloging
*      capability (the `ts_add_child_tool_cataloging` flow) is unaffected.
*
* @param {boolean} [autoload=false] - When true, triggers a data load during build.
* @returns {Promise<boolean>} Resolves to the boolean returned by the common build.
*/
tool_cataloging.prototype.build = async function(autoload=false) {

	const self = this

	// call generic common tool build
		const common_build = await tool_common.prototype.build.call(this, autoload);

	try {

		// load section to cataloging
		// do not use the tool_common because the section to be load could be the caller and it's avoided in tool_common
			const section_to_cataloging	= self.tool_config.ddo_map.find(el => el.role==='section_to_cataloging')
			await self.load_section( section_to_cataloging )
			await self.section_to_cataloging.build(true)
			self.section_to_cataloging.context.css = section_to_cataloging.properties.css

		// indexing_component. The component a picked term is published to.
		// (!) Resolved from its own ddo_map role, as tool_indexation does. It was never
		// assigned anywhere before, so the linker below was always undefined and the
		// thesaurus panel could not pick a term at all.
			const indexing_component_ddo = self.tool_config.ddo_map.find(el => el.role==='indexing_component')
			self.indexing_component = indexing_component_ddo
				? self.ar_instances.find(el => el.tipo===indexing_component_ddo.tipo) || null
				: null

		// area_thesaurus. fix area_thesaurus for convenience
			const area_thesaurus_ddo	= self.tool_config.ddo_map.find(el => el.role==='area_thesaurus')
			self.area_thesaurus			= self.ar_instances.find(el => el.tipo===area_thesaurus_ddo.tipo)

		// picker. Wires the thesaurus panel as a term picker for the indexing_component
		// (mode + caller + linker), the same one wiring tool_indexation uses. This tool's
		// area read carries no picker_caller, so attach_picker applies the documented
		// tool-declared 'relation' exemption.
		// (!) Named refusal, never a silent skip: without an indexing_component there is
		// nothing to pick INTO. The tool keeps cataloguing by drag-and-drop (the
		// ts_add_child_tool_cataloging flow), which does not use the linker.
			if (!self.indexing_component) {
				console.warn(`Ignored thesaurus picker: role 'indexing_component' is not defined in tool_config.ddo_map`
					+ ' (or its instance was not built). The thesaurus panel browses; it cannot pick terms.', indexing_component_ddo);
				self.area_thesaurus.caller = self
			} else {
				attach_picker(self.area_thesaurus, {
					linker	: self.indexing_component,
					caller	: self
				})
			}

		// where a dropped record can be linked (the link guard, init)
			self.link_sections = await get_link_sections(self)

	} catch (error) {
		self.error = error
		console.error(error)
	}


	return common_build
}//end build



/**
* GET_LINK_SECTIONS
* The sections of the thesaurus panel that hold the link component
* (set_new_thesaurus_value.tipo), as the server lists their elements: the panel shows
* every hierarchy of a typology, and only some may store the link (RCZ-228). The ones
* the server did not answer for go to `self.link_sections_unread`.
* @param {Object} self - tool_cataloging instance
* @returns {Promise<Set<string>>}
*/
export const get_link_sections = async function(self) {

	const section_tipos	= get_catalog_target_tipos(self.area_thesaurus)
	const holds			= await Promise.all(section_tipos.map(section_tipo => section_holds_link(self, section_tipo)))
	self.link_sections_unread = new Set(section_tipos.filter((el, i) => holds[i]===null))

	return new Set(section_tipos.filter((el, i) => holds[i]===true))
}//end get_link_sections



/**
* SECTION_HOLDS_LINK
* @param {Object} self - tool_cataloging instance
* @param {string} section_tipo
* @returns {Promise<boolean|null>} null: the server did not answer, which says nothing
*   about the section (RDA-1454)
*/
const section_holds_link = async function(self, section_tipo) {

	const link = self.tool_config?.set_new_thesaurus_value
	try {
		const elements = await self.get_section_elements_context({
			section_tipo			: section_tipo,
			ar_components_exclude	: []
		})
		return Array.isArray(elements)
			? elements.some(el => el.tipo===link?.tipo)
			: null
	} catch (error) {
		console.error('[tool_cataloging] the elements of a section could not be read:', section_tipo, error)
		return null
	}
}//end section_holds_link



/**
* REFUSE_DROP
* Say why a dropped record made no term. A section the server did not answer for when the
* tool opened is asked for again here, so the next drop is judged on a real answer.
* @param {Object} self - tool_cataloging instance
* @param {string|undefined} section_tipo - the section of the term dropped on
* @returns {Promise<void>}
*/
const refuse_drop = async function(self, section_tipo) {

	let holds = false
	if (self.link_sections_unread.has(section_tipo)) {
		holds = await section_holds_link(self, section_tipo)
		if (holds!==null) {
			self.link_sections_unread.delete(section_tipo)
		}
		if (holds===true) {
			self.link_sections.add(section_tipo)
		}
	}

	event_manager.publish('notification', {
		msg			: holds===false
			? (get_label.drop_link_impossible || 'This hierarchy cannot store the link to the record, so no term was created.')
			: (get_label.drop_link_unread || 'The server did not say whether this hierarchy can store the link, so no term was created. Drop the record again.'),
		type		: 'warning',
		remove_time	: 10000
	})
}//end refuse_drop



/**
* HOLDS_LINK
* Was the link of a save whose answer was lost stored? The server's ledger knows
* (settle_unknown_save, which never runs the save): answered, refused, or closed without
* having run. While it cannot tell (still running, unreachable), a term that HOLDS the
* record settles it; one that does not says nothing, the save may land a moment later.
* @param {Object} component - the term's link component, holding the unknown save
* @param {{section_tipo:string, section_id:(string|number)}} locator - the dropped record
* @returns {Promise<boolean|null>} null when it cannot be known now
*/
const holds_link = async function(component, locator) {

	const settled = await settle_unknown_save(component)
	if (settled!==null) {
		return settled
	}

	const built = await component.build(true)
	const stored = built && !component.error && (component.data?.entries || []).some(el =>
		el.section_tipo===locator.section_tipo && Number(el.section_id)===Number(locator.section_id)
	)

	return stored ? true : null
}//end holds_link



/**
* CONFIRM_DISCARD_TERM
* Asks whether to delete the empty term a drop that could not be linked left behind.
* @param {{section_tipo:string, section_id:(string|number)}} term
* @returns {Promise<boolean>}
*/
const confirm_discard_term = function(term) {

	return ui.confirm({
		header			: get_label.delete || 'Delete',
		note			: `${term.section_tipo} - ${term.section_id}`,
		body			: get_label.are_you_sure_to_delete_this_record || 'Sure?',
		accept_class	: 'warning'
	})
}//end confirm_discard_term



/**
* REFRESH_USED_STATE
* Re-reads the "used" marker of the given cards (or every card of the page)
* from the server — see used_state.js.
* @param {Array<Object>|null} [locators=null] - {section_tipo, section_id} records.
* @returns {Promise<boolean>}
*/
tool_cataloging.prototype.refresh_used_state = function(locators=null) {

	return refresh_used_state(this, locators)
}//end refresh_used_state



/**
* DESTROY
* common.prototype.destroy, plus the window listener the used marker
* recalculation added in init and the tree link guard (event_manager tokens are
* released by common).
* @param {...*} args - Forwarded to common.prototype.destroy.
* @returns {Promise<Object>}
*/
tool_cataloging.prototype.destroy = async function(...args) {

	const self = this

	const delete_self = args[0] ?? true
	if (delete_self) {
		unsubscribe_used_triggers(self)
		if (typeof self.release_link_guard==='function') {
			self.release_link_guard()
			self.release_link_guard = null
		}
	}

	return common.prototype.destroy.apply(self, args)
}//end destroy



/**
* LOAD_SECTION
* Instantiates the "section to cataloging" and registers it in `ar_instances`.
*
* Despite the function name (inherited from the original scaffolding), the actual role of this
* method is to create a `section` instance for the left panel using `get_instance` and attach
* the raw ddo `properties` object onto it for later use by the render layer (e.g. for CSS or
* view overrides). The instance is pushed into `self.ar_instances` so that the common
* lifecycle (destroy / refresh) covers it.
*
* Option resolution precedence: values from the `section_to_cataloging` ddo entry take priority;
* missing values fall back to the caller's corresponding properties. `type` is always forced to
* `"section"`; `section_id` uses the ddo value when present and falls back to `null`.
*
* @param {Object} section_to_cataloging          - The ddo entry (from `tool_config.ddo_map`) whose
*                                                  role is `"section_to_cataloging"`.
* @param {string} [section_to_cataloging.mode]   - Render mode (`"list"` by default).
* @param {string} [section_to_cataloging.tipo]   - Section tipo; falls back to `self.caller.tipo`.
* @param {string} [section_to_cataloging.section_tipo] - Section tipo identifier; falls back to
*                                                        `self.caller.section_tipo`.
* @param {string} [section_to_cataloging.lang]   - Language code; falls back to `self.caller.lang`.
* @param {string} [section_to_cataloging.section_lang] - Section language; falls back to
*                                                        `self.caller.section_lang`.
* @param {Object} [section_to_cataloging.properties]   - Arbitrary properties attached to the
*                                                        section instance for downstream use.
* @returns {Promise<boolean>} Always resolves to `true` after registering the instance.
*/
tool_cataloging.prototype.load_section = async function(section_to_cataloging) {

	const self = this

	const section_options = {
		model			: 'section',
		mode			: section_to_cataloging.mode || 'list',
		tipo			: section_to_cataloging.tipo || self.caller.tipo,
		section_tipo	: section_to_cataloging.section_tipo || self.caller.section_tipo,
		section_id		: section_to_cataloging.section_id || null,
		lang			: section_to_cataloging.lang || self.caller.lang,
		section_lang	: section_to_cataloging.section_lang || self.caller.section_lang,
		type			: 'section'
	}
	self.section_to_cataloging = await get_instance(section_options)
	// add properties to the section instance
	self.section_to_cataloging.properties = section_to_cataloging.properties
	// declared_properties: the tool entry's properties are what create_source
	// sends as source.properties (the server matches them against this tool's
	// ontology ddo_map entry — client-config door, WC-2026-12-05-client-config-door)
	self.section_to_cataloging.declared_properties = section_to_cataloging.properties || null

	// store instance
	self.ar_instances.push(self.section_to_cataloging)


	return true
}//end load_section



// @license-end
