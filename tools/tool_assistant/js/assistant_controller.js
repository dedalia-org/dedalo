// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global page_globals*/
/*eslint no-undef: "error"*/



// import
	import { data_manager } from '../../../core/common/js/data_manager.js'
	import { event_manager } from '../../../core/common/js/event_manager.js'
	import { agent_stream } from './agent_stream.js'
	import { handle_api_error } from '../../../core/common/js/error_dispatch.js'
	// api_error: the ONE client error model (envelope v2). `request_failed` is the
	// failure test on a data_manager envelope and `response_data` the payload
	// accessor — this tool never reads `.msg` / `.errors` / `.result`.
	import { ApiError, CLIENT_ERROR, client_failure, request_failed, response_data } from '../../../core/common/js/api_error.js'
	import { error_text } from '../../../core/common/js/render_api_error.js'
	import { chat_render } from './chat_render.js'
	import { create_transfer } from '../../../core/services/service_upload/js/upload_transport.js'
	import { client_context } from './client_context.js'
	import { conversation_store, trim_history } from './conversation_store.js'
	import { apply_plan, outcome_for_model, plan_report } from './plan_outcome.js'
	import { synced_state, take_stored, thread_from_stored } from './thread_sync.js'
	import { set_label_resolver, t } from './tool_labels.js'



/**
 * ASSISTANT_CONTROLLER
 * The server-driven controller for the Dédalo AI assistant chat (WC-013).
 *
 * Replaces the former in-browser engine (ai_assistant.js + model_engine.js +
 * mcp_client.js + client_tools.js): the agent loop, the system prompt, model
 * access, tool execution, and the egress policy all live SERVER-SIDE behind
 * `dd_mcp_api` (agent_models / agent_chat_stream / agent_apply). This class
 * is a thin turn driver:
 *
 *   send → assemble {question, history, context, model, mode, images}
 *        → agent_stream (SSE) → render deltas + tool chips
 *        → final: persist the server-returned history (the server is
 *          stateless — the client is the conversation state holder)
 *        → change_plan? → inline confirm card → agent_apply → report.
 *
 * Capabilities come from `agent_models` at boot: the model catalog (id,
 * label, egress class, vision — never endpoints or keys) and whether write
 * mode is available to this user. A fail-closed server
 * (DEDALO_AGENT_HTTP_ENABLED=false) renders a permanently disabled panel.
 *
 * State kept here: the open conversations, pending image attachments and the model
 * choice. A THREAD OBJECT owns its display messages (what the chat showed, for replay),
 * its server-returned wire `history` and its running turn: a turn holds the thread it
 * was asked in, so it can never write into the one the user opened meanwhile
 * (RDA-519/565). Persistence: conversation_store (localStorage, v2 blob); the same
 * conversation open somewhere else is thread_sync.js's, a plan's outcome plan_outcome.js's.
 *
 * @module assistant_controller
 */



const PREFS_KEY				= 'dedalo_assistant_pref_v1'
// What one question may carry (dd_mcp_api.ts IMAGES_MAX, STAGED_IMAGE_MAX_BYTES,
// STAGED_IMAGES_MAX_TOTAL_BYTES; compared by assistant_thread_store.test.ts): the server
// refuses the whole question past them, so a photo too many is refused when it is picked.
const IMAGES_MAX			= 8
const IMAGE_MAX_BYTES		= 5 * 1024 * 1024
const IMAGES_TOTAL_BYTES	= 15 * 1024 * 1024
/** The staging dir (upload routing key) of assistant attachments. */
const ASSISTANT_KEY_DIR		= 'assistant'
const IMAGE_MEDIA_TYPES		= ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
/** Why a run ended before a complete answer (the final frame's `stop`), said to the user. */
const STOP_NOTICES			= {
	max_tokens		: ['answer_cut', 'The answer was cut: it reached the length limit of this model. Ask to continue, or ask for less at a time.'],
	max_iterations	: ['steps_limit', 'Stopped before finishing: the assistant reached its limit of steps for one question.'],
	refusal			: ['model_refused', 'The model declined to answer this question.']
}



export const assistant_controller = class assistant_controller {



	/**
	 * CONSTRUCTOR
	 * @param {Object} options
	 * @param {Object} [options.tool_config] - dd1633 tool config (empty since WC-013; kept as an escape hatch)
	 * @param {Object} [options.tool_self]   - the tool_assistant instance; supplies
	 *   `get_tool_label` to the shared label resolver (tool_labels.js)
	 */
	constructor(options={}) {

		this._tool_config		= options.tool_config || {}
		this._tool_self			= options.tool_self || null

		// Wire this tool's own labels (register.json misc.dd1372) into the `t()`
		// helper shared by this module and chat_render.
		this._release_labels	= set_label_resolver(this._tool_self)

		/** @type {chat_render} DOM manager for the chat UI. */
		this._chat_render		= new chat_render()
		/** @type {client_context} Tracks the active section/record/component in the Dédalo UI. */
		this._client_context	= new client_context()
		/** @type {conversation_store} localStorage thread persistence (v2 blob). */
		this._store				= new conversation_store()

		/** Server capabilities (agent_models): {models:[], write_allowed:bool}|null. */
		this._capabilities		= null
		/** True when the server refused the capability call (assistant disabled). */
		this._disabled			= false

		/** The thread on screen (_open_thread). */
		this._thread			= null
		/** Every thread opened here, by id: reopening one finds its running turn. */
		this._threads			= new Map()
		/** The images of the next question: [{name, size, chip, uploading, key_dir, tmp_name}]. */
		this._attachments		= []

		const prefs				= assistant_controller._read_prefs()
		/** The selected catalog model id (per-thread; seeded from prefs). */
		this._model_id			= prefs.model_id || null
		/** Write-mode toggle state (effective only when server allows it). */
		this._write_mode		= prefs.mode === 'write'

		/** apply_plan's own waits; a gate sets shorter ones. */
		this._recover_delays	= undefined

		// logging out empties the store: a running answer has nowhere to go
		this._quit_token		= event_manager.subscribe('quit', () => this._abort_generation())

	}//end constructor



	/**
	 * BUILD_CHAT_UI
	 * Build the chat DOM, restore the active thread, and load the server
	 * capabilities (model catalog + write availability). Returns the
	 * content_data element render_tool_assistant mounts.
	 * @param {Object} scope - lifecycle.js scope of this render pass (owns the chat's
	 *   document listener; the tool's render_scope_of)
	 * @returns {Promise<HTMLElement>}
	 */
	async build_chat_ui(scope) {

		const self = this

		const content_data = this._chat_render.build({
			scope				: scope,
			can_send			: () => self._can_send(),
			on_send				: (message) => self._handle_user_message(message),
			on_abort			: () => self._abort_generation(),
			on_new_conversation	: () => self._new_conversation(),
			on_load_thread		: (id) => self._load_thread(id),
			on_delete_thread	: (id) => self._delete_thread(id),
			on_list_threads		: () => self._store.list(),
			on_settings_change	: (settings) => self._apply_settings(settings),
			get_settings		: () => self._get_settings(),
			on_attach_file		: (file) => self._attach_file(file)
		})

		// restore the active thread (display replay + wire history)
		const active_id	= this._store.get_active_id()
		const known		= active_id && this._store.get(active_id)
		this._show_thread(this._open_thread(known ? active_id : this._store.create()))

		await this._load_capabilities()

		return content_data
	}//end build_chat_ui



	/**
	 * DESTROY
	 * Release listeners, abort any in-flight stream and let go of the label resolver
	 * (tool_labels.js must not pin the destroyed tool, P2-24). Called by the tool's
	 * instance scope (render_tool_assistant).
	 */
	destroy() {
		this._abort_generation()
		event_manager.unsubscribe(this._quit_token)
		if (this._release_labels) {
			this._release_labels()
			this._release_labels = null
		}
	}//end destroy



	// ----- CAPABILITIES ---------------------------------------------------------

	/**
	 * _LOAD_CAPABILITIES
	 * Fetch the model catalog + write availability (agent_models). A refusal
	 * flips the panel into the permanent disabled state — the fail-closed
	 * DEDALO_AGENT_HTTP_ENABLED=false UX.
	 * @returns {Promise<void>}
	 */
	async _load_capabilities() {

		let api_response = null
		try {
			api_response = await data_manager.request({
				body : { action: 'agent_models', dd_api: 'dd_mcp_api', options: {} }
			})
		} catch(e) {
			// a throw at the transport becomes THE client error model, so the check
			// below reads one shape whatever happened
			api_response = client_failure(new ApiError({
				code	: CLIENT_ERROR.BAD_RESPONSE,
				message	: e.message
			}))
		}

		if (request_failed(api_response) || !response_data(api_response)) {
			this._disabled = true
			this._chat_render.hide_input(false)
			this._chat_render.add_system_message(
				t('agent_disabled', 'The assistant is disabled on this server (DEDALO_AGENT_HTTP_ENABLED).')
			)
			return
		}

		this._capabilities = response_data(api_response)

		if (!this._use_active_model()) {
			this._disabled = true
			this._chat_render.hide_input(false)
			this._chat_render.add_system_message(
				t('agent_disabled', 'The assistant is disabled on this server (no models configured).')
			)
			return
		}

		if (this._thread.messages.length === 0) {
			this._chat_render.add_system_message(t('assistant_ready', 'Ready. Ask about your data.'))
		}
	}//end _load_capabilities



	/**
	 * _USE_ACTIVE_MODEL
	 * THE active model, resolved in one place: the thread's or the user's choice while the
	 * catalog still offers it, else the server default, else the first entry. The badge,
	 * the attach button and the pending attachments follow it.
	 * @returns {Object|null} the catalog entry; null when there is none (or no catalog yet)
	 */
	_use_active_model() {
		const models	= this._capabilities ? (this._capabilities.models || []) : []
		const active	= models.find((m) => m.id === this._model_id)
			|| models.find((m) => m.default === true)
			|| models[0]
			|| null
		if (!active) return null

		this._model_id = active.id
		this._thread.model_id = active.id
		this._update_model_badge(active)
		this._chat_render.set_attachments_visible(active.vision === true)
		// attachments for a non-vision model would be refused server-side
		if (active.vision !== true) this._clear_attachments()

		return active
	}//end _use_active_model



	/**
	 * _UPDATE_MODEL_BADGE
	 * @param {Object} model - catalog entry {id, label, egress, vision}
	 */
	_update_model_badge(model) {
		const egress_label = model.egress === 'local'
			? t('local_private', 'local / private')
			: t('external_service', 'external service')
		this._chat_render.set_model_badge(model.label, egress_label, model.egress)
	}//end _update_model_badge



	// ----- SETTINGS ---------------------------------------------------------------

	/**
	 * _GET_SETTINGS
	 * Feeds the chat_render settings popover (model picker + write toggle).
	 * @returns {Object}
	 */
	_get_settings() {
		return {
			models			: this._capabilities ? (this._capabilities.models || []) : [],
			model_id		: this._model_id,
			write_allowed	: this._capabilities ? this._capabilities.write_allowed === true : false,
			write_mode		: this._write_mode
		}
	}//end _get_settings



	/**
	 * _APPLY_SETTINGS
	 * @param {Object} settings - {model_id, write_mode}
	 */
	_apply_settings(settings) {
		if (settings.model_id) this._model_id = settings.model_id
		this._write_mode = settings.write_mode === true
		assistant_controller._write_prefs({
			model_id	: this._model_id,
			mode		: this._write_mode ? 'write' : 'read'
		})
		this._use_active_model()
	}//end _apply_settings



	// ----- TURN LIFECYCLE ----------------------------------------------------------

	/**
	 * _HANDLE_USER_MESSAGE
	 * One full chat turn against agent_chat_stream (see module header), up to and
	 * including the decision on the change plan it may propose: the input stays blocked
	 * until the plan's outcome is in the history the next question sends (RDA-565).
	 * @param {string} message - trimmed user input
	 * @returns {Promise<void>}
	 */
	async _handle_user_message(message) {

		const thread = this._thread
		if (!message || !this._can_send()) return

		// what the same conversation said meanwhile in another window comes first
		this._refresh_thread(thread)
		thread.turn = { abort : new AbortController() }
		this._sync_input()
		this._chat_render.add_user_message(message)

		const images	= this._take_attachments()
		const options	= this._turn_options(thread, message, images)
		thread.messages.push({ role: 'user', content: message })

		try {
			const outcome = await this._stream_turn(thread, options)
			// a question that failed is asked again: its photos are still there (the server
			// reads them, it does not consume them)
			if (outcome.error && !thread.turn.abort.signal.aborted) {
				this._give_back_attachments(thread, images)
			}
			await this._settle_turn(thread, outcome)
		} finally {
			this._persist(thread)
			const merged = thread.turn.merged === true
			thread.turn = null
			if (merged) this._redraw(thread)
			this._sync_input()
		}
	}//end _handle_user_message



	/**
	 * _CAN_SEND
	 * Whether a question may leave now. One whose photo is still on its way would be
	 * answered without it, and the photo would go with the next one (RDA-1366).
	 * @returns {boolean}
	 */
	_can_send() {
		if (this._disabled || this._thread.turn) return false
		if (this._attachments.some((a) => a.uploading)) {
			this._chat_render.add_system_message(
				t('attachment_uploading', 'An image is still being uploaded. Send your question when it is ready.')
			)
			return false
		}
		return true
	}//end _can_send



	/**
	 * _TURN_OPTIONS
	 * The wire options of one turn (the server is stateless: the history rides along).
	 * @param {Object} thread
	 * @param {string} message
	 * @param {Array<Object>} images - the attachments it takes with it
	 * @returns {Object}
	 */
	_turn_options(thread, message, images) {

		const write_allowed	= this._capabilities !== null && this._capabilities.write_allowed === true
		const options		= {
			question	: message,
			history		: trim_history(thread.history),
			model		: this._model_id || undefined,
			mode		: (this._write_mode && write_allowed) ? 'write' : 'read'
		}
		const context = this._build_context()
		if (context) options.context = context
		if (images.length > 0) {
			// By REFERENCE to the multipart upload (RCY-023): a photograph never
			// travels inside the JSON request; the server reads the caller's own
			// staged file and sniffs its type.
			options.images = images.map((a) => ({
				key_dir		: a.key_dir,
				tmp_name	: a.tmp_name
			}))
		}

		return options
	}//end _turn_options



	/**
	 * _STREAM_TURN
	 * Consume the stream. The model may write, call tools and write again: each stretch of
	 * text is a message of its own, on screen and in the saved thread, in the order it
	 * happened (RDA-429).
	 * @param {Object} thread
	 * @param {Object} options
	 * @returns {Promise<Object>} {final, error, last_text}
	 */
	async _stream_turn(thread, options) {

		const outcome		= { final: null, error: null, last_text: '' }
		const tool_nodes	= new Map()
		let text			= ''
		const chat			= () => this._thread === thread ? this._chat_render : null

		const close_text = () => {
			chat()?.finalize_assistant_message()
			if (text.trim() !== '') {
				thread.messages.push({ role: 'assistant', content: text })
				outcome.last_text = text
			}
			text = ''
		}

		await agent_stream({
			options	: options,
			signal	: thread.turn.abort.signal,
			on_thinking: (data) => {
				if (data.state === 'start') chat()?.show_thinking()
			},
			on_delta: (fragment) => {
				text += fragment
				chat()?.append_token(fragment)
			},
			on_tool_use: (data) => {
				close_text()
				const node = chat()?.add_tool_call(data.name, 'calling', data.summary || null, null)
				if (node) tool_nodes.set(data.id, node)
			},
			on_tool_result: (data) => {
				const node = tool_nodes.get(data.id)
				if (node) {
					chat()?.update_tool_call(
						node,
						data.ok ? 'done' : 'error',
						data.ok ? null : (data.code || 'error')
					)
				}
			},
			on_final: (data) => { outcome.final = data },
			on_error: (api_error) => { outcome.error = api_error }
		})
		close_text()

		return outcome
	}//end _stream_turn



	/**
	 * _SETTLE_TURN
	 * What a finished stream leaves: the answer, why it is not complete, the history of
	 * the next turn, and the plan to decide. A stopped or failed turn has no final frame,
	 * so it adds nothing to the history.
	 * @param {Object} thread
	 * @param {Object} outcome - _stream_turn's
	 * @returns {Promise<void>}
	 */
	async _settle_turn(thread, outcome) {

		if (thread.turn.abort.signal.aborted) {
			this._notice(thread, t('generation_stopped', 'Generation stopped'))
			return
		}
		if (outcome.error) {
			// The transcript keeps the sentence — it is the record of what happened to
			// this turn, and it must survive a toast. The ACTION is the dispatcher's:
			// a session that died mid-turn raises the relogin overlay from here.
			const hint = outcome.error.details && outcome.error.details.hint
			this._notice(thread, error_text(outcome.error) + (hint ? ' — ' + hint : ''))
			await handle_api_error(outcome.error, {scope:'tool_assistant'})
			return
		}
		if (!outcome.final) return

		this._show_answer(thread, outcome)
		// the SERVER-returned history is the next turn's resend — verbatim
		if (Array.isArray(outcome.final.history)) thread.history = outcome.final.history
		this._persist(thread)

		if (outcome.final.change_plan) {
			await this._confirm_and_apply_plan(thread, outcome.final.change_plan)
		}
	}//end _settle_turn



	/**
	 * _SHOW_ANSWER
	 * The final answer, unless the stream already showed it, and why the run ended early.
	 * @param {Object} thread
	 * @param {Object} outcome - _stream_turn's
	 */
	_show_answer(thread, outcome) {

		const notice	= STOP_NOTICES[outcome.final.stop]
		const answer	= outcome.final.answer || ''
		// at the step limit the server's answer only says so, in English: the notice does
		const is_new	= outcome.final.stop !== 'max_iterations'
			&& answer.trim() !== ''
			&& answer.trim() !== outcome.last_text.trim()
		if (is_new) {
			thread.messages.push({ role: 'assistant', content: answer })
			if (this._thread === thread) this._chat_render.add_assistant_message(answer)
		}
		if (notice) this._notice(thread, t(notice[0], notice[1]))
	}//end _show_answer



	/**
	 * _NOTICE
	 * A system line of a thread: on screen while the thread is, and saved with it.
	 * @param {Object} thread
	 * @param {string} text
	 */
	_notice(thread, text) {
		thread.messages.push({ role: 'system', content: text })
		if (this._thread === thread) this._chat_render.add_system_message(text)
	}//end _notice



	/**
	 * _SYNC_INPUT
	 * The input follows the turn of the thread on screen.
	 */
	_sync_input() {
		if (this._disabled) return
		const turn = this._thread.turn
		if (turn) {
			this._chat_render.hide_input(turn.deciding !== true)
		} else {
			this._chat_render.show_input()
		}
	}//end _sync_input



	/**
	 * _ABORT_GENERATION
	 * Stop button, or leaving the thread: abort the fetch/reader; partial text stays. A
	 * plan being applied is not stopped: its outcome reaches its own thread.
	 */
	_abort_generation() {
		const turn = this._thread && this._thread.turn
		if (turn) turn.abort.abort()
	}//end _abort_generation



	/**
	 * _BUILD_CONTEXT
	 * The per-turn UI context (what the user is viewing), from client_context.
	 * @returns {Object|null}
	 */
	_build_context() {
		try {
			this._client_context.update()
			const ctx = this._client_context.get_context()
			const out = {}
			if (ctx.section_tipo)	out.section_tipo	= ctx.section_tipo
			if (ctx.section_id)		out.section_id		= ctx.section_id
			if (ctx.component_tipo)	out.component_tipo	= ctx.component_tipo
			if (ctx.mode)			out.mode			= ctx.mode
			const summary = this._client_context.get_context_summary()
			if (summary) out.summary = summary
			return Object.keys(out).length > 0 ? out : null
		} catch(e) {
			return null
		}
	}//end _build_context



	// ----- CHANGE PLAN (propose → confirm → apply) -----------------------------------

	/**
	 * _CONFIRM_AND_APPLY_PLAN
	 * Render the inline confirm card for a proposed change plan; on Apply, send it
	 * (plan_outcome.js) and keep its report. The server re-validates EVERY gate at
	 * apply — the card is UX, not authorization.
	 * @param {Object} thread - the thread the plan was proposed in
	 * @param {Object} plan - the server-validated plan (carries plan_hash)
	 * @returns {Promise<void>}
	 */
	async _confirm_and_apply_plan(thread, plan) {

		// the user left while the answer was arriving: the plan was never shown
		const shown		= this._thread === thread
		thread.turn.deciding = true
		this._sync_input()
		const confirmed	= shown && await this._chat_render.confirm_plan(plan)

		// every outcome is told to the model next turn (plain user text — the history is
		// text-only)
		const tell_model = (text) => {
			thread.history = thread.history.concat([{ role: 'user', text: text }])
		}

		if (!confirmed) {
			this._notice(thread, t('plan_discarded', 'Proposed changes discarded'))
			tell_model('[I declined the proposed changes.]')
			return
		}

		const outcome	= await apply_plan(plan, this._recover_delays)
		const report	= plan_report(outcome)
		tell_model(outcome_for_model(plan, report))
		this._keep_report(thread, report)
		// kept before the dispatcher: a session that died meanwhile is asked for there, and
		// what was applied must not wait for it
		this._persist(thread)
		if (request_failed(outcome.answer)) {
			await handle_api_error(outcome.answer.error, {scope:'tool_assistant'})
		}
	}//end _confirm_and_apply_plan



	/**
	 * _KEEP_REPORT
	 * The outcome of a plan is part of the conversation (RDA-1414): saved with it, drawn
	 * while it is on screen, and announced when the user has gone to another one.
	 * @param {Object} thread
	 * @param {Object} report - plan_report's
	 */
	_keep_report(thread, report) {
		thread.messages.push({ role: 'apply_report', report: report })
		if (this._thread === thread) {
			this._chat_render.add_apply_report(report)
			return
		}
		const title = this._chat_render.report_title(report)
		event_manager.publish('notification', {
			msg		: t('proposed_changes', 'Proposed changes') + ': ' + title.text,
			type	: title.complete ? 'success' : 'warning'
		})
	}//end _keep_report



	// ----- THREADS -----------------------------------------------------------------

	/**
	 * _OPEN_THREAD
	 * The one object of a thread, made from its stored copy the first time.
	 * @param {string} id
	 * @returns {Object} thread_sync.js thread_from_stored's
	 */
	_open_thread(id) {
		if (!this._threads.has(id)) {
			this._threads.set(id, thread_from_stored(id, this._store.get(id) || {}))
		}
		return this._threads.get(id)
	}//end _open_thread



	/**
	 * _PERSIST
	 * Save a thread (display messages + wire history + model), after whatever the same
	 * conversation saved from somewhere else. One that is no longer stored is not brought
	 * back: it was deleted, here or in another window, or the user logged out (RDA-1598).
	 * @param {Object} thread
	 */
	_persist(thread) {
		if (this._threads.get(thread.id) !== thread) return
		const stored = this._store.get(thread.id)
		if (!stored) return
		// drawn once the turn is over: a redraw now would take its plan card away
		if (take_stored(thread, stored) && thread.turn) thread.turn.merged = true
		const revision	= this._store.save(thread.id, thread.messages, {
			history		: thread.history,
			model_id	: thread.model_id
		})
		if (revision !== null) thread.synced = synced_state(thread, revision)
	}//end _persist



	/**
	 * _REFRESH_THREAD
	 * Before a thread is shown or asked something: what it said somewhere else since. One
	 * that is gone from the store goes on here, unsaved, and says so once.
	 * @param {Object} thread
	 */
	_refresh_thread(thread) {
		if (thread.turn || this._threads.get(thread.id) !== thread) return
		const stored = this._store.get(thread.id)
		if (stored) {
			if (take_stored(thread, stored)) this._redraw(thread)
			return
		}
		if (thread.unsaved) return
		thread.unsaved = true
		this._notice(thread, t('thread_not_saved', 'This conversation is no longer stored in this browser: what follows is not saved.'))
	}//end _refresh_thread



	/**
	 * _REDRAW
	 * Draw a thread again from its messages, while it is the one on screen.
	 * @param {Object} thread
	 */
	_redraw(thread) {
		if (this._thread !== thread) return
		this._chat_render.clear_messages()
		this._replay_conversation()
	}//end _redraw



	/**
	 * _SHOW_THREAD
	 * Put a thread on screen. Leaving one stops its answer (_abort_generation), declines
	 * the plan it had waiting (clear_messages) and drops the unsent attachments.
	 * @param {Object} thread
	 */
	_show_thread(thread) {
		this._abort_generation()
		this._thread = thread
		this._clear_attachments()
		this._chat_render.clear_messages()
		if (thread.model_id) this._model_id = thread.model_id
		this._use_active_model()
		const stored = this._store.get(thread.id)
		if (stored && !thread.turn) take_stored(thread, stored)
		this._replay_conversation()
		this._sync_input()
	}//end _show_thread



	/**
	 * _NEW_CONVERSATION
	 */
	_new_conversation() {
		this._show_thread(this._open_thread(this._store.create()))
		this._chat_render.add_system_message(t('new_conversation_started', 'New conversation started'))
	}//end _new_conversation



	/**
	 * _LOAD_THREAD
	 * @param {string} id
	 */
	_load_thread(id) {
		if (this._thread && this._thread.id === id) return // on screen already
		if (!this._threads.has(id) && !this._store.get(id)) return
		this._store.set_active(id)
		this._show_thread(this._open_thread(id))
	}//end _load_thread



	/**
	 * _DELETE_THREAD
	 * @param {string} id
	 */
	_delete_thread(id) {
		this._store.delete(id)
		this._threads.delete(id)
		if (id === this._thread.id) {
			this._new_conversation()
		}
	}//end _delete_thread



	/**
	 * _REPLAY_CONVERSATION
	 * Re-render the stored display messages of the active thread.
	 */
	_replay_conversation() {
		for (const message of this._thread.messages) {
			if (message.role === 'user') {
				this._chat_render.add_user_message(message.content)
			} else if (message.role === 'assistant') {
				this._chat_render.add_assistant_message(message.content)
			} else if (message.role === 'apply_report') {
				this._chat_render.add_apply_report(message.report)
			} else {
				this._chat_render.add_system_message(message.content)
			}
		}
	}//end _replay_conversation



	// ----- ATTACHMENTS (vision) -------------------------------------------------------

	/**
	 * _ATTACH_FILE
	 * File-input attachment, shown as a chip from the moment it is picked → the multipart
	 * upload (the API path's multipart/form-data door, key_dir ASSISTANT_KEY_DIR) → its `{key_dir,
	 * tmp_name}`, sent with the NEXT message as a reference (RCY-023: the JSON
	 * request carries no image bytes).
	 * @param {File} file
	 * @returns {Promise<void>}
	 */
	async _attach_file(file) {
		if (!file) return
		if (IMAGE_MEDIA_TYPES.indexOf(file.type) === -1) {
			this._chat_render.add_system_message(t('image_type_unsupported', 'Unsupported image type'))
			return
		}
		if (file.size > IMAGE_MAX_BYTES) {
			this._chat_render.add_system_message(t('image_too_large', 'Image too large (max 5 MB)'))
			return
		}
		if (!this._has_room_for(file)) {
			this._say_image_not_added()
			return
		}
		const attachment = { name : file.name, size : file.size, uploading : true }
		this._attachments.push(attachment)
		this._show_attachment(attachment)
		// single-shot (an attachment is at most IMAGE_MAX_BYTES): the answer names
		// the final staged file. start() resolves exactly once and never rejects.
		const api_response = await create_transfer({
			file		: file,
			key_dir		: ASSISTANT_KEY_DIR,
			max_retry	: 3
		}).start()
		const file_data = api_response && !request_failed(api_response)
			? api_response.file_data
			: null
		// removed meanwhile, or its conversation left the screen
		if (!this._attachments.includes(attachment)) return
		if (!file_data || !file_data.tmp_name) {
			this._remove_attachment(attachment)
			const api_error = request_failed(api_response)
				? api_response.error
				: new ApiError({ code : CLIENT_ERROR.BAD_RESPONSE, message : file.name })
			this._chat_render.add_system_message(error_text(api_error))
			return
		}
		attachment.key_dir		= file_data.key_dir
		attachment.tmp_name		= file_data.tmp_name
		attachment.uploading	= false
		this._chat_render.set_attachment_ready(attachment.chip)
	}//end _attach_file



	/**
	 * _HAS_ROOM_FOR
	 * Whether the next question can carry one more image, by count and by total size.
	 * @param {File|Object} file - {size}
	 * @returns {boolean}
	 */
	_has_room_for(file) {
		const bytes = this._attachments.reduce((sum, a) => sum + (a.size || 0), file.size)
		return this._attachments.length < IMAGES_MAX && bytes <= IMAGES_TOTAL_BYTES
	}//end _has_room_for



	/**
	 * _SAY_IMAGE_NOT_ADDED
	 */
	_say_image_not_added() {
		this._chat_render.add_system_message(
			t('attachments_limit', 'One question carries at most 8 images and 15 MB in all. This image was not added.')
		)
	}//end _say_image_not_added



	/**
	 * _SHOW_ATTACHMENT
	 * @param {Object} attachment - an entry of `_attachments`; gets its chip
	 */
	_show_attachment(attachment) {
		attachment.chip = this._chat_render.add_attachment_chip(
			attachment.name,
			attachment.uploading===true,
			() => this._remove_attachment(attachment)
		)
	}//end _show_attachment



	/**
	 * _REMOVE_ATTACHMENT
	 * @param {Object} attachment
	 */
	_remove_attachment(attachment) {
		this._attachments = this._attachments.filter((a) => a !== attachment)
		this._chat_render.remove_attachment_chip(attachment.chip)
	}//end _remove_attachment



	/**
	 * _TAKE_ATTACHMENTS
	 * The images of the question being sent; none is left for the next one.
	 * @returns {Array<Object>}
	 */
	_take_attachments() {
		const taken = this._attachments
		this._clear_attachments()
		return taken
	}//end _take_attachments



	/**
	 * _GIVE_BACK_ATTACHMENTS
	 * The images of a question that failed, attached again (RDA-1274). Not to another
	 * conversation, nor to a model that sees no images; one that no longer fits beside
	 * those picked meanwhile is said, or the next question would be refused whole.
	 * @param {Object} thread
	 * @param {Array<Object>} images
	 */
	_give_back_attachments(thread, images) {
		const models = this._capabilities ? (this._capabilities.models || []) : []
		const active = models.find((m) => m.id === this._model_id)
		if (this._thread !== thread || !active || active.vision !== true) return
		for (const attachment of images) {
			if (this._has_room_for(attachment)) {
				this._attachments.push(attachment)
				this._show_attachment(attachment)
			} else {
				this._say_image_not_added()
			}
		}
	}//end _give_back_attachments



	/**
	 * _CLEAR_ATTACHMENTS
	 * The pending attachments and their chips, always together (RDA-566): what the chat
	 * shows attached is what the next question sends.
	 */
	_clear_attachments() {
		this._attachments = []
		this._chat_render.clear_attachment_chips()
	}//end _clear_attachments



	// ----- PREFS -----------------------------------------------------------------------

	/**
	 * _READ_PREFS
	 * @returns {Object} {model_id?, mode?}
	 */
	static _read_prefs() {
		try {
			const raw = window.localStorage.getItem(PREFS_KEY)
			if (!raw) return {}
			return JSON.parse(raw) || {}
		} catch(e) { return {} }
	}//end _read_prefs



	/**
	 * _WRITE_PREFS
	 * @param {Object} prefs
	 */
	static _write_prefs(prefs) {
		try {
			window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
		} catch(e) {
			console.warn('[assistant_controller] prefs write failed:', e.message)
		}
	}//end _write_prefs
}//end assistant_controller
