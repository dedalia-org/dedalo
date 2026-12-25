// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL*/
/*eslint no-undef: "error"*/



/**
* RENDER_TOOL_TRANSCRIPTION
* Client-side view layer for the tool_transcription tool.
*
* This module exports the `render_tool_transcription` constructor whose prototype
* method `edit` is mixed into the `tool_transcription` instance (see tool_transcription.js).
* All DOM building for the transcription workspace lives here:
*
*   - Left panel  : the text-area component where the transcriptionist types.
*   - Right panel : the AV media player, play-speed slider, keyboard-shortcut controls,
*                   subtitle build button, and (when configured) the automatic-transcription
*                   block that drives the local browser Whisper worker or a remote API server.
*   - Header bar  : language selector, related-section dropdown, and optional external tool
*                   button (tool_tr_print).
*   - Activity strip: live save-notification area driven by the 'save' event.
*
* All private helpers are module-scoped `const` functions (not exported) and are therefore
* invisible outside this file. They receive `self` (the tool instance) explicitly.
*
* Main export: `render_tool_transcription` (constructor)
* Prototype method attached externally: `edit` (async, returns HTMLElement wrapper)
*/

// imports
	import { event_manager } from '../../../core/common/js/event_manager.js'
	import { render_scope_of } from '../../../core/common/js/lifecycle.js'
	import { data_manager } from '../../../core/common/js/data_manager.js'
	import { request_failed, response_data } from '../../../core/common/js/api_error.js'
	import { error_text } from '../../../core/common/js/render_api_error.js'
	import { when_in_viewport } from '../../../core/common/js/events.js'
	import { ui } from '../../../core/common/js/ui.js'
	import { ua } from '../../../core/common/js/ua.js'
	import { broadcast_record_save } from '../../../core/common/js/utils/index.js'
	import { keyboard_codes } from '../../../core/common/js/utils/keyboard.js'
	import { render_node_info, prepend_bubble } from '../../../core/common/js/utils/notifications.js'
	import { has_pending_edit, switch_component_lang } from '../../../core/component_common/js/component_common.js'
	import { open_tool } from '../../../core/tools_common/js/tool_common.js'
	import {
		get_current_lang_info,
		get_lang_label,
		partial_id,
		read_partials,
		recording_id,
		resume_seconds_of
	} from './tool_transcription.js'
	import { seconds_to_tc } from '../transcribers/lib/paragraphs.js'
	import { action_label, create_status_panel } from './render_transcription_status.js'
	import { installed_answer, MODEL_STATES, model_state_of, models_of_engine, server_answered, verify_outcome } from './transcription_report.js'
	import Split from '../../../lib/split/dist/split.es.js'

// localStorage key holding the user's last pane ratio. @see activate_split
	const SPLIT_SIZES_KEY = 'tool_transcription_split_sizes'

// Width of the drag separator, in px. Split.js is told this AND the panes are
// pre-sized against it, so the two must stay one number.
// (!) The .gutter rule in the tool's less has no width of its own — Split.js
// sets it inline from this value.
	const SPLIT_GUTTER_SIZE = 10

// Viewport width below which the panes stack and there is no horizontal axis
// left to split. Must match the @width_break_point_0 media query in the less.
	const SPLIT_MIN_VIEWPORT = 800



/**
* TOOL_REPORT
* Speak through the ONE panel from anywhere in the tool.
*
* The panel belongs to the automatic-transcription block (its `nodes` bus is local
* to render_automatic_transcription), but failures happen outside it too — the
* subtitles builder, the speaker assignment. Those used to open a blocking modal
* dialog, which freezes the tab and says nothing an archivist can act on. The
* panel is published on the instance so every one of them reaches the same place.
*
* WHEN THERE IS NO PANEL there is still a user. An install with no
* `transcriber_engine` configured never renders the automatic-transcription block
* (see the guard in get_content_data_edit) — but it DOES render the subtitles
* builder and "Assign speakers". Falling back to the console there would make a
* failed subtitle build invisible on exactly those installs: the regression this
* task exists to reverse. So the fallback is a visible banner (`ui.show_message`)
* in the caller's own container, with the console line kept beside it for the
* administrator reading a support request (CONVENTIONS §1).
*
* @param {Object} self - the tool_transcription instance
* @param {Object} input - a report: {phase, severity, message, cause, action, detail}
* @param {HTMLElement} [container] - where the fallback banner is shown
* @returns {bool} true when the one panel took it
*/
const tool_report = function(self, input, container) {

	const message = (input && input.message) || ''

	if (self && self.status_panel) {
		self.status_panel.report( input )
		return true
	}

	console.error('[tool_transcription]', message);
	if (container) {
		ui.show_message(
			container,
			message,
			(input && input.severity==='warning') ? 'warning' : 'error'
		)
	}
	return false
}//end tool_report



/**
* RENDER_TOOL_TRANSCRIPTION
* Manages the component's logic and appearance in client side
*/
export const render_tool_transcription = function() {

	return true
}//end render_tool_transcription



/**
* EDIT
* Build and return the full edit-mode DOM wrapper for the transcription tool.
*
* When `render_level` is 'content', only the inner content_data fragment is returned
* (used by refresh cycles that want to replace just the body, not the outer chrome).
* Otherwise the full wrapper including header buttons and activity strip is built.
*
* Header elements (transcription-options and process-status) are rendered in parallel
* via Promise.all to minimise latency; each resolves to a node that is appended in
* document order once both are ready.
*
* Side effects:
*   - Appends header nodes to `wrapper.tool_buttons_container`.
*   - Appends the save-notification node to `wrapper.activity_info_container`.
*
* @param {Object} options - Render configuration object.
* @param {string} [options.render_level='full'] - 'full' builds the complete wrapper;
*   'content' returns only the inner content_data node.
* @returns {Promise<HTMLElement>} The fully populated wrapper element, or the content_data
*   node when render_level === 'content'.
*/
render_tool_transcription.prototype.edit = async function(options={}) {

	const self = this

	// options
		const render_level = options.render_level || 'full'

	// content_data
		const content_data = get_content_data_edit(self)
		if (render_level==='content') {
			return content_data
		}

	// wrapper. ui build_edit returns component wrapper
		const wrapper = ui.tool.build_wrapper_edit(self, {
			content_data : content_data
		})

	// headers items
		const promises = []
		// transcription_options are the buttons to get access to other tools (buttons in the header)
		promises.push(
			render_transcription_options(self)
		)
		// process status, render the status components for users and admins to control the process of the tool
		promises.push(
			render_process_status(self)
		)
		// rendered in parallel but in the proper order.
		// (!) AWAITED. This used to be a fire-and-forget `.then()`, so edit()
		// returned and the tool was mounted and PAINTED with an empty
		// tool_buttons_container — which tool_common hides entirely
		// (`&:empty { display: none !important }`). The band then landed a few
		// frames later and the header grew from 48px to 85px, shoving the whole
		// body down 37px in front of the reader. Measured: a 0.0217 layout-shift
		// entry sourced to `.content_data.tool.edit`, ~12ms after first paint.
		// Awaiting costs that same ~12ms (both promises are all but resolved by
		// the time we get here) and buys a header that is its final height on the
		// first frame.
		const header_nodes = await Promise.all(promises)
		header_nodes.forEach(function (node) {
			wrapper.tool_buttons_container.appendChild(node)
		})

	// render_activity_info are the information of the activity as "Save"
		const activity_info_node = await render_activity_info(self)
		wrapper.activity_info_container.appendChild(activity_info_node)

	// caller_options.tag_id. The tool can be opened already positioned on one
	// tag — the indexation grid's transcription button (dd_grid view_indexation)
	// sends the clicked fragment's tag_id through caller_options. select_tag
	// republishes the normal click event, so the editor selects and scrolls to
	// the tag. It self-defers until the CKEditor service is ready.
		const caller_tag_id = self.caller_options?.tag_id ?? null
		if (caller_tag_id!==null && self.transcription_component) {
			self.transcription_component.select_tag(caller_tag_id)
		}


	return wrapper
}//end edit



/**
* GET_CONTENT_DATA_EDIT
* Build the two-column content body for the transcription tool's edit view.
*
* Layout:
*   content_data
*   ├── left_container   — the transcription text-area component
*   ├── (gutter)         — drag separator inserted by Split.js, see activate_split
*   └── right_container  — the media player + AV-specific controls + references component
*
* (!) content_data is a FLEX row, not a grid: Split.js inserts its gutter as a
* third sibling between the two columns, which a fixed grid-template-columns
* would place in a track of its own and break.
*
* For `component_av` media, the right column is extended with:
*   - A playback-speed range slider (0–2 × normal speed, step 0.1).
*   - Keyboard-shortcut configuration inputs: play/pause key, auto-rewind duration (sec),
*     and timecode-tag insertion key. Values are persisted to localStorage so they survive
*     page reloads.
*   - A subtitle-generation block (calls `self.build_subtitles_file()` then fires the
*     'updated_subtitles_file_' event so the AV player reloads its caption track).
*   - An automatic-transcription block (only when `self.context.config.transcriber_engine`
*     is configured in the tool's ontology).
*
* The references component is always appended at the bottom of the right column, regardless
* of the media model.
*
* Pointers to `left_container` and `right_container` are attached directly to the returned
* `content_data` element so that other parts of the UI can reach them without re-querying.
*
* @param {Object} self - The tool_transcription instance.
* @returns {HTMLElement} content_data node with `left_container` and `right_container`
*   properties attached.
*/
const get_content_data_edit = function(self) {

	const fragment = new DocumentFragment()

	// split_sizes. Read ONCE, here, and applied to the panes below before they
	// are ever painted — activate_split is then handed the same pair so the two
	// can never disagree.
	// (!) This is what stops the panes moving on load. Split.js cannot run until
	// the columns are in the viewport with real computed sizes, so leaving the
	// CSS 50/50 to paint first meant every load shifted the transcript sideways
	// once Split took over: by 5px for a user who had never dragged (each pane
	// gives up half the gutter), and by the whole difference for one who had
	// (a stored 33/67 painted as 50/50 first).
		const split_sizes = get_stored_split_sizes()

	// left_container
		const left_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'left_container',
			parent			: fragment
		})
		apply_split_width(left_container, split_sizes[0])

	// component_text_area. render another node of component caller and append to container
		const component_text_area = self.transcription_component
		// show_interface. Only the time machine, for quick access to previous versions
		component_text_area.show_interface.tools = ['tool_time_machine']
		// set auto_init_editor for convenience
		component_text_area.auto_init_editor = true
		component_text_area.render()
		.then(function(component_text_area_node){
			left_container.appendChild(component_text_area_node)
		})

	// right_container
		const right_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'right_container',
			parent			: fragment
		})
		apply_split_width(right_container, split_sizes[1])

	// media_component
		self.media_component.mode			= 'edit'
		self.media_component.context.view	= 'player'
		self.media_component.build(false) // build only to force new view
		self.media_component.render()
		.then(function(media_component_node) {
			right_container.appendChild(media_component_node)

			// component_av specifics
			if (self.media_component.model==='component_av') {

				media_component_node.classList.add('with_addons')

				// slider for control audiovisual speed
					const slider_container = ui.create_dom_element({
						element_type	: 'div',
						class_name 		: 'slider_container',
						parent 			: right_container
					})
					const slider_label = ui.create_dom_element({
						element_type	: 'div',
						class_name 		: 'slider_label',
						inner_html 		: self.get_tool_label('play_speed') || 'Play speed',
						parent 			: slider_container
					})
					const slider = ui.create_dom_element({
						element_type	: 'div',
						class_name 		: 'slider',
						parent 			: slider_container
					})
						const output = ui.create_dom_element({
							element_type	: 'output',
							class_name		: 'speed_range_value',
							parent			: slider,
							value 			: 1
						})
						const range = ui.create_dom_element({
							element_type	: 'input',
							class_name 		: 'slider',
							type 			: 'range',
							parent 			: slider
						})
						// range: 0 (stopped/slowest) to 2× normal speed; default 1×
						range.value	= output.value
						range.min	= 0
						range.max	= 2
						range.step	= 0.1
						range.addEventListener('change', function(){
							output.value = range.value
							self.media_component.set_playback_rate(range.value)
						})

				// Inputs options for keyboard control and rewind controls
					const transcription_keys = ui.create_dom_element({
						element_type	: 'div',
						class_name 		: 'transcription_keys',
						parent 			: right_container
					})
					// play / pause key used to stop and rewind the video, it change the text_area default key to the users specify
						const playpause_key = ui.create_dom_element({
							element_type	: 'span',
							class_name 		: 'playpause_key',
							parent 			: transcription_keys
						})
							const playpause_key_label = ui.create_dom_element({
								element_type	: 'div',
								class_name		: 'label',
								inner_html		: self.get_tool_label('play_pause') || 'Play/pause key',
								parent			: playpause_key
							})
							const playpause_key_input = ui.create_dom_element({
								element_type	: 'input',
								type 			: 'text',
								parent 			: playpause_key
							})
							// get the cookie of the key
							const av_playpause_key_value		= localStorage.getItem('av_playpause_key')
							// Fall back to 'Escape' when no stored preference exists
							const av_playpause_keyboard_code	= av_playpause_key_value ? av_playpause_key_value : 'Escape' // Default 'Escape'
							// get the user friendly name of the key code based in specific object imported from /common/utils/js/keyboard.js
							const av_playpause_keyboard_key										= keyboard_codes[av_playpause_keyboard_code]
							component_text_area.context.features.av_player.av_play_pause_code	= av_playpause_keyboard_code
							playpause_key_input.value											= av_playpause_keyboard_key

							// On each keyup, capture the raw KeyboardEvent.code (e.g. 'KeyF', 'Escape')
							// and display the human-readable key name. The code is persisted to localStorage
							// so the text-area's AV player logic can intercept the correct key next render.
							playpause_key_input.addEventListener('keyup', function(event){
								const keyboard_code	= event.code
								const keyboard_key		= event.key
								// set the cookie of the key
								localStorage.setItem('av_playpause_key', keyboard_code);
								playpause_key_input.value											= keyboard_key
								component_text_area.context.features.av_player.av_play_pause_code	= keyboard_code
							})
						// rewind value is the time that the av rewind when is paused by the play/pause key
						// it change the text_area default rewind time to the user has specify
						const av_rewind_secs = ui.create_dom_element({
							element_type	: 'span',
							class_name 		: 'av_rewind_secs',
							parent 			: transcription_keys
						})
							const av_rewind_secs_label = ui.create_dom_element({
								element_type	: 'div',
								class_name		: 'label',
								inner_html		: self.get_tool_label('auto_rewind') || 'Auto-rewind',
								parent			: av_rewind_secs
							})
							const av_rewind_secs_input = ui.create_dom_element({
								element_type	: 'input',
								type 			: 'text',
								parent 			: av_rewind_secs
							})
							const av_rewind_secs_name = ui.create_dom_element({
								element_type	: 'span',
								parent 			: av_rewind_secs,
								inner_html		: self.get_tool_label('seconds_abbr') || 'sec/s.'
							})
							// get the cookie of the key
							const av_rewind_secs_value = localStorage.getItem('av_rewind_secs')
							const secs_val  = av_rewind_secs_value ? av_rewind_secs_value : 3; // Default 3 sec

							// Set value from cookie or default
							av_rewind_secs_input.value				= secs_val
							component_text_area.context.features.av_player.av_rewind_seconds	= secs_val

							// On each change, coerce the input to a valid integer; fall back to 3 if NaN
							// to prevent the AV player from receiving a nonsensical rewind distance
							av_rewind_secs_input.addEventListener('change', function(event){
								// if the key pressed is not a number use the default
								const value = parseInt(event.target.value)
									? parseInt(event.target.value)
									: 3
								// set the cookie of the key
								localStorage.setItem('av_rewind_secs', value);
								av_rewind_secs_input.value				= value
								component_text_area.context.features.av_player.av_rewind_seconds	= value
							})

						// tag key is used to get the tc from av and insert the tag in the text_area
						// the user could change the default key "f2" to other key
						// it change the text_area default key to the users specify
						const tag_insert_key = ui.create_dom_element({
							element_type	: 'span',
							class_name 		: 'tag_insert_key',
							parent 			: transcription_keys
						})
							const tag_insert_key_label = ui.create_dom_element({
								element_type	: 'div',
								class_name		: 'label',
								inner_html		: self.get_tool_label('insert_tag') || 'Insert tag',
								parent			: tag_insert_key
							})
							const tag_insert_key_input = ui.create_dom_element({
								element_type	: 'input',
								type 			: 'text',
								parent 			: tag_insert_key
							})
							// get the cookie of the key
							const tag_insert_key_value = localStorage.getItem('tag_insert_key')

							// Default 'F2' maps to the standard function key for inserting timecode tags
							const tag_insert_keyboard_code			= tag_insert_key_value ? tag_insert_key_value : 'F2' // Default 'F2'
							// get the user friendly name of the key code based in specific object imported from /common/utils/js/keyboard.js
							const tag_insert_keyboard_key			= keyboard_codes[tag_insert_keyboard_code]
							tag_insert_key_input.value				= tag_insert_keyboard_key
							component_text_area.context.features.av_player.av_insert_tc_code	= tag_insert_keyboard_code

							tag_insert_key_input.addEventListener('keyup', function(event){
								const keyboard_code					= event.code
								const keyboard_key						= event.key
								// set the cookie of the key
								localStorage.setItem('tag_insert_key', keyboard_code);
								tag_insert_key_input.value				= keyboard_key
								component_text_area.context.features.av_player.av_insert_tc_code	= keyboard_code
							})

				// subtitles_block
					const subtitles_block = ui.create_dom_element({
						element_type	: 'div',
						class_name 		: 'subtitles_block block_separator',
						parent 			: right_container
					})
					// button_build_subtitles
						const button_build_subtitles = ui.create_dom_element({
							element_type	: 'button',
							class_name		: 'light btn_subtitles',
							inner_html		: self.get_tool_label('build_subtitles') || 'Build subtitles',
							parent			: subtitles_block
						})
						button_build_subtitles.addEventListener('click', async function(e) {
							e.stopPropagation()

							// force input_characters_per_line to fix value if is selected
							// Blurring the active element ensures that a 'change' event fires on any
							// focused input before the characters_per_line value is read by the API call
							if (document.activeElement) {
								document.activeElement.blur();
							}

							subtitles_block.classList.add('loading')

							// call server API
							// envelope v2: `data===true` on success, with the `url`
							// extension key; a refusal carries the coded error.
							const response = await self.build_subtitles_file()
							if (request_failed(response) || response_data(response)!==true) {
								// error case. Reported in the tool's one panel: a
								// blocking modal dialog freezes the tab and is gone
								// the moment it is dismissed.
								tool_report(self, {
									phase		: 'done',
									severity	: 'error',
									message		: (request_failed(response) ? error_text(response.error) : '')
										|| self.get_tool_label('subtitles_build_failed')
										|| 'The subtitles file could not be built'
								// an install with no transcriber_engine has no panel:
								// the banner lands in this block instead
								}, subtitles_block)
							}else{
								// success case
								// update video to force load the new subtitles file
								// The event name includes the media component id so that only the relevant
								// AV player instance reacts (component_av subscribes in its 'player' view)
								event_manager.publish('updated_subtitles_file_' + self.media_component.id, {
									lang	: self.transcription_component.data.lang,
									url		: response.url
								})
							}

							subtitles_block.classList.remove('loading')
						})
					// input characters per line
						// characters_per_line. Get the cookie of the key
						const chatacters_val = localStorage.getItem('subtitles_characters_per_line') || 90
						const input_characters_per_line = ui.create_dom_element({
							element_type	: 'input',
							type			: 'text',
							value			: chatacters_val,
							parent			: subtitles_block
						})
						// fix value
						self.characters_per_line = parseInt(input_characters_per_line.value)
						// change update
						input_characters_per_line.addEventListener('change', function(e) {
							// fix value
							self.characters_per_line = parseInt(input_characters_per_line.value)
							// set the cookie of the key
							localStorage.setItem('subtitles_characters_per_line', input_characters_per_line.value);
						})

						// label_characters_per_line
						ui.create_dom_element({
							element_type	: 'span',
							class_name		: 'label',
							text_content	: (self.get_tool_label('chars_per_line') || 'Characters per line') + ' (default 90)',
							parent			: subtitles_block
						})

				// automatic_transcription block
					const automatic_transcription_block = ui.create_dom_element({
						element_type	: 'div',
						class_name 		: 'automatic_transcription_block',
						parent 			: right_container
					})

					// check if tool has transcriber engine configuration
					// The transcriber_engine config key is set in the tool's ontology (register.json or similar).
					// If absent, the automatic-transcription UI is silently omitted.
					const transcriber_engine = (self.context.config)
						? self.context.config.transcriber_engine.value
						: false

					if (transcriber_engine) {
						const automatic_transcription_node = render_automatic_transcription({
							self : self
						})
						automatic_transcription_block.appendChild(automatic_transcription_node)
					}//end if (transcriber_engine)

				// update video to force load the new subtitles file
				// Fired immediately on render so that any previously generated .vtt file
				// is loaded into the AV player's captions track without requiring a full page reload
					event_manager.publish('updated_subtitles_file_' + self.media_component.id, {
						lang : self.transcription_component.data.lang
					})
			}//end if (self.media_component.model==='component_av')


			// references component
			// OPTIONAL, like the two status roles above: build() logs a warning and
			// leaves the property null when the section's tool_config ddo_map does not
			// declare it. Dereferencing it unconditionally threw
			// "Cannot read properties of undefined (reading 'render')" from inside a
			// promise — which aborted the rest of this callback, so the whole right
			// column silently stopped building on any section without a references field.
			const references_component = self.references_component
			if (references_component) {
				references_component.render()
				.then(function(references_component_node){
					right_container.appendChild(references_component_node)
				})
			}

		})


	// split. Vertical drag separator between the transcript and the player.
	// @see activate_split
		activate_split(left_container, right_container, split_sizes)

	// content_data
		const content_data = ui.tool.build_content_data(self)
		content_data.appendChild(fragment)
		// save the pointers of the content_data nodes, to used by the buttons to access to the components
		content_data.left_container		= left_container
		content_data.right_container	= right_container


	return content_data
}//end get_content_data_edit



/**
* ACTIVATE_SPLIT
* Turn the two content columns into user-resizable panes with a drag separator
* between them, using Split.js.
* @see https://github.com/nathancahill/split/tree/master/packages/splitjs
*
* Why a resizer at all
* ───────────────────
* The two panes hold work of opposite shapes: the left one is a long transcript
* that is READ and typed into for hours, the right one is a video whose useful
* size depends on what is being transcribed (a talking head needs little, a
* wide shot with several speakers needs a lot). A fixed 50/50 serves neither,
* and the correct ratio is the transcriptionist's call, not ours — the same
* reasoning that already gave tool_indexation its separator.
*
* Timing
* ──────
* Split.js reads computed sizes at construction, so it must not run while the
* tool is still off-screen (it would read zeros and hand out broken widths).
* when_in_viewport defers it until the columns are actually laid out.
*
* Below 800 px the columns stack (see the @width_break_point_0 media query in
* the tool's less) and there is no horizontal axis left to divide, so the split
* is skipped entirely rather than fought with.
*
* (!) Split.js is given the ELEMENTS, not '#id' selectors as tool_indexation
* does: these containers carry no id, and an id would collide the moment two
* tools are open at once.
*
* Persistence
* ───────────
* The dragged ratio is stored to localStorage under SPLIT_SIZES_KEY. It is NOT
* read here: the caller reads it once and has already applied it to the panes
* (see apply_split_width) before they were painted, so Split.js is handed the
* same pair and its activation moves nothing.
*
* @param {HTMLElement} left_container - The transcript column.
* @param {HTMLElement} right_container - The media player column.
* @param {number[]} sizes - The [left, right] percentage pair the panes are
*   already laid out with.
* @returns {void}
*/
const activate_split = function(left_container, right_container, sizes) {

	when_in_viewport(
		left_container, // node to observe
		() => { // callback
			// don't add on small windows. There the columns are stacked.
			if (window.innerWidth<SPLIT_MIN_VIEWPORT) {
				return
			}

			Split([left_container, right_container], {
				sizes		: sizes,
				minSize		: 320, // px. Below this neither pane is usable
				gutterSize	: SPLIT_GUTTER_SIZE,
				onDragEnd	: function(dragged_sizes){
					try {
						localStorage.setItem(SPLIT_SIZES_KEY, JSON.stringify(dragged_sizes))
					} catch (error) {
						// storage full or blocked (private mode). The split still
						// works, it just will not be remembered.
					}
				}
			})
		}
	)
}//end activate_split



/**
* APPLY_SPLIT_WIDTH
* Lay a pane out at the width Split.js is going to give it, BEFORE it is
* painted, so that Split.js taking over is invisible.
*
* The formula is Split.js's own: each pane gets its share of the width minus
* half the gutter, which is what makes the two panes plus the gutter add up to
* exactly 100%.
*
* (!) Skipped below SPLIT_MIN_VIEWPORT. There the panes stack at `width: 100%`
* from the media query, and an inline width — which beats any stylesheet rule —
* would pin them to half a column each on a phone.
*
* @param {HTMLElement} container - The pane to size.
* @param {number} size - Its share of the width, in percent.
* @returns {void}
*/
const apply_split_width = function(container, size) {

	if (window.innerWidth<SPLIT_MIN_VIEWPORT) {
		return
	}

	container.style.width = `calc(${size}% - ${SPLIT_GUTTER_SIZE / 2}px)`
}//end apply_split_width



/**
* GET_STORED_SPLIT_SIZES
* Read the last dragged pane ratio from localStorage, validating it before use.
*
* @returns {number[]} A [left, right] percentage pair; the 50/50 default when
*   nothing valid is stored.
*/
const get_stored_split_sizes = function() {

	const fallback = [50, 50]

	try {
		const stored = localStorage.getItem(SPLIT_SIZES_KEY)
		if (!stored) {
			return fallback
		}

		const sizes = JSON.parse(stored)
		const valid = Array.isArray(sizes)
			&& sizes.length===2
			&& sizes.every(size => typeof size==='number' && isFinite(size) && size>0)
			&& Math.abs((sizes[0] + sizes[1]) - 100) < 1

		return valid
			? sizes
			: fallback

	} catch (error) {
		// unreadable or unparseable storage is not worth failing the render for
		return fallback
	}
}//end get_stored_split_sizes



/**
* RENDER_RELATED_LIST
* Build a `<select>` element listing all top-level sections that reference the
* current transcription section, allowing the user to switch the active
* top_section_tipo / top_section_id context.
*
* The data source is `self.relation_list`, a datum object loaded by
* `tool_transcription.prototype.load_relation_list` during `build()`. Its `data`
* array contains a 'sections' entry whose `.value` is an array of locators
* `{ section_tipo, section_id }`. The corresponding labels come from `datum.context`.
*
* Each `<option>` element receives a `.locator` property (not a DOM attribute) so
* that the change handler can retrieve the full locator object via
* `this.options[this.selectedIndex].locator` without re-parsing the label string.
*
* Side effect: `self.top_locator` is set to the first locator immediately on
* construction (before any user interaction) and updated on each `<select>` change.
*
* The control carries a caption above it, like every other header control
* (see the header block of the tool's less). Without one the select showed a
* record title — "Història Oral | 1 | 2009/001/001" — with nothing saying what
* that title WAS, or that changing it re-scopes the whole session.
*
* @param {Object} self - The tool_transcription instance.
* @returns {DocumentFragment} Fragment containing the captioned related-list
*   wrapper and the populated `<select>`, or an EMPTY fragment when no 'sections'
*   datum exists.
*/
export const render_related_list = function(self) {

	const datum		= self.relation_list
	const context	= datum.context
	const data		= datum.data

	const fragment = new DocumentFragment();

	// select -> options.
	// (!) Resolved BEFORE any DOM is built: when the transcription section is not
	// referenced by any other section there is nothing to choose, and the tool
	// used to emit an empty <select> anyway — which now, captioned, would read as
	// a "Record" field the user had somehow left blank.
		const sections = data.find(el => el.typo==='sections')
		// if the section is not called by other sections (related sections) return empty node
		if(!sections){
			return fragment
		}

	// related list
		const related_list_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'related_list_container',
			parent			: fragment
		})
		// caption
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'container_label',
			inner_html		: self.get_tool_label('related_record') || 'Record',
			title			: self.get_tool_label('related_record_description')
				|| 'Record this transcription belongs to',
			parent			: related_list_container
		})
		const select = ui.create_dom_element({
			element_type	: 'select',
			class_name		: 'selector',
			title			: self.get_tool_label('related_record_description')
				|| 'Record this transcription belongs to',
			parent			: related_list_container
		})

		const value			= sections.value
		const value_length	= value.length
		for (let i = 0; i < value_length; i++) {

			const current_locator = {
				section_top_tipo	: value[i].section_tipo,
				section_top_id		: value[i].section_id
			}
			// fix the first locator when tool is loaded (without user interaction)
				if(i===0){
					self.top_locator = current_locator
				}

			const section_label		= context.find(el => el.section_tipo===current_locator.section_top_tipo).label
			const ar_component_data	= data.filter(el => el.section_tipo===current_locator.section_top_tipo && el.section_id===current_locator.section_top_id)

			// ar_component_value
				// Collect text values from all components that belong to this section/id pair
				// so the option label carries enough context to distinguish entries.
				// (!) Empty values are DROPPED. A component the record left blank
				// used to contribute an empty string, and the join below then
				// emitted its separator anyway — the option read
				// "Història Oral | 1 | 2009/001/001 | " with a dangling pipe, which
				// in a width-capped select looks exactly like a truncated label.
				const ar_component_value = []
				for (let j = 0; j < ar_component_data.length; j++) {
					const current_value = ar_component_data[j].value // toString(ar_component_data[j].value)
					if (current_value===null || current_value===undefined || String(current_value).trim()==='') {
						continue
					}
					ar_component_value.push(current_value)
				}

			// label
			// Format: "Section Label | section_id | component_value_1 | component_value_2 …"
			// (built from the non-empty parts, so no separator is ever left hanging)
				const label = [
					section_label,
					current_locator.section_top_id,
					...ar_component_value
				].join(' | ')

			// option DOM element. TEXT only: the values are the referencing
			// record's stored data (ruling T1-18 D-1, as tool_indexation's twin) —
			// markup in a value is shown, never parsed (RCY-305)
				const option = ui.create_dom_element({
					element_type	: 'option',
					text_content	: label,
					parent			: select
				})
				// Attach the full locator object directly on the DOM node for fast retrieval
				// in the change handler — avoids re-parsing the display label
				option.locator = current_locator

		}//end for

	// event change
		select.addEventListener('change', async function(e){
			self.top_locator = this.options[this.selectedIndex].locator
		})


	return fragment
}//end render_related_list



/**
* RENDER_TANSCRIPTION_OPTIONS
* Build the header-bar fragment containing: the related-section selector,
* a language switcher, and optional external-tool buttons.
*
* External tool button (tool_tr_print; time machine lives on the text area) is shown only when the
* current user has access to those tools; availability is determined by
* `self.get_user_tools()` which calls the `dd_tools_api` 'user_tools' action.
* Each button opens the tool via `open_tool()` with the transcription component as caller.
*
* Language selector: when the user picks a different language the transcription
* component is refreshed with `render_level: 'full'` so that the lang label in the
* text-area header also updates.
*
* @param {Object} self - The tool_transcription instance.
* @returns {Promise<DocumentFragment>} Resolved fragment with the selector, lang
*   switcher, and any accessible tool buttons.
*/
export const render_transcription_options = async function(self) {

	const fragment = new DocumentFragment()

	// related_list. This is used to build a select element to allow user select the top_section_tipo and top_section_id of current indexation
		const related_list_node = render_related_list(self)
		fragment.appendChild(related_list_node)

	// lang selector
		const lang_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'lang_selector',
			parent			: fragment
		})
		// caption. Carries .container_label so it obeys the same header caption
		// rule as every other control here; .lang_label is kept because the
		// tool's own less still targets it.
		const lang_label = ui.create_dom_element({
			element_type	: 'div',
			class_name 		: 'lang_label container_label',
			inner_html 		: get_label.language || 'Language',
			parent 			: lang_container
		})
		// the lang selector use the content_data pointer .left_container to remove the transcription text_area and rebuild the new node
		const lang_selector = ui.build_select_lang({
			selected	: self.source_lang,
			class_name	: 'dd_input selector',
			action		: async function(e){
				const select	= e.target
				const switched	= await switch_component_lang(self.transcription_component, select.value, {
					render_level : 'full' // use full here to force update label lang as [lg-spa]
				})
				if (!switched) {
					// the editor still holds the previous language
					select.value = self.transcription_component.lang
				}
				// the readiness line names the language and its interrupted run (RCY-303)
				if (typeof self.refresh_readiness==='function') {
					self.refresh_readiness()
				}
			}
		})
		lang_container.appendChild(lang_selector)
		// pointer: a browser run locks the language for its whole length (RCX-037)
		self.lang_selector_node = lang_selector

	// Button assign speakers — ALWAYS visible in the tool header: it binds
	// identities to the speaker tags of the STORED text (placeholders from a
	// detection run, or re-binding an already assigned voice), so it must be
	// reachable at any time, not only right after a run. See
	// tool_transcription.assign_speakers.
		const button_assign_speakers_header = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'tool_button button_assign_speakers light',
			inner_html		: self.get_tool_label('assign_speakers') || 'Assign speakers',
			title			: self.get_tool_label('assign_speakers_info')
				|| 'Assign the detected speakers (P1, P2, …) to the record\'s people',
			parent			: fragment
		})
		button_assign_speakers_header.addEventListener('click', function(event) {
			event.stopPropagation()
			self.assign_speakers({}).then(function(result){
				// false = nothing to offer (null = user cancelled: say nothing)
				if (result===false) {
					tool_report(self, {
						phase		: 'speakers',
						severity	: 'warning',
						message		: self.get_tool_label('no_speaker_tags')
							|| 'The transcription has no speaker tags to assign'
					// no panel on this install? the banner lands in the button's own
					// (live) parent — the fragment this was built into is long spent
					}, button_assign_speakers_header.parentElement)
				}
			}, function(error){
				// refused (RCY-306): the editor is still loading a language — say
				// so where the button is; nothing was opened or written
				tool_report(self, {
					phase		: 'speakers',
					severity	: 'warning',
					message		: (error && error.message) ? error.message : String(error)
				}, button_assign_speakers_header.parentElement)
			})
		})

	// external tools
		const ar_register_tools	= await self.get_user_tools(['tool_tr_print'])
		const tool_tr_print		= ar_register_tools.find(el => el.name === 'tool_tr_print')

	// Button tool transcription print
		if(tool_tr_print) {
			const tool_tr_print_button = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'tool_button tool_tr_print light',
				title			: tool_tr_print.label || 'Tool Transcription',
				parent			: fragment
			})
			const tool_tr_print_icon = ui.create_dom_element({
				element_type	: 'img',
				class_name		: 'icon',
				src				: tool_tr_print.icon
			})
			tool_tr_print_button.prepend(tool_tr_print_icon)
			tool_tr_print_button.addEventListener('click', function(event) {
				event.stopPropagation();
				// open_tool (tool_common)
					open_tool({
						tool_context	: tool_tr_print,
						caller			: self.transcription_component
					})
			})
		}

	return fragment
}//end render_transcription_options



/**
* RENDER_PROCESS_STATUS
* Render the status components to get control of the process of the tool
* the components are defined in ontology as tool_config->name_of_the_tool->ddo_map
*
* Renders the optional `status_user_component` and `status_admin_component` instances
* that are resolved from the tool's `ddo_map` during `build()`. Both are displayed in
* 'mini' view with their toolbar and save-animation suppressed so they fit compactly in
* the header bar.
*
* Either component may be absent (e.g. user lacks the admin status component) — the
* corresponding block is silently skipped.
*
* @param {Object} self - The tool_transcription instance.
* @returns {Promise<DocumentFragment>} Fragment containing zero, one, or two rendered
*   status component nodes.
*/
const render_process_status = async function(self) {

	const fragment = new DocumentFragment()

	// status_user_component
		if (self.status_user_component) {
			self.status_user_component.context.view = 'mini'
			self.status_user_component.show_interface.tools = false
			self.status_user_component.show_interface.save_animation = false
			const status_user_node = await self.status_user_component.render()
			fragment.appendChild(status_user_node)
		}

	// status_admin_component
		if (self.status_admin_component) {
			self.status_admin_component.context.view = 'mini'
			self.status_admin_component.show_interface.tools = false
			self.status_admin_component.show_interface.save_animation = false
			const status_admin_node	= await self.status_admin_component.render()
			fragment.appendChild(status_admin_node)
		}


	return fragment
}//end render_process_status



/**
* RENDER_ACTIVITY_INFO
* Build the activity-info container and wire it to the 'save' event so that
* each successful (or failed) save operation renders a transient notification node
* inside the strip at the top of the tool.
*
* The event token is pushed onto `self.events_tokens` so that `destroy()` can
* unsubscribe cleanly and prevent memory leaks.
*
* The 'save' event payload is expected to contain at minimum the fields consumed by
* `render_node_info()` from notifications.js (instance reference, api_response, etc.).
* The `container` property is injected before forwarding.
*
* @param {Object} self - The tool_transcription instance.
* @returns {Promise<HTMLElement>} The activity_info_body div (initially empty; populated
*   dynamically as 'save' events arrive).
*/
const render_activity_info = async function(self) {

	// activity alert
		const activity_info_body = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'activity_info_body'
		})

	// event save
		const save_handler = (options) => {
			// revived options contains an object with instance and api_response
			const node_info_options = Object.assign(options, {
				container : activity_info_body
			})

			// render notification node
			const node_info = render_node_info(node_info_options)
			prepend_bubble(activity_info_body, node_info)
		}
		self.events_tokens.push(
			event_manager.subscribe('save', save_handler)
		)


	return activity_info_body
}//end render_activity_info



/**
* GET_SERVER_STATUS
* Poll the server to determine the current state of a background transcription process
* and update the UI nodes accordingly.
*
* The status is keyed by a stable `server_process_id` derived from the media component's
* tipo and section_id, stored in the local IndexedDB 'status' table via `data_manager`.
*
* Three server-side status codes are handled:
*   1 — Process ended or pid is stale: clear local DB entry, mark UI as 'Inactive'.
*   2 — Still processing: schedule a 4-second recursive poll, mark UI as 'Processing'.
*   3 (or default) — Finished: clear local DB entry, mark UI as done, schedule a
*       4-second delayed refresh of the transcription component so the new text appears.
*
* A FAILING envelope is not a status code and never reaches that switch: when the
* response is missing, or carries `result:false` (the server's truthful shape for an
* unreachable/blocked/misconfigured transcriber, or a denied gate), the poll shows the
* server's message as an error, STOPS, and KEEPS the stored pid — the run stays
* resumable/inspectable instead of being reported as finished and forgotten.
* Gate: test/unit/tool_transcription.test.ts ('client poll honesty'), which loads THIS
* source and drives the poll against a stubbed browser world.
*
* FINISHED IS NOT SAVED (RCZ-230): the codes above are the transcriber's. The text is
* written by the server's own background job, which may refuse (the language is no
* longer empty, the grant was revoked) or end first (its deadline), so that job is asked on
* EVERY poll and its outcome is what is reported (saved_by_server_job, RDA-874).
*
* The stored handle is one row for every window of this user on the record: the window that
* sees the end removes it. Another one then asks the job it was following itself, so it is
* not left on 'Processing' (RDA-950).
*
* The poll is initiated once at call time via `check_current_server_status()`. If the
* local DB holds no entry for this process (no job was ever started or it was already
* cleaned up), the function returns immediately without touching the UI.
*
* @param {Object} options - Configuration object.
* @param {Object} options.self  - The tool_transcription instance.
* @param {Object} options.nodes - Named references to DOM nodes that must exist:
*   `nodes.status_panel`                  — the tool's one status panel,
*   `nodes.button_automatic_transcription` — the trigger button (enabled/disabled),
*   `nodes.transcriber_engine_select`     — `<select>` holding the chosen engine name.
* @returns {void}
*/
const get_server_status = function (options) {

	// options
		const self	= options.self
		const nodes	= options.nodes

	const server_process_id = get_server_process_id(self)

	// the run this window follows, as last read
	let followed = null

	// the run goes on: said, and asked again
	const keep_polling = function() {
		setTimeout(check_current_server_status, 4000)
		nodes.status_panel.progress( self.get_tool_label('processing') || 'Processing' )
		// A run found ALREADY in flight (a reload, or another window): the button
		// has to look busy even though this page never pressed it.
		set_run_button(nodes, true)
	}

	// the run is over: its handle goes, the button comes back
	const release_run = function() {
		data_manager.delete_local_db_data(
			server_process_id,
			'status'
		)
		set_run_button(nodes, false)
	}

	// what the job that SAVES says of the run: still at it, or how it ended
	const follow_save_job = async function( server_process ) {
		const outcome = await saved_by_server_job(self, server_process)
		if (outcome.running) {
			keep_polling()
			return
		}
		release_run()
		nodes.status_panel.report(server_outcome_report(self, outcome))
	}

	// another window saw the end and removed the handle
	const end_seen_elsewhere = async function() {
		if (followed.background_job_id) {
			return follow_save_job(followed)
		}
		set_run_button(nodes, false)
		nodes.status_panel.progress( self.get_tool_label('inactive') || 'Inactive' )
		await refresh_after_server_run(self, followed.lang)
	}

	// Status server cases:
	// 1 - the pid and the file do not exist and nothing can do
	// 2 - the pid is active, the process is working, try call later
	// 3 - the pid is not active but the file with the result exist, process is done so call to process the result with process_file()
	const check_current_server_status = async function(){

		const server_process = await data_manager.get_local_db_data(
			server_process_id,
			'status'
		)
		if(!server_process){
			if (followed) {
				await end_seen_elsewhere()
			}
			return null;
		}
		followed = server_process

		const pid = server_process.pid

		const response = await self.check_server_transcriber_status({
			transcriber_engine	: nodes.transcriber_engine_select.value,
			pid : pid
		})

		// outage honesty (audit 2026-07-28)
		// The transcriber is an EXTERNAL server: an unreachable host, an HTTP error,
		// a blocked (SSRF) uri, a missing config or a denied gate all come back as a
		// REFUSED envelope (`tool.dependency_unavailable`) — never as a status code.
		// Falling through to the switch below landed on 'default:', which reads
		// 'Process done' AND deletes the stored pid: the transcriptionist was told
		// that a transcription that never ran had finished, and the only handle on
		// the job was destroyed. So: report the real message, STOP polling, and KEEP
		// the pid (a reload re-polls it, so a job that IS running can be recovered).
		const status_data	= request_failed(response) ? null : response_data(response)
		const status_result	= (status_data && typeof status_data === 'object')
			? status_data
			: null
		if (!status_result) {
			const error_msg = request_failed(response)
				? error_text(response.error)
				: 'Transcriber server did not answer'
			// SEC-XSS-006: every panel field is a text node.
			nodes.status_panel.report({
				phase		: 'transcribe',
				severity	: 'error',
				message		: (self.get_tool_label('transcription_error') || 'Transcription error')
					+ ': ' + error_msg
			})
			// The button is deliberately left as it is: the job's real state is
			// UNKNOWN, so re-enabling it here would invite a duplicate submit over
			// a transcription that may still be running on the transcriber server.
			console.error('[tool_transcription] transcriber status poll failed:', response)
			return
		}

		const status = status_result.status
			? status_result.status
			: null

		// what matters is whether the text was SAVED, whatever the transcriber says
		if (server_process.background_job_id) {
			await follow_save_job(server_process)
			return
		}

		switch (status) {
			case 1:
				// any process is active, transcriber pid is obsolete, delete it
				release_run()
				// SEC-XSS-006: status labels are plain text
				nodes.status_panel.progress( self.get_tool_label('inactive') || 'Inactive' )
				break;

			case 2:
				// Processing, the transcriber server is working
				keep_polling()
				break;

			case 3:
			default:
				// finished, the transcriber pid is finished, delete it and reload the component
				release_run()
				nodes.status_panel.report({
					phase		: 'done',
					severity	: 'success',
					message		: self.get_tool_label('finished') || 'Process done'
				})

				// KEPT (not the change_value refresh workaround): this path never
				// saves from the client — the transcriber ran server-side and wrote
				// the text there, so a rebuild is the ONLY way it reaches the editor.
				// The delay covers the gap between "pid finished" and the result
				// being stored.
				setTimeout(function(){
					refresh_after_server_run(self, server_process.lang)
				}, 4000)

				break;
		}
	}

	// fire the status check
	check_current_server_status()

}//end get_server_status



/**
* SET_RUN_BUTTON
* THE state of the trigger, whole: pressed and busy, or free to press again. Its one
* writer for a server run (a second flag beside the class stayed set after the run, and
* the button looked free and did nothing: RDA-950).
* @param {object} nodes - render_automatic_transcription's
* @param {boolean} running
* @returns {void}
*/
const set_run_button = function(nodes, running) {

	const button = nodes.button_automatic_transcription
	button.classList[running ? 'add' : 'remove']('disable')
	ui.set_button_busy( button, running )
}//end set_run_button



/**
* REFRESH_AFTER_SERVER_RUN
* THE door by which work that ended in the background shows its text in the editor. A
* refresh rebuilds the editor and drops what was typed and not saved, so it is asked only
* when nothing is pending (RDA-868); and only when the editor shows the run's language —
* there is nothing of the run to show in another one. An edit is never saved from here
* either: it would go over the text just written.
* @param {object} self - tool_transcription instance
* @param {string} [lang] - the language of the run
* @returns {Promise<string>} 'refreshed' | 'failed' | 'other_language' | 'kept_edit'
*/
export const refresh_after_server_run = async function(self, lang) {

	const component = self.transcription_component
	// the server wrote the text: the page that opened this window shows it too
	broadcast_record_save('saved', component)
	if (lang && component.lang!==lang) {
		return 'other_language'
	}
	// what was typed a moment ago is not handed over yet (the editor waits for a pause)
	if (typeof component.commit_typing==='function') {
		await component.commit_typing()
	}
	if (has_pending_edit(component)) {
		return 'kept_edit'
	}

	return (await component.refresh())===false ? 'failed' : 'refreshed'
}//end refresh_after_server_run



/**
* GET_SERVER_PROCESS_ID
* The local db key of a server run on this media record. Per user: the job it names is
* answered to its owner only, and the browser may be shared.
* @param {object} self - tool_transcription instance
* @returns {string}
*/
const get_server_process_id = (self) =>
	`transcriber_process_${page_globals.user_id}_${self.media_component.section_tipo}_${self.media_component.section_id}`



/**
* SERVER_OUTCOME_REPORT
* The ended server run, as the status panel says it. An unknown outcome is said as
* such, with the server's reason: neither done nor "not saved".
* @param {object} self - tool_transcription instance
* @param {{saved:(boolean|null), kept_edit?:boolean, cause:string}} outcome - saved_by_server_job's
* @returns {object} status_panel.report options
*/
const server_outcome_report = function(self, outcome) {

	if (outcome.saved===true && outcome.kept_edit===true) {
		return {
			phase		: 'done',
			severity	: 'warning',
			message		: self.get_tool_label('server_saved_edit_kept')
				|| 'The transcription was saved, but this editor holds changes of yours that are not saved, so it still shows your text. If you save them they can replace the transcription; Time Machine keeps it.'
		}
	}
	if (outcome.saved===true) {
		return {
			phase		: 'done',
			severity	: 'success',
			message		: self.get_tool_label('finished') || 'Process done'
		}
	}
	if (outcome.saved===null) {
		return {
			phase		: 'done',
			severity	: 'warning',
			message		: outcome.cause
		}
	}

	return {
		phase		: 'done',
		severity	: 'error',
		message		: self.get_tool_label('server_result_not_saved')
			|| 'The transcriber finished, but its result was not saved. This engine only writes into an empty transcription.',
		cause		: outcome.cause
	}
}//end server_outcome_report



/**
* SAVED_BY_SERVER_JOB
* Did the server's background job write the transcription? Its own verdict. When the
* server no longer knows the job (`tool.job_not_found`: it was restarted, the job died
* with it), what the run's language holds after a fresh read — and no verdict (null)
* when the editor does not show that language. Any OTHER failed answer says nothing
* about the job: it is asked again.
* A result kept from an earlier declined browser run is retired only here, once the
* newer text IS written: before, the submit alone discarded it (RCZ-230).
* `kept_edit`: the editor holds changes not saved yet and was left as it is.
* @param {object} self - tool_transcription instance
* @param {{background_job_id:string, lang:string}} server_process - the stored submit
* @returns {Promise<{running:boolean, saved:(boolean|null), kept_edit?:boolean, cause:string}>}
*/
export const saved_by_server_job = async function(self, server_process) {

	const response	= await self.get_background_job_status(server_process.background_job_id)
	const failure	= request_failed(response) ? response.error : null
	const job		= failure ? null : (response_data(response) ?? null)
	const unknown	= failure?.code==='tool.job_not_found'
	if (job?.status==='running' || (!job && !unknown)) {
		return { running : true, saved : false, cause : '' }
	}
	const shown_now = await refresh_after_server_run(self, server_process.lang)

	let saved = job?.status==='done'
	if (unknown) {
		const shown = self.shown_transcription()
		saved = (shown_now==='refreshed' && shown.settled && shown.lang===server_process.lang)
			? self.holds_transcription()
			: null
	}
	if (saved) {
		retire_declined_run(self)
	}

	return {
		running		: false,
		saved		: saved,
		...(shown_now==='kept_edit' ? { kept_edit : true } : {}),
		cause		: saved ? '' : (failure ? error_text(failure) : (job?.error || ''))
	}
}//end saved_by_server_job



/**
* RENDER_AUTOMATIC_TRANSCRIPTION
* Build the automatic-transcription control block appended to the right column when
* a `transcriber_engine` is present in the tool's ontology config.
*
* This block contains:
*   - A trigger button that starts the transcription job.
*   - A collapsible configuration panel (gear icon) with:
*       * Engine selector (`<select>`) — choices come from `context.config.transcriber_engine.value`.
*       * Device checkbox — when checked, forces CPU/WASM mode (slower but compatible);
*         when unchecked, uses WebGPU. Checking it also locks quality to 'small' because
*         large Whisper models exceed WASM memory limits.
*       * Quality selector (`<select>`) — populated from `context.config.transcriber_quality`.
*       * Lang-info display — shows the current transcription language as "Label | tld3 | tld2"
*         and updates whenever the transcription component is re-rendered (language change).
*   - The tool's ONE status panel (render_transcription_status.js): the readiness
*     line, the transient progress line, and every warning and failure — which is
*     never hidden, by construction.
*
* Engine/quality/device selections are persisted to the local IndexedDB 'status' table so
* that the user's preferences survive page reloads.
*
* Two transcription execution paths exist (selected by `engine.type`):
*   'browser' (default) — Spawns a Web Worker running the Whisper ONNX model via
*     Transformers.js. Audio is fetched from the server as an ArrayBuffer, decoded via
*     AudioContext at 16 kHz, and sent to the worker via postMessage. Worker messages
*     (`init`, `on_chunk_start`, `callback_function`, `end`) drive the status display in
*     real time. On completion, `parse_dedalo_format()` converts segments to the Dédalo
*     HTML timecode format and `self.transcription_component.set_value()` saves the result.
*   'server' — Sends an API request to the configured back-end service and then polls for
*     completion via `get_server_status()` using the returned process pid stored in the
*     local DB.
*
* A READINESS LINE (`refresh_readiness`) states what is true BEFORE anything is
* pressed: the selected model's real state in the install's store (with its Repair /
* Download / Check remedy), whether the run will fall back to the processor because
* the browser has no usable WebGPU, and the language being transcribed. It replaced
* a blocking pre-flight question raised on every click — asked after the decision was
* made, and nagging an archivist who had deliberately chosen the CPU device.
*
* The `nodes` object is used as an internal message bus between the button handler,
* configuration inputs, and status display to avoid repeated DOM queries.
*
* (!) `lang_info` is referenced in the button click handler via closure; it is declared
* later in the same function body. This works because `const` is hoisted within the
* function scope but the click handler only runs after the full function has returned.
*
* @param {Object} options - Configuration object.
* @param {Object} options.self - The tool_transcription instance.
* @returns {HTMLElement} The automatic_transcription_container div, ready to append.
*/
export const render_automatic_transcription = function (options) {

	// options
		const self = options.self

	const transcriber_engine = (self.context.config)
		? self.context.config.transcriber_engine.value
		: false

	const transcriber_quality = (self.context.config)
		? self.context.config.transcriber_quality
		: false

	// nodes pointer
	// storage of the nodes to be used for check and change status.
		const nodes = {}

	// the engine chosen in the settings
		const selected_engine	= () => transcriber_engine
			.find(el => el.name===nodes.transcriber_engine_select.value)
		// only a browser engine uses this server's models, the device and the drafts
		const is_browser_engine	= () => (selected_engine()?.type || 'browser')==='browser'

	// container
		const automatic_transcription_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'automatic_transcription_container block_separator'
		})

	// button
		const button_automatic_transcription = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'light button_automatic_transcription',
			inner_html		: self.get_tool_label('automatic_transcription') || "Automatic transcription",
			parent			: automatic_transcription_container
		})
		//save the pointer
			nodes.button_automatic_transcription = button_automatic_transcription

	// cancel button
	// A browser transcription of a long interview runs for a long time, and until
	// now the only way out was closing the window — which threw away everything
	// recognised so far. Cancelling ASKS the worker to stop: it finishes the window
	// it is on and returns what it has, which is then saved like a normal result.
		const button_cancel_transcription = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'light button_cancel_transcription hide',
			inner_html		: self.get_tool_label('cancel') || 'Cancel',
			parent			: automatic_transcription_container
		})
		//save the pointer
			nodes.button_cancel_transcription = button_cancel_transcription

		button_cancel_transcription.addEventListener('click', function(e){
			e.stopPropagation()
			// taken at any point of the run, but it ends at its next step (the audio
			// being prepared, the window being recognised): said meanwhile
			if (self.abort_transcription()===true) {
				button_cancel_transcription.classList.add('disable')
				nodes.status_panel.progress( self.get_tool_label('cancelling') || 'Cancelling...' )
			}
		})

		const button_automatic_transcription_click_handler = async function(e){
			e.stopPropagation()

			// (No WebGPU pre-flight dialog here.) It used to be a blocking modal question
			// on EVERY click — asked after the decision was made, nagging the
			// archivist who deliberately chose the CPU device, and freezing the tab
			// until dismissed. The readiness line states the same fact permanently,
			// before anything is pressed. See refresh_readiness below.

			// RCX-037: the click decision (active, engine, the replace question)
			// is ONE tested function; the engine this run uses comes from it
			const engine = await begin_transcription_run(self, {
				active			: !button_automatic_transcription.classList.contains('disable'),
				engines			: transcriber_engine,
				engine_name		: nodes.transcriber_engine_select.value
			})
			if(!engine){
				return
			}
			// The spinner runs for the WHOLE job, which on a long interview is
			// minutes to hours. That is the honest signal: `disable` alone makes a
			// pressed button look merely dead, which is the reading that sent an
			// archivist to the console in the first place. The panel below carries
			// the detail (phase, percentage, live words); the button carries the
			// one bit of "this is still yours and still running".
			set_run_button(nodes, true)
			button_automatic_transcription.blur()

			// lang updated value form select lang selector at top
			const lang = self.transcription_component.lang

			// update the lang_info value
			// SEC-XSS-006: lang_info is plain text like "Greek | lg-ell | el"
			lang_info.textContent = get_current_lang_info(lang)

			// The catalog entry behind the selected quality, when there is one: it
			// carries the per-model quantisation the browser engine needs (the
			// wrong quantisation is what used to make the model repeat words).
			const quality_entry = (transcriber_quality && Array.isArray(transcriber_quality.value))
				? transcriber_quality.value.find(el => el.name === (nodes.transcriber_engine_quality || {}).value)
				: null

			// options to be sent to engine
			const automatic_transcription_options = {
				transcriber_engine	: engine.name,
				transcriber_quality	: nodes.transcriber_engine_quality && nodes.transcriber_engine_quality.value
					? nodes.transcriber_engine_quality.value
					: false,
				source_lang			: lang,
				device				: nodes.transcriber_device_select
					? nodes.transcriber_device_select.value
					: 'auto',
				dtype				: quality_entry ? quality_entry.dtype : undefined,
				// How the recognised segments are turned into TEXT: paragraphs and
				// timecode density. The archivist's choice, not a constant.
				format_options		: {
					tc_mode	: nodes.transcriber_tc_mode_select
						? nodes.transcriber_tc_mode_select.value
						: 'paragraph_anchors'
				},
				// Speaker detection: only when asked for AND BOTH halves are runnable.
				// `installed` is the server's "every half ready-or-unverified" answer
				// (never the old size > 0 test), so this re-check — the checkbox is
				// already disabled otherwise — cannot start a run on a truncated
				// pyannote file and die inside the ONNX runtime.
				detect_speakers		: (nodes.detect_speakers_checkbox
					&& nodes.detect_speakers_checkbox.checked
					&& nodes.diarization_info
					&& nodes.diarization_info.installed===true)
						? {
							model			: nodes.diarization_info.name,
							// voice fingerprints: same voice = same tag across
							// the whole recording (coherence on long interviews)
							embedding_model	: nodes.diarization_info.embedding_name
						  }
						: false,
				nodes 				: nodes
			}

			// process with the engine
			// Two options:
			// type = browser -> (Default) the engine will be use the default transformer process in client browser
			// type = server -> the engine will call to any API server to process the av.
			// EVERY run retires a result kept from an earlier declined one (RCY-112
			// review): the browser run in run_browser_transcription, the server run
			// once its job has SAVED (saved_by_server_job)
			switch (engine.type) {
				case 'server':
					// return a Promise to be resolved by the API response of the server
					self.automatic_transcription_server(automatic_transcription_options)
					.then((response)=>{
						// user messages. Envelope v2: a refusal carries the coded,
						// translated error; a success carries the job handle only.
						const submit_failed = request_failed(response)
						if (submit_failed) {
							ui.show_message(automatic_transcription_container, error_text(response.error), 'error')
						}

						// A REFUSED request never starts the status poll, and the poll
						// is what would otherwise give the button back — so before this,
						// a rejected server run left the trigger dead and spinning with
						// no way to try again short of reopening the tool.
						if(submit_failed){
							set_run_button(nodes, false)
						}

						if(!submit_failed){

							const pid = response_data(response)?.pid

							// derive the same stable status key used by get_server_status()
							const server_process_id = get_server_process_id(self)

							// set the server pid to the local database
							data_manager.set_local_db_data({
								id					: server_process_id,
								pid					: pid,
								background_job_id	: response.background_job_id,
								lang				: lang
							}, 'status')

							// fire the status poll (get_server_status owns check_current_server_status)
							get_server_status({
								self : self,
								nodes: nodes
							})
						}
					})
					.catch((error)=>{
						// A transport failure is the other way this promise ends, and
						// it too never reaches the poll. Give the button back and say
						// what happened, rather than spin forever.
						console.error('[tool_transcription] the transcription server request failed:', error);
						set_run_button(nodes, false)
						nodes.status_panel.fail(
							(error && error.message) ? error.message : String(error),
							{ phase: 'transcribe' }
						)
					})
					break;

				case 'browser':
				default: {
					// the job is cancellable from here on
					button_cancel_transcription.classList.remove('hide')
					button_cancel_transcription.classList.remove('disable')

					// RCX-037: run_browser_transcription locks the selector for the
					// whole run (released when it settles, rejection included) and
					// saves into the language transcribed — `lang`, fixed above.
					// The persons feed is captured BEFORE the save (its refresh
					// rebuilds the component and its data is briefly empty).
					let persons_snapshot = []
					run_browser_transcription(self, automatic_transcription_options, lang, function(response){
						if(SHOW_DEBUG){
							console.log('----> automatic_transcription response', response);
						}
						// SEC-031: every panel field is a text node.
						// Retire the percentage line, but NOT the run's warnings: a
						// run that fell back to the CPU or lost speaker detection
						// must still say so next to "completed" (which is why this
						// is progress('') and not clear()).
						// "Completed" waits for the save (report_saved_run): said here it
						// stayed in green over a refused one (RDA-1019)
						nodes.status_panel.progress(
							self.get_tool_label('saving_transcription') || 'Saving the transcription...'
						)
						persons_snapshot = (self.transcription_component
							&& self.transcription_component.data
							&& Array.isArray(self.transcription_component.data.tags_persons))
								? self.transcription_component.data.tags_persons
								: []
					})
					.then(({ html, saved })=>{

						button_cancel_transcription.classList.add('hide')
						set_run_button(nodes, false)

						// A failed or cancelled-to-nothing run already reported itself
						// in the status area; there is no value to write.
						if (saved===null) {
							return
						}
						// Persist as THE transcription: item id 1 of the run's lang,
						// replaced — never appended (see save_transcription). The save
						// carries `refresh: true`; nothing extra is refreshed here.
						const save_promise = report_saved_run(self, nodes.status_panel, saved)

						// Speaker detection saved PLACEHOLDER tags (P1, P2 … empty
						// data payloads)? Offer the identity binding right away —
						// non-blocking: the text is already saved, and closing the
						// dialog just leaves the placeholders for later
						// ("Assign speakers" reopens it any time). Only over a SAVED
						// result: the binding writes `html` — offered after a failed
						// or declined save, Apply would write the unsaved run after all.
						if (/\[person-[a-z]-[0-9]+-[^-]{0,22}?-data::data\]/.test(html)) {
							save_promise.then(function(written){
								if (written!==true) {
									return
								}
								// pass the saved html AND the persons snapshot: the
								// component refresh has now run, and reading either
								// from the instance here would race it
								self.assign_speakers({ value: html, persons: persons_snapshot, lang: lang })
							})
						}
					})
					.catch((error)=>{
						// the run itself rejected (the selector is already released):
						// give the trigger back and say what happened
						console.error('[tool_transcription] the browser transcription failed:', error);
						button_cancel_transcription.classList.add('hide')
						set_run_button(nodes, false)
						nodes.status_panel.fail(
							(error && error.message) ? error.message : String(error),
							{ phase: 'transcribe' }
						)
					})
					break;
				}
			}
		}
		button_automatic_transcription.addEventListener('click', button_automatic_transcription_click_handler)

	// configuration
	// open/close the configuration options
		const show_configuration = ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'icon gear',
			parent			: automatic_transcription_container
		})
		const show_configuration_click_handler = async function (e) {
			if(configuration_container.classList.contains('hide')){
				configuration_container.classList.remove('hide')
				show_configuration.classList.add('open')
			}else{
				configuration_container.classList.add('hide')
				show_configuration.classList.remove('open')
			}
		}
		show_configuration.addEventListener('click', show_configuration_click_handler)

		// configuration options
		const configuration_container = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'configuration_container hide unselectable',
			parent 			: automatic_transcription_container
		})

		// select engine
			// label
				const engine_label = ui.create_dom_element({
					element_type	: 'span',
					text_content	: self.get_tool_label('engine') || 'Engine',
					class_name 		: 'engine_label',
					parent 			: configuration_container
				})

				const transcriber_engine_select = ui.create_dom_element({
					element_type	: 'select',
					parent 			: engine_label
				})
			//save the pointer
				nodes.transcriber_engine_select = transcriber_engine_select
			//options
				for (let i = 0; i < transcriber_engine.length; i++) {

					const engine = transcriber_engine[i]

					const option = ui.create_dom_element({
						element_type	: 'option',
						value			: engine.name,
						text_content	: engine.label,
						parent			: transcriber_engine_select
					})
					// Pre-select the engine that was last used (persisted as self.target_transcriber
					// from the local DB during tool init)
					if (self.target_transcriber===engine.name) {
						option.selected = true
					}
				}
				// local_db
				// Persist the selected engine name so the next session starts with the same choice
					const engine_id = 'transcriber_engine_select'
					transcriber_engine_select.addEventListener('change', function(){
						data_manager.set_local_db_data({
							id		: engine_id,
							value	: transcriber_engine_select.value
						}, 'status')
						nodes.apply_engine_models?.()
					})

					data_manager.get_local_db_data(
						engine_id,
						'status'
					).then(function( quality_saved ){
						if(quality_saved){
							transcriber_engine_select.value = quality_saved.value
							nodes.apply_engine_models?.()
							refresh_readiness()
						}
					})

		// device used for inference
		// 'auto' (default) lets the worker detect WebGPU and fall back to WASM by
		// itself. It used to be a checkbox the user had to understand: leaving it
		// unchecked on a machine without WebGPU meant a failed run rather than a
		// slower one, and the fallback is now automatic in both directions.
				const device_container = ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'device_container',
					parent 			: configuration_container
				})

				const device_label = ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'device_label',
					inner_html		: self.get_tool_label('device') || 'Device',
					parent			: device_container
				})

				const transcriber_device_select = ui.create_dom_element({
					element_type	: 'select',
					parent			: device_label
				})
				//save the pointer
				nodes.transcriber_device_select = transcriber_device_select

				const device_options = [
					{ value: 'auto',	label: self.get_tool_label('device_auto') || 'Automatic' },
					{ value: 'webgpu',	label: self.get_tool_label('device_gpu') || 'GPU (faster)' },
					{ value: 'wasm',	label: self.get_tool_label('cpu_device') || 'More compatible, slower.' }
				]
				for (let i = 0; i < device_options.length; i++) {
					ui.create_dom_element({
						element_type	: 'option',
						value			: device_options[i].value,
						inner_html		: device_options[i].label,
						parent			: transcriber_device_select
					})
				}

				/**
				* APPLY_DEVICE_LIMITS
				* CPU/WASM cannot hold the large models — their weights exceed what a
				* WASM heap can address — so choosing it restricts the quality list to
				* the models that actually run there. The catalog says which those are
				* (`requires`); before the catalog existed this was hardcoded to the
				* one model literally labelled 'small'.
				*/
				const apply_device_limits = function() {

					const quality_select = nodes.transcriber_engine_quality
					if (!quality_select || !transcriber_quality || !Array.isArray(transcriber_quality.value)) {
						return
					}

					const wasm_only	= transcriber_device_select.value==='wasm'
					const entries	= transcriber_quality.value

					let selectable = null
					for (let i = 0; i < quality_select.options.length; i++) {
						const option	= quality_select.options[i]
						const entry		= entries.find(el => el.name===option.value)
						// A model is unavailable on CPU when the catalog says it needs a
						// GPU. Entries with no `requires` are assumed to run anywhere.
						const blocked	= wasm_only && entry!==undefined && entry.requires==='webgpu'
						option.disabled	= blocked
						if (!blocked && selectable===null) {
							selectable = option.value
						}
					}

					if (wasm_only) {
						quality_select.classList.add('lock')
						const current = entries.find(el => el.name===quality_select.value)
						if (current!==undefined && current.requires==='webgpu' && selectable!==null) {
							quality_select.value = selectable
						}
					} else {
						quality_select.classList.remove('lock')
					}
				}

				//save the pointer: the panel's "run on the processor instead" remedy
				//switches the device and must re-apply the same restrictions
					nodes.apply_device_limits = apply_device_limits

				// local_db
					const device_id = 'transcriber_device_select'
					transcriber_device_select.addEventListener('change', function(){
						data_manager.set_local_db_data({
							id		: device_id,
							value	: transcriber_device_select.value
						}, 'status')
						apply_device_limits()
					})

					data_manager.get_local_db_data(
						device_id,
						'status'
					).then(function( device_saved ){
						if(device_saved && device_saved.value){
							transcriber_device_select.value = device_saved.value
						}
						apply_device_limits()
					})

		// paragraph structure of the resulting text
		// A recogniser emits subtitle-sized segments; an interview transcript needs
		// paragraphs. This is where the archivist says how much timecode detail to
		// keep — and 'anchors' is the default because the subtitle builder derives
		// its cue times by interpolating between marks, so paragraph-only marks
		// would read well and drift the .vtt.
				const tc_mode_label = ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'tc_mode_label',
					inner_html		: self.get_tool_label('paragraphs') || 'Paragraphs',
					parent			: configuration_container
				})

				const transcriber_tc_mode_select = ui.create_dom_element({
					element_type	: 'select',
					parent			: tc_mode_label
				})
				//save the pointer
				nodes.transcriber_tc_mode_select = transcriber_tc_mode_select

				const tc_mode_options = [
					{
						value : 'paragraph_anchors',
						label : self.get_tool_label('tc_mode_paragraph_anchors') || 'Paragraphs with time marks'
					},
					{
						value : 'paragraph',
						label : self.get_tool_label('tc_mode_paragraph') || 'Paragraphs, one mark each'
					},
					{
						value : 'segment',
						label : self.get_tool_label('tc_mode_segment') || 'One mark per phrase'
					}
				]
				for (let i = 0; i < tc_mode_options.length; i++) {
					ui.create_dom_element({
						element_type	: 'option',
						value			: tc_mode_options[i].value,
						inner_html		: tc_mode_options[i].label,
						parent			: transcriber_tc_mode_select
					})
				}

				// Rebuild the paragraphs of the transcription that is ALREADY there.
				// Transcripts made before the grouper existed are one paragraph per
				// recogniser segment; this re-groups them under the current rules
				// without re-recognising a single word.
					const button_regroup_paragraphs = ui.create_dom_element({
						element_type	: 'button',
						class_name		: 'light button_regroup_paragraphs',
						inner_html		: self.get_tool_label('regroup_paragraphs') || 'Rebuild paragraphs',
						parent			: configuration_container
					})
					button_regroup_paragraphs.addEventListener('click', function(e){
						e.stopPropagation()
						const done = self.regroup_paragraphs({
							format_options : {
								tc_mode : transcriber_tc_mode_select.value
							}
						})
						if (!done) {
							ui.show_message(
								automatic_transcription_container,
								self.get_tool_label('empty_transcription') || 'There is no transcription to rebuild',
								'error'
							)
						}
					})

				// local_db
					const tc_mode_id = 'transcriber_tc_mode_select'
					transcriber_tc_mode_select.addEventListener('change', function(){
						data_manager.set_local_db_data({
							id		: tc_mode_id,
							value	: transcriber_tc_mode_select.value
						}, 'status')
					})

					data_manager.get_local_db_data(
						tc_mode_id,
						'status'
					).then(function( tc_mode_saved ){
						if(tc_mode_saved && tc_mode_saved.value){
							transcriber_tc_mode_select.value = tc_mode_saved.value
						}
					})

		// select quality of transcriber
			if(transcriber_quality){
				// label
				const quality_label = ui.create_dom_element({
					element_type	: 'span',
					class_name 		: 'quality_label',
					inner_html		: self.get_tool_label('quality') || 'Quality',
					parent 			: configuration_container
				})

				const transcriber_engine_quality = ui.create_dom_element({
					element_type	: 'select',
					parent 			: quality_label
				})
				//save the pointer
					nodes.transcriber_engine_quality = transcriber_engine_quality

				/**
				* APPLY_INSTALLED_MODELS
				* Say, in the picker itself, what state each model is really in — and
				* offer the remedy that state actually needs.
				*
				* A model the archivist can pick but nobody downloaded fails deep inside
				* the ONNX runtime with "Could not locate file: …/config.json" — after
				* the audio has been prepared, and with a message that helps no one. The
				* store is the authority on what can actually run, so the picker asks it.
				*
				* IT USED TO ASK THE WRONG QUESTION. The option text and the button were
				* driven by membership of `installed`, which is ready-or-unverified — so
				* a DAMAGED model read "(not installed)" beside a readiness line saying
				* "damaged", and was offered a Download the server answers with
				* "OK. Model already installed". The client then polled for thirty
				* minutes for a model that was never going to appear. Both now read
				* MODEL_STATES, the same table the readiness line and the run's refusal
				* read, so the three cannot disagree again.
				*
				* Unusable models stay SELECTABLE on purpose: selecting one is how an
				* administrator reaches the remedy button below (and how anyone else
				* discovers which models exist and asks for them). The transcription run
				* itself still refuses an unusable model up front.
				*/
				// The LAST answer the server gave, kept whole: which fields it
				// answered is as much a part of it as their values (an absent field
				// means "cannot tell" — see server_answered).
				let last_sources = null
				let model_entries = []

				// The model asked for (saved, or picked), kept while the chosen engine
				// does not list it: going back to that engine finds it again.
				let wanted_model = null

				/**
				* APPLY_ENGINE_MODELS
				* List the models the chosen engine can be given, and no others.
				*/
				const apply_engine_models = function() {

					const listed	= models_of_engine( transcriber_quality.value, selected_engine() )
					const chosen	= listed.find(el => el.name===wanted_model)
						|| listed.find(el => el.label===transcriber_quality.default)
						|| listed[0]

					transcriber_engine_quality.replaceChildren()
					for (const quality of listed) {
						const option = ui.create_dom_element({
							element_type	: 'option',
							value			: quality.name,
							text_content	: self.get_tool_label(quality.label) || quality.label,
							parent			: transcriber_engine_quality
						})
						// The option's OWN words, kept apart from the state suffix: a
						// suffix appended to a suffix is how "medium — damaged" became
						// "medium — damaged — not installed" on the second refresh.
						option.dataset.base_text = option.text
					}
					transcriber_engine_quality.value = chosen ? chosen.name : ''

					nodes.apply_device_limits()
					apply_installed_models()
				}
				nodes.apply_engine_models = apply_engine_models

				/** The suffix a state adds to an option's own label; '' when it runs. */
				const state_suffix = function( state ) {
					const info = state ? MODEL_STATES[state] : null
					if (info && info.usable) {
						return ''
					}
					// An unknown state (a server one version ahead) is shown VERBATIM
					// rather than dropped: silence is the failure class this work removes.
					const text = info
						? (self.get_tool_label(info.state_key) || state)
						: (state || self.get_tool_label('not_installed') || 'not installed')
					return ` — ${text}`
				}

				const apply_installed_models = function( installed, models ) {

					if (Array.isArray(installed)) {
						last_sources = { installed : installed }
					}
					if (Array.isArray(models)) {
						model_entries = models
					}

					// The store answers for the models of a browser engine alone.
					const in_store = is_browser_engine()
					for (let i = 0; in_store && i < transcriber_engine_quality.options.length; i++) {
						const option	= transcriber_engine_quality.options[i]
						const base		= option.dataset.base_text || option.text
						// The state the SERVER reports; `installed` is the fallback for a
						// server too old to send one (it can still say usable / not).
						const state		= model_state_of( model_entries, option.value )
						const suffix	= state
							? state_suffix( state )
							: (installed_answer( last_sources, option.value )==='no'
								? state_suffix( null )
								: '')
						option.text = `${base}${suffix}`
					}

					update_model_action_button()
				}
				// The status panel is created OUTSIDE this block (the quality picker
				// is optional; the panel is not), so its remedy buttons reach the
				// download affordance through the nodes bus and never through a
				// closure identifier that may not exist — a ReferenceError here
				// blanks the whole tool, which is the failure class this panel exists
				// to end.
				nodes.apply_installed_models = apply_installed_models

				/**
				* UPDATE_MODEL_ACTION_BUTTON
				* Offer the SELECTED model's own remedy: Download when it is missing,
				* Repair when it is on disk and broken, nothing when it runs — and, for a
				* global administrator, the check of files nobody has checked yet.
				*
				* One button, whose key comes from MODEL_STATES — because the state is
				* what decides which remedy exists, and a Download offered for a damaged
				* model is a dead end the server refuses.
				*
				* The server gates every action (global admin only). Download and Repair are
				* shown to everyone: a non-admin who clicks gets the refusal that tells them
				* who to ask. The check is not: that model runs, so there is nothing to ask.
				*/
				const update_model_action_button = function() {

					const selected	= transcriber_engine_quality.value
					const state		= model_state_of( model_entries, selected )
					const info		= state ? MODEL_STATES[state] : null

					// No state yet (or a state we cannot read): fall back to the coarse
					// `installed` answer, which can still tell missing from usable.
					const remedy = info
						? info.action_key
						: (installed_answer( last_sources, selected )==='no'
							? 'action_download_model'
							: null)
					const action_key = is_browser_engine() ? remedy : null

					const offered = action_key==='action_verify_model'
						? page_globals.is_global_admin===true
						: action_key!==null
					button_model_action.classList.toggle('hide', !offered)
					button_model_action.classList.remove('disable')
					if (offered) {
						button_model_action.textContent	= action_label( self, action_key )
						button_model_action.dataset.action_key = action_key
					}
				}
				// On the bus because the picker is OPTIONAL: everything outside this
				// block reaches it through `nodes` or not at all (a ReferenceError on
				// a closure identifier that may not exist blanks the whole tool).
				nodes.update_model_action_button = update_model_action_button

				// Ask the server which models are usable, once, while the rest renders.
				self.get_model_sources().then(function(response){
					const sources_data = response_data(response)
					if (sources_data) {
						apply_installed_models( sources_data.installed, sources_data.models )
					}
				})

				// local_db
					const quality_id = 'transcriber_engine_quality'

					transcriber_engine_quality.addEventListener('change', function(){
						wanted_model = transcriber_engine_quality.value
						data_manager.set_local_db_data({
							id		: quality_id,
							value	: transcriber_engine_quality.value
						}, 'status')
						update_model_action_button()
					})

			// The SELECTED model's remedy, from the UI: Download when it is missing,
			// Repair when it is on disk and broken (update_model_action_button decides
			// which, from the state — a Download offered for a damaged model is a dead
			// end the server refuses). The server gates both (global admin + catalog
			// names only) and runs them as background jobs; the work of starting one
			// and watching it live in ONE place (run_model_remedy) so the panel's own
			// remedy buttons and this one cannot drift apart.
				const button_model_action = ui.create_dom_element({
					element_type	: 'button',
					class_name		: 'light button_download_model hide',
					inner_html		: self.get_tool_label('download_model') || 'Download model',
					parent			: quality_label
				})
				//save the pointer (see nodes.apply_installed_models above)
					nodes.button_model_action = button_model_action
				button_model_action.addEventListener('click', function(e){
					e.stopPropagation()
					const action_key = button_model_action.dataset.action_key || 'action_download_model'
					button_model_action.classList.add('disable')
					run_model_remedy( action_key, transcriber_engine_quality.value )
				})
				apply_engine_models()

					data_manager.get_local_db_data(
						quality_id,
						'status'
					).then(async function( quality_saved ){
						// A SAVED choice may be a model of another engine, one the current
						// device cannot run, or one that is no longer installed.
						if(quality_saved && quality_saved.value){
							wanted_model = quality_saved.value
						}
						apply_engine_models()
						const sources		= await self.get_model_sources()
						const sources_data	= response_data(sources)
						if (sources_data) {
							apply_installed_models( sources_data.installed, sources_data.models )
						}
						// The saved choice landed AFTER the first readiness line was
						// computed, and setting `.value` fires no 'change' event: the
						// line would stand describing a model the archivist did not
						// pick. This is the third and last event wired to it.
						refresh_readiness()
					})
			}//end if(transcriber_quality)

		// speaker detection (diarization)
		// A separate model slot (never part of the ASR quality picker), and a PAIR:
		// the pyannote segmentation model detects WHO speaks WHEN, the embedding
		// model keeps the SAME voice on the SAME id across the whole recording.
		//
		// THE CHECKBOX USED TO BE GATED ON A LIE. Its `installed` boolean was the
		// server's old `size > 0` test — the very test this work exists to retire —
		// so a truncated pyannote file enabled speaker detection and the worker died
		// with the "ERROR_CODE: 7 … protobuf parsing failed" the ASR path no longer
		// produces. It is now gated on the same runnable rule as everything else
		// (MODEL_STATES.usable), for BOTH halves, and each half's own state is stated
		// in the readiness panel with the same labels used everywhere.
			const speakers_label = ui.create_dom_element({
				element_type	: 'label',
				class_name 		: 'speakers_label hide',
				inner_html		: self.get_tool_label('detect_speakers') || 'Detect speakers',
				parent 			: configuration_container
			})
			const detect_speakers_checkbox = ui.create_dom_element({
				element_type	: 'input',
				type			: 'checkbox',
				parent			: speakers_label
			})
			nodes.detect_speakers_checkbox = detect_speakers_checkbox

			const button_download_speaker_model = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'light button_download_speaker_model hide',
				inner_html		: self.get_tool_label('download_speaker_model') || 'Download speaker model',
				parent			: speakers_label
			})
			// the halves nobody has checked yet, for a global administrator (the server's rule)
			const button_verify_speaker_model = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'light button_verify_speaker_model hide',
				text_content	: action_label( self, 'action_verify_model' ),
				parent			: speakers_label
			})
			const unverified_speaker_models = () => speaker_parts( nodes.diarization_info )
				.filter(part => part.state==='unverified' && part.name)
				.map(part => part.name)
			button_verify_speaker_model.addEventListener('click', function(e){
				e.stopPropagation()
				button_verify_speaker_model.classList.add('disable')
				for (const model of unverified_speaker_models()) {
					run_model_remedy( 'action_verify_model', model )
				}
			})

			// The server's answer (get_model_sources → result.diarization) drives
			// the whole block; kept on `nodes` so the run handler reads ONE truth.
			nodes.diarization_info = null
			const detect_speakers_id = 'transcriber_detect_speakers'

			/**
			* SPEAKER_PARTS
			* The halves of speaker detection, each with its OWN name and state. A
			* server too old to send `models` still yields one entry built from the
			* fields it does send, so this never returns an empty pair for a declared
			* model.
			*/
			const speaker_parts = function( diarization ) {

				if (!diarization || !diarization.name) {
					return []
				}
				if (Array.isArray(diarization.models) && diarization.models.length>0) {
					return diarization.models
				}
				return [{
					role	: 'segmentation',
					name	: diarization.name,
					label	: diarization.label,
					state	: diarization.installed===true ? 'unverified' : 'missing'
				}]
			}

			/** True when EVERY half is runnable — the one rule, from MODEL_STATES. */
			const speakers_runnable = function( diarization ) {

				const parts = speaker_parts( diarization )
				if (parts.length<1) {
					return false
				}


				return parts.every(function(part){
					const info = part.state ? MODEL_STATES[part.state] : null
					return info ? info.usable===true : false
				})
			}

			const apply_diarization = function( diarization ) {
				if (diarization===undefined) {
					return // an older server: leave the block hidden
				}
				nodes.diarization_info = diarization
				if (!diarization || !diarization.name) {
					speakers_label.classList.add('hide')
					return
				}
				speakers_label.classList.remove('hide')

				const parts		= speaker_parts( diarization )
				const runnable	= speakers_runnable( diarization )
				detect_speakers_checkbox.disabled = !runnable
				// A Download only helps a half that is genuinely ABSENT; a damaged or
				// truncated one needs the Repair the readiness line offers, aimed at
				// the half that is actually broken.
				const any_missing = parts.some(part => part.state==='missing')
				button_download_speaker_model.classList.toggle('hide', !any_missing)
				button_verify_speaker_model.classList.remove('disable')
				button_verify_speaker_model.classList.toggle(
					'hide',
					page_globals.is_global_admin!==true || unverified_speaker_models().length===0
				)

				if (!runnable) {
					detect_speakers_checkbox.checked = false
					const worst = parts.find(function(part){
						const info = part.state ? MODEL_STATES[part.state] : null
						return !info || info.usable!==true
					})
					const info			= worst && worst.state ? MODEL_STATES[worst.state] : null
					const state_text	= info
						? (self.get_tool_label(info.state_key) || worst.state)
						: ((worst && worst.state) || self.get_tool_label('not_installed') || 'not installed')
					speakers_label.title = `${(worst && (worst.label || worst.name)) || diarization.name} — ${state_text}`
				} else {
					speakers_label.title = diarization.label || diarization.name
					// Saved preference; DEFAULT ON — detection is the reason the
					// model was installed, and the mapping dialog can always skip.
					data_manager.get_local_db_data( detect_speakers_id, 'status' ).then(function(saved){
						detect_speakers_checkbox.checked = saved && typeof saved.value==='boolean'
							? saved.value
							: true
					})
				}
			}
			nodes.apply_diarization = apply_diarization
			detect_speakers_checkbox.addEventListener('change', function(){
				data_manager.set_local_db_data({
					id		: detect_speakers_id,
					value	: detect_speakers_checkbox.checked
				}, 'status')
			})

			button_download_speaker_model.addEventListener('click', function(e){
				e.stopPropagation()
				const diarization = nodes.diarization_info
				if (!diarization || !diarization.name) {
					return
				}
				button_download_speaker_model.classList.add('disable')
				// Only the halves that are actually MISSING: the server refuses a
				// download for one that is present-but-broken, and re-downloading a
				// working one would be a needless gigabyte over the LAN.
				const wanted = speaker_parts( diarization )
					.filter(part => part.state==='missing' && part.name)
					.map(part => part.name)
				if (wanted.length<1) {
					button_download_speaker_model.classList.remove('disable')
					return
				}
				download_speaker_models(self, wanted, {
					status_panel	: nodes.status_panel,
					watch			: watch_model_job
				}).then(function(){
					button_download_speaker_model.classList.remove('disable')
				})
			})

			// Ask once for the block's own state (the quality block's calls also
			// re-apply it when they land — see apply_installed_models' callers).
			self.get_model_sources().then(function(response){
				const sources_data = response_data(response)
				if (sources_data) {
					apply_diarization( sources_data.diarization )
				}
			})

		// lang info. Display target lang info as 'Greek | lg-ell | el'
			const lang_info = ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'lang_info',
				parent			: configuration_container
			})
			// first value
			lang_info.textContent = get_current_lang_info(self.transcription_component.lang)
			// event component_text_area render on refresh (fired on change lang selector value)
			const update_lang_info = () => {
				lang_info.textContent = get_current_lang_info(self.transcription_component.lang)
			}
			event_manager.subscribe(`render_${self.transcription_component.id}`, update_lang_info);

	/**
	* RUN_MODEL_REMEDY
	* Start ONE remedy, for ONE named model, and watch it to a verdict.
	*
	* THE MODEL IS AN ARGUMENT, not an assumption. Every remedy used to act on the
	* SELECTED ASR quality model, whatever it was offered for: a Repair offered
	* because the SPEAKER model was damaged repaired a different model that was
	* never broken, and then reported success. `model` is the model the remedy was
	* offered FOR; only when a remedy is not about a particular model at all does
	* it fall back to the picker's current value.
	*
	* @param {string} action_key - an action key from MODEL_STATES / classify_failure
	* @param {string} [model] - the model the remedy is for
	*/
	const run_model_remedy = function( action_key, model ) {

		const target = model || (nodes.transcriber_engine_quality
			? nodes.transcriber_engine_quality.value
			: null)

		switch (action_key) {

			case 'action_repair_model':
				if (!target) break;
				self.repair_model( target ).then(function(response){
					if (!response || request_failed(response)) {
						status_panel.report({
							phase		: 'model',
							severity	: 'error',
							message		: (response && request_failed(response) ? error_text(response.error) : '')
								|| self.get_tool_label('repair_failed')
								|| 'The model could not be repaired',
							detail		: `model: ${target}`
						})
						refresh_readiness()
						return
					}
					status_panel.progress(
						self.get_tool_label('downloading_model')
						|| 'Downloading the model… this can take several minutes.'
					)
					watch_model_job( target, response )
				})
				break;

			case 'action_download_model':
				if (!target) break;
				self.download_model( target ).then(function(response){
					if (!response || request_failed(response)) {
						status_panel.report({
							phase		: 'model',
							severity	: 'error',
							message		: (response && request_failed(response) ? error_text(response.error) : '')
								|| self.get_tool_label('download_failed')
								|| 'The model could not be downloaded',
							detail		: `model: ${target}`
						})
						refresh_readiness()
						return
					}
					// SEC-031: i18n label, plain text only.
					status_panel.progress(
						self.get_tool_label('downloading_model')
						|| 'Downloading the model… this can take several minutes.'
					)
					watch_model_job( target, response )
				})
				break;

			case 'action_verify_model':
				if (!target) break;
				self.verify_model( target ).then(function(response){
					if (!response || request_failed(response)) {
						status_panel.report({
							phase		: 'model',
							severity	: 'error',
							message		: (response && request_failed(response) ? error_text(response.error) : '')
								|| self.get_tool_label('verify_failed')
								|| 'The model could not be verified',
							detail		: `model: ${target}`
						})
					}else{
						const found		= response_data(response)
						const outcome	= verify_outcome( found )
						status_panel.report({
							phase		: 'model',
							severity	: outcome.severity,
							message		: self.get_tool_label(outcome.message_key) || outcome.message,
							action_key	: outcome.action_key,
							action		: outcome.action_key ? action_label( self, outcome.action_key ) : '',
							action_model: target,
							detail		: [`model: ${target}`, ...outcome.files, found?.note].filter(Boolean).join('\n')
						})
					}
					// every place that shows a state, buttons included
					self.get_model_sources().then(answer => settle_model_state( response_data(answer) ))
				})
				break;

			case 'action_retry_cpu':
				if (nodes.transcriber_device_select) {
					nodes.transcriber_device_select.value = 'wasm'
					if (nodes.apply_device_limits) {
						nodes.apply_device_limits()
					}
					refresh_readiness()
				}
				button_automatic_transcription.click()
				break;

			case 'action_retry':
				button_automatic_transcription.click()
				break;

			// A browser run the archivist declined to write over their edits
			// (RCY-112): its result was kept, and is written now — after the
			// replace question is asked again (the text may have moved since).
			case 'action_apply_run_result':
				apply_declined_run(self).then(function(written){
					if (written===true) {
						status_panel.report({
							phase		: 'done',
							severity	: 'success',
							message		: self.get_tool_label('transcription_completed')
								|| 'Transcription completed.'
						})
					}
				})
				break;

			// An interrupted run, carried on. The trigger ALREADY resumes — the
			// run reads this model's saved slot on its way in — so this is the
			// same press, offered where the fact is stated instead of left for
			// the archivist to guess at.
			case 'action_resume':
				button_automatic_transcription.click()
				break;

			// Go back to the model that holds the interrupted work. Only the
			// picker moves: the run is NOT started here, because resuming an hour
			// of transcription is a decision, and the readiness line re-reads
			// itself on `change` and will now offer the resume proper.
			case 'action_use_saved_model':
				if (target && nodes.transcriber_engine_quality) {
					nodes.transcriber_engine_quality.value = target
					// `.value =` fires no 'change' event, so neither the saved
					// preference nor the readiness line would follow the move.
					nodes.transcriber_engine_quality.dispatchEvent(
						new Event('change', { bubbles: true })
					)
				}
				break;
		}
	}

	// status
	// The ONE voice of the engine (see render_transcription_status.js). It replaces
	// a one-line, overflow-hidden div that the error writer left carrying its `hide`
	// class: every failure raised before the run started was invisible by
	// construction, and the archivist saw a button that stopped responding.
		const status_panel = create_status_panel({
			self		: self,
			on_action	: function( action_key, action_model ) {
				run_model_remedy( action_key, action_model )
			}
		})
		automatic_transcription_container.appendChild( status_panel.node )
		//save the pointer
			nodes.status_panel = status_panel
		// and publish it on the instance: the subtitles builder and the speaker
		// assignment live outside this block and must reach the same panel
		// (see tool_report).
			self.status_panel = status_panel

		/**
		* DEVICE_CAPABILITY
		* Probe the browser's WebGPU support ONCE per tool window.
		*
		* ua.check_transformers_webgpu runs a million-iteration benchmark and creates
		* and destroys a GPU adapter and device. As a per-click pre-flight that was
		* paid once; the readiness line is recomputed on every model/device change,
		* and re-paying it there would jank the main thread of exactly the weak
		* machines the warning is written for. The answer cannot change while the
		* page is open, so the PROMISE is memoized (concurrent callers share one
		* probe, not two).
		*/
		let capability_probe = null
		const device_capability = function() {
			if (capability_probe===null) {
				// An unanswerable probe is not a verdict: say nothing rather than
				// warn about a GPU we could not ask about (and never let it reject
				// the readiness line, which would leave the block silent again).
				capability_probe = ua.check_transformers_webgpu().catch(function(){
					return { overall : true }
				})
			}
			return capability_probe
		}


	/**
	* REFRESH_READINESS
	* What is true BEFORE the button is pressed.
	*
	* The tool used to say nothing until something failed — and then say it in the
	* console. This states the model's real state, the device that will actually be
	* used and the language being transcribed, standing, from the moment the block
	* renders.
	*
	* It costs one get_model_sources request, so it is wired ONLY to the events that
	* can change its answer: the engine, model and device pickers, the language
	* picker (the language line, and the interrupted run is per language —
	* RCY-303), and the completion of a download/repair/verification.
	*
	* What each model state MEANS is not decided here: MODEL_STATES is the one table,
	* shared with the run's own refusal (transcription_report.js). The two used to
	* disagree, and the refusal was the one that lied.
	*/
		const refresh_readiness = async function() {

			const lines		= []
			const sources	= await self.get_model_sources()
			const result	= response_data(sources) || null
			const language_line = () => ({
				severity	: 'info',
				text		: `${self.get_tool_label('readiness_language') || 'Language'}: ${get_lang_label(self.transcription_component.lang)}`,
				title		: get_current_lang_info(self.transcription_component.lang)
			})

			// A server engine has its own models: this server's store, the device and
			// the drafts of a browser run say nothing about it.
			if (!is_browser_engine()) {
				if (nodes.transcriber_engine_quality?.options.length===0) {
					lines.push({
						severity	: 'error',
						text		: self.get_tool_label('no_model_for_engine')
							|| 'This engine has no models in the tool configuration. An administrator adds them.'
					})
				}
				lines.push( language_line() )
				status_panel.readiness( lines )
				return
			}

			// ABSENT IS NOT EMPTY. A server that could not read its catalog omits
			// `models` entirely; an empty array would be the real answer "nothing is
			// installed". Absent means only that this server cannot tell — and a
			// blank line where a verdict belongs is the silence this panel exists to
			// end, so the unknown is STATED.
			const models_known	= server_answered( result, 'models' ) && Array.isArray(result.models)
			const models	= models_known ? result.models : []
			const selected	= nodes.transcriber_engine_quality
				? nodes.transcriber_engine_quality.value
				: null
			const model_state	= model_state_of( models, selected )
			const state_info	= model_state ? (MODEL_STATES[model_state] || null) : null

			/**
			* THE MODEL LINE'S SUBJECT, in the picker's own words.
			*
			* "Model: unverified" named no model. The tool offers several and the
			* archivist chose one of them a moment ago, so a state with no subject
			* is a fact they cannot act on — and the remedy button beside it acts on
			* a model the line never identified. The words come from the SELECTED
			* OPTION (its `base_text`, the option's own label without the state
			* suffix the picker appends), so the line and the picker cannot drift
			* into two names for one thing.
			*
			* Shape: `Model — Small: installed, not verified`, which is the idiom the
			* speaker-detection lines below already use (`what — which: state`).
			*/
			// ONE model, in the picker's words. Any model, not only the selected
			// one: the interrupted-run line below names a model the archivist is
			// NOT on, and it has to name it the way the picker does or they cannot
			// find it.
			const model_label_of = function( model ) {
				const select = nodes.transcriber_engine_quality
				const option = select
					? [...select.options].find( item => item.value===model )
					: null


				return option
					? (option.dataset.base_text || option.text || model || '')
					: (model || '')
			}

			const model_words = function() {
				const subject	= model_label_of( selected )
				const label		= self.get_tool_label('readiness_model') || 'Model'


				return subject!=='' ? `${label} — ${subject}` : label
			}

			if (!models_known) {
				lines.push({
					severity	: 'warning',
					text		: `${model_words()}: ${self.get_tool_label('state_unknown') || 'could not be checked on this server — the model catalog could not be read'}`,
					title		: selected || ''
				})
			} else if (state_info) {
				// An UNVERIFIED model is not a fault: it is the normal state of every
				// store seeded before the verification existed. Only incomplete,
				// damaged and missing are refusals (MODEL_STATES.usable).
				const state_label = self.get_tool_label( state_info.state_key ) || model_state
				lines.push({
					severity		: state_info.usable ? 'info' : 'error',
					text			: `${model_words()}: ${state_label}`,
					// the exact catalog id, for whoever has to act on it
					title			: selected || '',
					// A remedy is offered only for a state that BLOCKS the run.
					// `unverified` is usable and is the normal state of every store
					// seeded before the manifest existed, so a button on it would
					// badger every archivist, on every open, about nothing — and
					// `verify_model` is global-admin-only, so for almost all of them
					// it could not work anyway. An administrator has it in the settings,
					// beside the model (update_model_action_button).
					action_key		: state_info.usable ? null : state_info.action_key,
					// The remedy is for THIS model, not for whatever is selected when
					// the button is finally pressed.
					action_model	: selected
				})
			} else if (model_state) {
				// The server answered with a word this build does not know — it is a
				// version ahead of us. Say so with its own word rather than render
				// nothing: an unreadable answer is still an answer, and a blank
				// readiness line is the exact silence this panel exists to end.
				// No remedy is offered: we cannot know which one would apply.
				lines.push({
					severity	: 'warning',
					text		: `${model_words()}: ${model_state}`,
					title		: selected || ''
				})
			}

			// The device probe that used to be a blocking modal question on every click.
			// It is stated, not asked: someone who deliberately chose the processor
			// is not nagged, and someone who did not is told before they wait.
			const capability	= await device_capability()
			const device		= nodes.transcriber_device_select
				? nodes.transcriber_device_select.value
				: 'auto'
			if (capability && !capability.overall && device!=='wasm') {
				lines.push({
					severity	: 'warning',
					text		: `${self.get_tool_label('readiness_device') || 'Device'}: ${self.get_tool_label('device_no_gpu') || 'no GPU detected — this will run on the processor, several times slower'}`
				})
			}

			// Speaker detection: ONE LINE PER HALF, each naming its own state with the
			// same labels the model line uses, and each carrying a remedy aimed at the
			// half that is actually broken. A single `installed` boolean could say
			// neither which half was wrong nor which model to repair.
			// Same rule again: `diarization` ABSENT = cannot tell (say so);
			// `null` = this install declares no speaker detection (say nothing).
			const diarization = result ? result.diarization : null
			if (result && !server_answered( result, 'diarization' )) {
				lines.push({
					severity	: 'warning',
					text		: `${self.get_tool_label('readiness_speakers') || 'Speaker detection'}: ${self.get_tool_label('state_unknown') || 'could not be checked on this server — the model catalog could not be read'}`
				})
			} else if (diarization && Array.isArray(diarization.models)) {

				// The pair reads as ONE fact while both halves are fine — an
				// archivist does not care that speaker detection is two models
				// until one of them is the reason it will not run. Only a half
				// that is NOT usable earns its own line, and then it names which
				// half it is, because that is what the remedy has to aim at.
				const parts		= diarization.models.map( part => part || {} )
				const readable	= parts.every( part => part.state && MODEL_STATES[part.state] )
				const all_usable= readable && parts.every( part => MODEL_STATES[part.state].usable )

				if (all_usable) {
					lines.push({
						severity	: 'info',
						text		: `${self.get_tool_label('readiness_speakers') || 'Speaker detection'}: ${self.get_tool_label(MODEL_STATES[parts[0].state].state_key) || parts[0].state}`
					})
				} else {
					for (let i = 0; i < parts.length; i++) {

						const part		= parts[i]
						const info		= part.state ? (MODEL_STATES[part.state] || null) : null
						if (info && info.usable) {
							continue // the healthy half of a broken pair is not news
						}

						const role_key	= part.role==='embedding'
							? 'readiness_speakers_embedding'
							: 'readiness_speakers_segmentation'
						const role_text	= self.get_tool_label(role_key)
							|| (part.role==='embedding' ? 'voice fingerprint' : 'speaker segmentation')
						const state_text = info
							? (self.get_tool_label(info.state_key) || part.state)
							: (part.state || '')

						lines.push({
							severity		: info ? 'error' : 'warning',
							text			: `${self.get_tool_label('readiness_speakers') || 'Speaker detection'} — ${role_text}: ${state_text}`,
							action_key		: info ? info.action_key : null,
							action_model	: part.name
						})
					}
				}
			}

			// The language, NAMED — not spelled three times. This read
			// `Language: Castellano | lg-spa | es`: one fact, once in words and
			// twice in machine codes, in the line an archivist reads before
			// pressing the button. The codes are the administrator's (and they
			// could render `| undefined` for any lang with no ISO 639-1 code), so
			// they moved to the row's title.
			lines.push( language_line() )

			/**
			* THE INTERRUPTED RUN.
			*
			* A browser transcription lives in this tab: a reload, a crash or a
			* closed window kills the worker mid-window. Every completed window was
			* already persisted (save_partial), so the work SURVIVES — but the store
			* was read in exactly one place, inside the run, *after* the button was
			* pressed. So the archivist came back to a tool that looked untouched,
			* having watched an hour of transcription vanish, and the only way to
			* discover it had not was to press the button and hope.
			*
			* It is stated here, before anything is pressed, with the button that
			* acts on it — the panel's own idiom for "there is something to do".
			*/
			// the SHOWN language's slot (RCY-303): the key carries the language,
			// and the line names it — another language's interrupted run is that
			// language's, offered when the editor shows it
			const partials	= read_partials(
				await data_manager.get_local_db_data( partial_id(self), 'status' ),
				recording_id(self.media_component)
			)
			const reached	= function( entry ) {
				// the tool's own timecode, without the milliseconds a person
				// reading "how far did it get" has no use for
				return seconds_to_tc( resume_seconds_of(entry.segments) ).slice(0, 8)
			}

			if (partials[selected]) {
				// THIS model's work: pressing the trigger resumes from it, which is
				// what the button already does — so the line says so and offers it.
				lines.push({
					severity		: 'info',
					text			: `${self.get_tool_label('readiness_interrupted') || 'Interrupted transcription'} (${get_lang_label(self.transcription_component.lang)}) — ${model_label_of(selected)}: ${self.get_tool_label('resume_reached', reached(partials[selected])) || `${reached(partials[selected])} already transcribed`}`,
					action_key		: 'action_resume',
					action_model	: selected,
					title			: selected || ''
				})
			} else {
				// Another model's work, and it is about to be passed over in
				// silence. NOT destroyed — the store keeps a slot per model now —
				// but a run started here transcribes from zero while an hour of
				// recognised speech sits one choice away. So: name the model that
				// holds it, and offer the one press that goes back to it.
				const other = Object.keys(partials)
					.map( model => ({ model: model, entry: partials[model] }) )
					.sort( (a, b) => (b.entry.updated || 0) - (a.entry.updated || 0) )[0]

				if (other) {
					lines.push({
						severity		: 'warning',
						text			: `${self.get_tool_label('readiness_interrupted') || 'Interrupted transcription'} (${get_lang_label(self.transcription_component.lang)}) — ${model_label_of(other.model)}: ${self.get_tool_label('resume_other_model', reached(other.entry)) || `${reached(other.entry)} transcribed with another model — running now starts from the beginning`}`,
						action_key		: 'action_use_saved_model',
						action_model	: other.model,
						title			: other.model
					})
				}
			}

			status_panel.readiness( lines )
		}

	/**
	* MODEL_STATE_IN
	* One model's state anywhere the server reports one: the ASR quality catalog
	* or either half of the speaker pair. A remedy can be aimed at any of them, so
	* the watcher has to be able to read any of them.
	*/
		const model_state_in = function( result, model ) {

			const from_models = model_state_of(
				(result && Array.isArray(result.models)) ? result.models : [],
				model
			)
			if (from_models) {
				return from_models
			}
			const parts = (result && result.diarization && Array.isArray(result.diarization.models))
				? result.diarization.models
				: []
			const part = parts.find(el => el && el.name===model)


			return (part && typeof part.state==='string' && part.state!=='') ? part.state : null
		}

	/**
	* SETTLE_MODEL_STATE
	* Re-read every affordance that depends on the store, from one answer.
	*/
		const settle_model_state = function( result ) {

			if (!result) {
				return
			}
			if (nodes.apply_installed_models) {
				nodes.apply_installed_models( result.installed, result.models )
			}
			if (nodes.apply_diarization) {
				nodes.apply_diarization( result.diarization )
			}
			refresh_readiness()
		}

	/**
	* WATCH_MODEL_JOB
	* Watch one download or repair to a VERDICT, and say what it was.
	*
	* A failed repair used to be permanent silence: the watcher acted only on
	* success, so a repair that could not reach the hub — or that the server
	* refused outright — left "Downloading the model… this can take several
	* minutes." standing forever, and at the cap it simply stopped, saying nothing.
	*
	* Two independent questions are asked, and BOTH can end the watch:
	*   - did the background JOB finish, and how? (`get_background_job_status`,
	*     available whenever the action returned a job handle) — this is what makes
	*     "it failed" distinguishable from "it is still running";
	*   - is the model runnable NOW? (`get_model_sources`) — the answer that matters
	*     even when there is no handle, e.g. an older server.
	*
	* The cap is honest rather than certain: at 30 minutes we do not know whether
	* the job is slow or gone, and the message says exactly that instead of
	* inventing either verdict.
	*
	* @param {string} model - the model the job is for
	* @param {Object} [start_response] - the action's response, for its job handle
	* @param {function(boolean)} [on_end] - called once with whether the model is usable; it
	*   then says the success itself (one of several downloads). A failure is always said here.
	*/
		let watched_jobs = 0
		const watch_model_job = function( model, start_response, on_end=null ) {

			const job_id = start_response
				? (start_response.background_job_id || start_response.job_id || null)
				: null

			// the watch belongs to this render pass (P2-24): a re-render or the tool's
			// destroy ends it, and an answer that lands after that touches nothing
			const pass = render_scope_of(self, event_manager)
			let release_poll = null
			watched_jobs++
			let ended = false
			const stop = function() {
				ended = true
				release_poll()
				watched_jobs--
				if (watched_jobs===0) {
					status_panel.progress('') // the line of the last one
				}
			}

			let polls = 0
			release_poll = pass.interval(async function(){

				if (++polls > 360) { // ~30 min at 5 s
					stop()
					status_panel.report({
						phase		: 'model',
						severity	: 'warning',
						message		: self.get_tool_label('model_job_unresolved')
							|| 'This is taking longer than expected. The job may still be running on the server, or it may have stopped — reopen this tool to see the model’s current state.',
						detail		: `model: ${model}`
					})
					const late = await self.get_model_sources()
					if (!pass.is_current()) return
					settle_model_state( response_data(late) )
					on_end?.(false)
					return
				}

				// 1) The job's own verdict, when we hold a handle for it.
				if (job_id) {
					const status	= await self.get_background_job_status( job_id )
					if (!pass.is_current() || ended) return // a slower tick may end it first
					const job		= (status && status.job) ? status.job : null
					const failed	= job && (
						job.status==='error'
						|| (job.status==='done' && job.response && job.response.ok===false)
					)
					if (failed) {
						stop()
						status_panel.report({
							phase		: 'model',
							severity	: 'error',
							message		: self.get_tool_label('model_job_failed')
								|| 'The model job did not finish successfully',
							// `job.response` is the finished job's CAPTURED envelope (a plain
							// object inside the payload, not a transport answer), so its
							// failure is read from `ok`/`error` directly.
							cause		: (job.response && job.response.ok===false ? error_text(job.response.error) : '') || job.error || '',
							detail		: `model: ${model}`
						})
						const after = await self.get_model_sources()
						if (!pass.is_current()) return
						settle_model_state( response_data(after) )
						on_end?.(false)
						return
					}
				}

				// 2) Is it runnable yet?
				const sources	= await self.get_model_sources()
				if (!pass.is_current() || ended) return // a slower tick may end it first
				const result	= response_data(sources) || null
				const state		= model_state_in( result, model )
				const info		= state ? MODEL_STATES[state] : null
				if (info && info.usable===true) {
					stop()
					settle_model_state( result )
					if (on_end) {
						on_end(true)
						return
					}
					status_panel.report({
						phase		: 'model',
						severity	: 'success',
						message		: self.get_tool_label('model_ready') || 'Model installed.'
					})
				}
			}, 5000)
		}

		refresh_readiness()
		// the language picker lives in the header: it reaches this through the instance
		self.refresh_readiness = refresh_readiness
		// ONLY these (+ the language picker): a request per keystroke or per
		// re-render is not a status line, it is a poll of the server.
		if (nodes.transcriber_engine_quality) {
			nodes.transcriber_engine_quality.addEventListener('change', refresh_readiness)
		}
		if (nodes.transcriber_device_select) {
			nodes.transcriber_device_select.addEventListener('change', refresh_readiness)
		}
		nodes.transcriber_engine_select.addEventListener('change', refresh_readiness)

	// get and check the server status
	// it change the button and display the status into the nodes.
		get_server_status({
			self : self,
			nodes: nodes
		})


	return automatic_transcription_container
}//end render_automatic_transcription



/**
* SET_LANG_LOCKED
* Lock / unlock the header language selector (RCX-037): while a browser run
* transcribes one language, the editor may not switch to another, or the
* result would be saved into it.
* @param {object} self - tool_transcription instance
* @param {boolean} locked
* @returns {void}
*/
export const set_lang_locked = function(self, locked) {

	const node = self.lang_selector_node
	if (!node) {
		return
	}
	node.disabled = locked===true
	node.classList.toggle('disable', locked===true)
}//end set_lang_locked



/**
* CONFIRM_REPLACE_TRANSCRIPTION
* RCX-037: a run REPLACES the shown language's transcription — ask first when
* it holds text. Called by the run button before anything is locked or started.
* @param {object} self - tool_transcription instance
* @returns {Promise<boolean>} true: go ahead (no text, or the user accepted)
*/
export const confirm_replace_transcription = async function(self) {

	if (!self.has_transcription_text()) {
		return true
	}
	const confirmed = await ui.confirm({
		header			: self.get_tool_label('automatic_transcription') || 'Automatic transcription',
		note			: get_lang_label(self.transcription_component.lang),
		body			: self.get_tool_label('replace_transcription_confirm')
			|| 'This language already has a transcription. The run will replace it. Continue?',
		accept_class	: 'warning'
	})
	return confirmed===true
}//end confirm_replace_transcription



/**
* BEGIN_TRANSCRIPTION_RUN
* Whether a click on "automatic transcription" starts a run, and with which
* engine (RCX-037). Nothing starts when the button is inactive or the engine is
* unknown, and — because a run REPLACES the shown language's transcription —
* nothing starts when that language holds text and the user does not confirm.
* Asked before anything is locked, disabled or sent. A server engine never replaces:
* over text it is refused, not asked.
* @param {object} self - tool_transcription instance
* @param {object} options - {active, engines, engine_name}
* @returns {Promise<object|null>} the engine entry, or null (no run)
*/
export const begin_transcription_run = async function(self, options) {

	const {active, engines, engine_name} = options
	if (active===false) {
		return null
	}
	const engine = (Array.isArray(engines) ? engines : []).find(el => el.name===engine_name) || null
	if (!engine) {
		return null
	}
	// the server's job writes only into an EMPTY language: over text, the run would
	// be wasted, so it is refused before it starts, with the rule (RCZ-230)
	if (engine.type==='server' && self.holds_transcription()) {
		self.status_panel?.report({
			phase		: 'transcribe',
			severity	: 'warning',
			message		: self.get_tool_label('server_engine_needs_empty')
				|| 'This engine only fills an empty transcription. Delete the text of this language first, or choose a browser engine.',
			detail		: get_lang_label(self.transcription_component.lang)
		})
		return null
	}
	if (await confirm_replace_transcription(self)!==true) {
		return null
	}

	return engine
}//end begin_transcription_run



/**
* RUN_BROWSER_TRANSCRIPTION
* The browser run (RCX-037): the language selector is locked for the whole run
* and released when it settles — rejection included — and the result is saved
* into the language the run TRANSCRIBED (`lang`), never the one the selector
* shows at the end (save_transcription refuses a mismatch).
* EDITS DURING THE RUN (RCY-112): the selector is locked, the editor is not —
* the archivist may keep typing in the same language for the whole run. The
* text the run started from is captured here; when the editor holds anything
* else at the end (saved or still pending), the replace question is asked
* AGAIN before the result is written. Declined, nothing is written and `saved`
* rejects with `kept_edits` and the run's `run_result` ({html, lang}): the
* caller reports it and KEEPS the result (self.declined_run), offering
* "Replace with the run's result" (action_apply_run_result, apply_declined_run),
* which asks again and writes it — declining never discards the run's work.
* @param {object} self - tool_transcription instance
* @param {object} run_options - automatic_transcription options
* @param {string} lang - the language being transcribed
* @param {function} [before_save] - called with the response before the save
*   (status report, a data snapshot the save's refresh would clear)
* @returns {Promise<{response:*, html:string|null, saved:Promise|null}>}
*   saved: the save promise (null when the run produced nothing)
*/
export const run_browser_transcription = async function(self, run_options, lang, before_save=null) {

	// what the run will replace, as it stands when the run starts
	const started_from = self.shown_transcription().value
	// a new run retires an earlier declined result: its offer (a button left in
	// the status panel) must never write an OLDER run over this one
	retire_declined_run(self)

	set_lang_locked(self, true)
	let response
	try {
		response = await self.automatic_transcription(run_options)
	} finally {
		set_lang_locked(self, false)
	}
	if (response===false || !response) {
		return { response, html : null, saved : null }
	}
	if (typeof before_save==='function') {
		before_save(response)
	}
	const html	= response[0] || ''
	const edited = await self.edited_since(started_from)
	const saved	= edited
		? confirm_replace_edited(self, lang).then(function(accepted){
			if (accepted!==true) {
				const kept = new Error(
					`The ${lang} transcription was edited during the run; your edits were kept and the run's result was not saved. The result is kept: "${action_label(self, 'action_apply_run_result')}" writes it after all.`
				)
				kept.kept_edits = true
				// the run's OUTPUT is not thrown away with the answer (RCY-112
				// review): a long browser run is minutes of work. It rides the
				// rejection to the caller, which keeps it on the instance and offers
				// it (action_apply_run_result) — nothing is written unless asked.
				kept.run_result = { html, lang }
				throw kept
			}
			return self.save_transcription( html, lang )
		})
		: Promise.resolve( self.save_transcription( html, lang ) )

	return { response, html, saved }
}//end run_browser_transcription



/**
* REPORT_SAVED_RUN
* How the browser run ENDED, once its save has settled: the only place that says it
* completed (RDA-1019). A run whose text could not be written, or was declined over the
* archivist's own edits (RCY-112), never looks like a success; a declined result is KEPT
* and offered, never discarded.
* @param {object} self - tool_transcription instance
* @param {object} status_panel - create_status_panel's
* @param {Promise} saved - run_browser_transcription's
* @returns {Promise<boolean>} true only when the result WAS written
*/
export const report_saved_run = async function(self, status_panel, saved) {

	try {
		await saved
	} catch (error) {
		console.error('[tool_transcription] the transcription could not be saved:', error);
		self.declined_run = (error?.kept_edits===true && error.run_result) || null
		status_panel.progress('')
		status_panel.report(unsaved_run_report(self, error))
		return false
	}
	status_panel.progress('')
	status_panel.report({
		phase		: 'done',
		severity	: 'success',
		message		: self.get_tool_label('transcription_completed') || 'Transcription completed.'
	})

	return true
}//end report_saved_run



/**
* UNSAVED_RUN_REPORT
* A run that ended without its text written, as the status panel says it.
* @param {object} self - tool_transcription instance; `declined_run` offers its result
* @param {Error} error - why it was not written
* @returns {object} status_panel.report options
*/
const unsaved_run_report = function(self, error) {

	const report = {
		phase		: 'done',
		severity	: error?.kept_edits===true ? 'warning' : 'error',
		message		: self.get_tool_label('transcription_error') || 'Transcription error',
		detail		: error?.message || String(error)
	}
	if (self.declined_run) {
		report.action		= action_label(self, 'action_apply_run_result')
		report.action_key	= 'action_apply_run_result'
	}

	return report
}//end unsaved_run_report



/**
* DOWNLOAD_SPEAKER_MODELS
* Start one download per missing speaker model and follow EVERY one to its end: each
* failure is said with the model it is of, and 'installed' only when all of them are
* (RDA-1418). The server answers a start, never an end: a failed download exists on its
* job alone.
* @param {object} self - tool_transcription instance
* @param {string[]} wanted - the missing models
* @param {object} options - {status_panel, watch}: watch(model, response, on_end) follows a
*   job, says its failure, and calls on_end(ready) once
* @returns {Promise<void>} once every download has ended
*/
export const download_speaker_models = async function(self, wanted, options) {

	const {status_panel, watch} = options

	const responses	= await Promise.all( wanted.map(name => self.download_model(name)) )
	const ends		= responses.map(function(response, i) {
		if (response && !request_failed(response)) {
			return new Promise(resolve => watch(wanted[i], response, resolve))
		}
		status_panel.report({
			phase		: 'model',
			severity	: 'error',
			message		: (response && error_text(response.error))
				|| self.get_tool_label('download_failed')
				|| 'The model could not be downloaded',
			detail		: `model: ${wanted[i]}`
		})
		return false
	})
	if (ends.some(end => end!==false)) {
		status_panel.progress(
			self.get_tool_label('downloading_model')
			|| 'Downloading the model… this can take several minutes.'
		)
	}
	const ready = await Promise.all( ends )
	if (ready.every(Boolean)) {
		status_panel.report({
			phase		: 'model',
			severity	: 'success',
			message		: self.get_tool_label('model_ready') || 'Model installed.'
		})
	}
}//end download_speaker_models



/**
* RETIRE_DECLINED_RUN
* A new browser run, or a server run whose text was saved, retires the result kept
* from an earlier declined browser run: from now on the newest run's result is the one on record, and
* the old offer must never write over it (RCY-112 review).
* @param {object} self - tool_transcription instance
* @returns {void}
*/
export const retire_declined_run = function(self) {
	self.declined_run = null
}//end retire_declined_run



/**
* APPLY_DECLINED_RUN
* Writes the result of a browser run whose save the archivist DECLINED over
* their own edits (RCY-112): run_browser_transcription keeps it on
* `self.declined_run` ({html, lang}) instead of discarding it. Asked again
* first (the same replace question); declined again, it stays kept — and is
* OFFERED again on the status panel, as after a refused write. Written,
* it is gone from the instance. save_transcription still refuses a language the
* editor no longer shows (RCX-037): a failed write keeps it too.
* @param {object} self - tool_transcription instance
* @returns {Promise<boolean>} true when the result WAS written
*/
export const apply_declined_run = async function(self) {

	const kept = self.declined_run
	if (!kept || typeof kept.html!=='string' || !kept.lang) {
		return false
	}
	// still kept after a second decline or a refused write: OFFERED again (the
	// pressed button disabled itself — without a new offer nothing on screen
	// could apply the result that "stays kept")
	// a second decline is the archivist's choice, not an error: said as what
	// it is (run_result_kept), in the user's language; a refused write is one
	const offer_again = function(severity, message, detail) {
		self.status_panel?.report({
			phase		: 'done',
			severity	: severity,
			message		: message,
			detail		: detail,
			action		: action_label(self, 'action_apply_run_result'),
			action_key	: 'action_apply_run_result'
		})
	}
	const accepted = await confirm_replace_edited(self, kept.lang)
	if (accepted!==true) {
		const lang_label = get_lang_label(kept.lang) || kept.lang
		offer_again(
			'warning',
			self.get_tool_label('run_result_kept') || 'The run\'s result is kept',
			self.get_tool_label('run_result_kept_detail', lang_label) || `Your text (${lang_label}) was kept; the run's result is still kept.`
		)
		return false
	}
	try {
		await self.save_transcription( kept.html, kept.lang )
	} catch (error) {
		console.error('[tool_transcription] the kept run result could not be saved:', error);
		offer_again(
			'error',
			self.get_tool_label('transcription_error') || 'Transcription error',
			(error && error.message) ? error.message : String(error)
		)
		return false
	}
	if (self.declined_run===kept) {
		self.declined_run = null
	}

	return true
}//end apply_declined_run



/**
* CONFIRM_REPLACE_EDITED
* The replace question, asked again when a browser run ends over text the
* archivist changed while it ran (RCY-112). Same wording as the question asked
* before the run (confirm_replace_transcription): the language now holds text
* the run will replace.
* @param {object} self - tool_transcription instance
* @param {string} lang - the language the run transcribed
* @returns {Promise<boolean>} true: replace
*/
export const confirm_replace_edited = async function(self, lang) {

	const confirmed = await ui.confirm({
		header			: self.get_tool_label('automatic_transcription') || 'Automatic transcription',
		note			: get_lang_label(lang),
		body			: self.get_tool_label('replace_transcription_confirm')
			|| 'This language already has a transcription. The run will replace it. Continue?',
		accept_class	: 'warning'
	})

	return confirmed===true
}//end confirm_replace_edited



// @license-end
