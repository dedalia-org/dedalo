// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global window*/
/*eslint no-undef: "error"*/



// imports
	import { builder_stream } from './builder_stream.js'
	// markdown.render: the module's ONE export is the `markdown` namespace object
	// (shared core/common/js/utils/markdown.js; never exported a bare `render_markdown`).
	import { markdown } from '../../../core/common/js/utils/markdown.js'
	import { request_failed, response_data } from '../../../core/common/js/api_error.js'
	import { handle_api_error } from '../../../core/common/js/error_dispatch.js'
	import { error_text } from '../../../core/common/js/render_api_error.js'
	import { register_error_policy } from '../../../core/common/js/error_policy.js'



// ERROR POLICY. Every site_builder.* failure is about THIS tool's own workspace,
// and the tool owns a full-width pane the user is already looking at — so the
// message belongs inside that pane, not in a page-corner bubble that disappears
// while the operator is reading the chat log. The core codes are untouched: a
// mid-run auth.not_logged still raises the relogin overlay.
//
// The six `site_builder_*` UNDERSCORE aliases are GONE: the engine proxy refuses
// by throwing the registered dotted codes (tools/tool_sitebuilder/server/wire.ts
// siteBuilderFailure / siteBuilderRefusal — one code per refusal, its label the
// sentence error_text renders), and its own terminal stream frame
// now names `site_builder.stream_lost` (same file, sessionStream's pull catch) —
// so every one of them matches `site_builder.*` on the dot.
//
// The daemon's own SSE frame (`replay_failed`, a session backlog it could not
// read back) used to be the one non-registry token reaching this client: the
// engine relays the stream through the stream door now (server/wire.ts
// relaySessionFrames), which turns that frame — and every stored error event —
// into the converter's body for a registered `site_builder.*` code. Its policy
// row is gone with it.
register_error_policy({
	'site_builder.*'	: {action:'inline'}
})



/**
 * SITEBUILDER_CONTROLLER
 * The client state machine for the site-builder workspace: it owns the selected site, the
 * active session, and the DOM of the three panes (sites list, chat, preview), and it is
 * the single place that calls the server (through the tool instance's `tool_request`).
 *
 * All server calls go through one tool_request envelope (dd_tools_api → tool_sitebuilder),
 * so the engine attaches the bearer token and the acting user before proxying to the
 * daemon. The chat stream is the exception — it is an SSE fetch (builder_stream.js).
 *
 * The controller holds NO durable state of its own: sites and sessions live on the daemon.
 * On boot it asks get_status, then list_sites, and renders whatever the server reports.
 *
 * @param {Object} tool  the tool_sitebuilder instance (provides tool_request + get_label)
 * @param {Object} nodes {root, sites, chat, preview}
 */
export const sitebuilder_controller = function(tool, nodes) {

	this.tool			= tool
	this.nodes			= nodes
	this.sites			= []
	this.selected		= null   // slug
	this.session_id		= null
	this.last_seq		= -1     // highest event of session_id already on screen
	this.can_publish	= false
	this.stream_abort	= null
	this.building		= new Set() // slugs with a build in flight
}



/**
 * REQUEST
 * One tool_request round-trip. Returns the API envelope: `request_failed(res)` is THE
 * failure test and `res.error` is the ApiError (api_error.js) carrying the registry code.
 */
sitebuilder_controller.prototype.request = async function(action, options) {

	const self = this
	return self.tool.tool_request({ action: action, options: options || {} })
}//end request



/**
 * REPORT
 * Route a failed envelope through the ONE dispatcher. No local code→prose map: the
 * message comes from the registry label (render_api_error), and the SURFACE from the
 * policy registered above (inline, in this tool's chat pane).
 *
 * @param {Object} api_response - a failed envelope (request_failed(api_response)===true)
 * @returns {Promise<Object>} {recovered, action}
 */
sitebuilder_controller.prototype.report = function(api_response) {

	const self = this
	return handle_api_error(api_response.error, {
		wrapper	: self.chat_log || self.nodes.root,
		scope	: 'tool_sitebuilder'
	})
}//end report



/**
 * BOOT
 * Ask the daemon (via the engine) whether it is reachable and whether this user may
 * publish, then load the site list. A daemon that is unconfigured or unreachable renders a
 * single empty-state message instead of the workspace.
 */
sitebuilder_controller.prototype.boot = async function() {

	const self = this

	const status = await self.request('get_status', {})
	if (request_failed(status)) {
		return self.render_empty_state(error_text(status.error))
	}
	const value = response_data(status) || {}
	// STATE, not error: the daemon answered, and what it answered is "there is
	// nothing to build against". Prose, not a code.
	if (value.configured === false) return self.render_empty_state(self.label('sitebuilder_unconfigured', 'The site builder is not configured on this server.'))
	if (value.reachable === false) return self.render_empty_state(self.label('sitebuilder_unreachable', 'The site builder service is not reachable right now.'))

	self.can_publish = value.can_publish === true
	await self.refresh_sites()
}//end boot



/**
 * REFRESH_SITES
 * Reload the site list and repaint the left pane, preserving the current selection.
 */
sitebuilder_controller.prototype.refresh_sites = async function() {

	const self = this

	const res = await self.request('list_sites', {})
	if (request_failed(res)) return self.report(res)
	self.sites = response_data(res)?.data || []
	self.render_sites()
}//end refresh_sites



/**
 * RENDER_SITES
 * Left pane: a "New site" control and a selectable list of every site (collaborative —
 * all sites are visible and editable by any granted user).
 */
sitebuilder_controller.prototype.render_sites = function() {

	const self	= this
	const pane	= self.nodes.sites
	pane.replaceChildren()

	// New-site control.
	const create = document.createElement('div')
	create.className = 'sb_create'
	const slug_input = document.createElement('input')
	slug_input.type = 'text'
	slug_input.placeholder = 'my-site'
	slug_input.className = 'sb_slug_input'
	const name_input = document.createElement('input')
	name_input.type = 'text'
	name_input.placeholder = self.label('sitebuilder_new_site', 'New site')
	name_input.className = 'sb_name_input'
	// THE DOMAIN. Required by the server: it is what pairs the site with the web space the
	// administrator provisioned for that hostname, and no rule turns a slug into a domain
	// (it needs DNS, a web-server entry and a certificate). A hint, not a picker: the
	// hostnames a server is provisioned for are not something this tool can enumerate.
	const domain_input = document.createElement('input')
	domain_input.type = 'text'
	domain_input.placeholder = 'www.example.org'
	domain_input.className = 'sb_domain_input'
	const create_btn = document.createElement('button')
	create_btn.textContent = '+'
	create_btn.title = self.label('sitebuilder_new_site', 'New site')
	create_btn.addEventListener('click', () =>
		self.create_site(slug_input.value, name_input.value, domain_input.value)
	)
	create.append(slug_input, name_input, domain_input, create_btn)
	pane.appendChild(create)

	// Site list.
	const list = document.createElement('ul')
	list.className = 'sb_site_list'
	for (const site of self.sites) {
		const manifest = site.manifest || {}
		const li = document.createElement('li')
		li.className = 'sb_site' + (manifest.slug === self.selected ? ' is_selected' : '')
		const label = document.createElement('span')
		label.className = 'sb_site_name'
		label.textContent = manifest.name || manifest.slug
		const state = document.createElement('span')
		state.className = 'sb_site_state'
		state.textContent = site.session && site.session.state === 'running' ? '●' : ''
		li.append(label, state)
		li.addEventListener('click', () => self.select_site(manifest.slug))
		list.appendChild(li)
	}
	pane.appendChild(list)
}//end render_sites



/**
 * CREATE_SITE
 * Create a site (create_site action), then reload the list and select the new one so the
 * user lands straight in its workspace. Slug, name and DOMAIN are all required
 * client-side; the server validates all three again, and the domain a third time against
 * the sites its administrator has actually provisioned.
 */
sitebuilder_controller.prototype.create_site = async function(slug, name, domain) {

	const self = this
	if (!slug || !name || !domain) return self.toast('A slug, a name and a domain are required.')
	const res = await self.request('create_site', {
		slug	: slug.trim(),
		name	: name.trim(),
		domain	: domain.trim().toLowerCase()
	})
	if (request_failed(res)) return self.report(res)
	await self.refresh_sites()
	self.select_site(slug.trim())
}//end create_site



/**
 * SELECT_SITE
 * Switch the workspace to a site. Clears the previous session and tears down any live
 * stream first (a leftover stream would keep writing into the new site's chat log), then
 * repaints the three panes and loads the site's preview + session history.
 *
 * EVERY ANSWER BELONGS TO THE SITE IT WAS ASKED FOR. The user may select another site while a
 * request is on its way, so each method keeps the slug it started with and drops, or reports
 * elsewhere, an answer that arrives when that site is no longer the selected one.
 */
sitebuilder_controller.prototype.select_site = async function(slug) {

	const self = this
	self.selected = slug
	self.leave_session()
	// the pane belongs to the site left: its Publish button must not outlive it
	self.nodes.preview.replaceChildren()
	self.render_sites()
	self.render_chat_shell()
	await Promise.all([self.load_preview(), self.load_history()])
}//end select_site



/**
 * LEAVE_SESSION
 * Forget the session on screen and close its stream. The agent itself is not touched: a
 * running one goes on, and is found again when its site is selected (load_history).
 */
sitebuilder_controller.prototype.leave_session = function() {

	const self = this
	self.join_session(null)
	self.abort_stream()
}//end leave_session



/**
 * JOIN_SESSION
 * The session this pane talks to. Its events are counted from none seen.
 * @param {string|null} session_id
 */
sitebuilder_controller.prototype.join_session = function(session_id) {

	const self = this
	self.session_id	= session_id
	self.last_seq	= -1
}//end join_session



/**
 * DELETE_SITE
 * Delete the selected site (delete_site action) after a blocking confirm. On success the
 * selection is cleared and the chat/preview panes are emptied — the site no longer exists.
 */
sitebuilder_controller.prototype.delete_site = async function() {

	const self = this
	if (!self.selected) return
	// eslint-disable-next-line no-alert
	if (!window.confirm('Delete site "' + self.selected + '"? This cannot be undone.')) return
	const slug = self.selected
	const res = await self.request('delete_site', { slug: slug })
	if (request_failed(res)) return self.report(res)
	if (self.selected === slug) {
		self.selected = null
		self.leave_session()
		self.nodes.chat.replaceChildren()
		self.nodes.preview.replaceChildren()
	}
	await self.refresh_sites()
}//end delete_site



/**
 * RENDER_CHAT_SHELL
 * Center pane: a message log, a composer with send/stop, and a build button. Reused across
 * selection changes; the log is repopulated by load_history and the live stream.
 */
sitebuilder_controller.prototype.render_chat_shell = function() {

	const self	= this
	const pane	= self.nodes.chat
	pane.replaceChildren()
	if (!self.selected) return

	const log = document.createElement('div')
	log.className = 'sb_chat_log'
	self.chat_log = log

	const composer = document.createElement('div')
	composer.className = 'sb_composer'
	const textarea = document.createElement('textarea')
	textarea.placeholder = 'Describe the site or the change you want…'
	textarea.className = 'sb_prompt'
	self.prompt_input = textarea

	const send = document.createElement('button')
	send.textContent = 'Send'
	send.className = 'sb_send'
	send.addEventListener('click', () => self.send())

	const stop = document.createElement('button')
	stop.textContent = 'Stop'
	stop.className = 'sb_stop'
	stop.disabled = true
	stop.addEventListener('click', () => self.stop())
	self.stop_btn = stop

	const build = document.createElement('button')
	build.textContent = self.label('sitebuilder_build', 'Build')
	build.className = 'sb_build'
	build.addEventListener('click', () => self.run_build())

	const del = document.createElement('button')
	del.textContent = 'Delete site'
	del.className = 'sb_delete'
	del.addEventListener('click', () => self.delete_site())

	composer.append(textarea, send, stop, build, del)
	pane.append(log, composer)
}//end render_chat_shell



/**
 * LOAD_HISTORY
 * Fetch the site's past sessions (session_history) and note how many exist. A session that
 * is still RUNNING is joined: its events are replayed and followed and Stop works, whoever's
 * page started it — after a reload, or after coming back from another site (RDA-330). A
 * finished one is not replayed; a full past-session browser is a later refinement.
 */
sitebuilder_controller.prototype.load_history = async function() {

	const self = this
	const slug = self.selected
	if (!slug) return
	const res = await self.request('session_history', { slug: slug })
	if (request_failed(res) || self.selected !== slug) return
	const sessions = response_data(res)?.data || []
	if (sessions.length > 0 && self.chat_log) {
		const note = document.createElement('div')
		note.className = 'sb_history_note'
		note.textContent = sessions.length + ' previous session(s).'
		self.chat_log.appendChild(note)
	}
	const running = sessions.find((session) => session.state === 'running')
	// a session the user started meanwhile is the current one already
	if (running && !self.session_id) {
		self.join_session(running.session_id)
		self.open_stream()
	}
}//end load_history



/**
 * SEND
 * Start a new session for the selected site with the composer's prompt — or send the message
 * to the open one — then open the SSE stream and render events as they arrive. An answer that
 * arrives after another site was selected is not bound to that site (RDA-329): the agent it
 * started is found again when its own site is selected.
 */
sitebuilder_controller.prototype.send = async function() {

	const self = this
	const slug = self.selected
	if (!slug) return
	const prompt = (self.prompt_input.value || '').trim()
	if (!prompt) return

	self.append_user(prompt)
	self.prompt_input.value = ''

	const session_id = self.session_id
	const res = session_id
		? await self.request('session_message', { session_id: session_id, message: prompt })
		: await self.request('session_start', { slug: slug, prompt: prompt })
	if (self.selected !== slug) return
	if (request_failed(res)) return self.report(res)
	const started = session_id || response_data(res)?.session_id
	if (started !== self.session_id) self.join_session(started || null)

	self.open_stream()
}//end send



/**
 * OPEN_STREAM
 * Subscribe to the current session's event stream after the last event on screen (replay +
 * tail) and render each new one once: the log is never cleared between turns, so a replay
 * from the start would print every earlier turn again (RDA-287). Closes when the turn ends.
 *
 * A stream that breaks says nothing about the agent, which goes on: Stop stays available
 * (RDA-330) until the daemon answers that no turn is running.
 */
sitebuilder_controller.prototype.open_stream = function() {

	const self = this
	if (!self.session_id) return
	self.abort_stream()
	const stream = new AbortController()
	self.stream_abort = stream
	self.set_running(true)
	// a stream replaced or torn down has no say in the pane
	const live = () => self.stream_abort === stream

	builder_stream({
		options	: { session_id: self.session_id, after: self.last_seq },
		signal	: stream.signal,
		on_event: (stored) => {
			if (!live() || stored.seq <= self.last_seq) return
			self.last_seq = stored.seq
			self.render_event(stored.body)
		},
		// on_error carries an ApiError (builder_stream.js): the dispatcher owns the
		// surface, so a session that died mid-build raises the relogin overlay
		// instead of a line in a chat log nobody can act on.
		on_error: async (api_error) => {
			if (!live()) return
			await handle_api_error(api_error, {
				wrapper	: self.chat_log || self.nodes.root,
				scope	: 'tool_sitebuilder'
			})
		},
		on_done	: () => {
			if (!live()) return
			self.set_running(false)
			self.load_preview()
		}
	})
}//end open_stream



/**
 * RENDER_EVENT
 * Turn one daemon StoredEvent body into a chat-log line. Each `body.type` maps to a styled
 * line; `text` is the exception — it is accumulated into a grouped agent block by
 * append_agent_text. An unknown type is ignored so a newer daemon can add event kinds
 * without breaking an older client.
 */
sitebuilder_controller.prototype.render_event = function(body) {

	const self = this
	if (!self.chat_log) return
	switch (body.type) {
		case 'turn_start':
			self.append_line('sb_turn', '— turn ' + body.turn + ' —')
			break
		case 'text':
			self.append_agent_text(body.text)
			break
		case 'tool':
			self.append_line('sb_tool', '⚙ ' + (body.summary || body.name))
			break
		case 'file_change':
			self.append_line('sb_files', '✎ ' + body.files.length + ' file(s): ' + body.files.slice(0, 6).join(', '))
			break
		case 'error':
			// THE STREAM DOOR (WIRE-MAP): an error event carries the converter's body
			// (`body.error` — code, label_key, retryable) and never the daemon's prose;
			// the line is the code's LABEL. An agent that exited non-zero adds its own
			// words (`agent_output`), shown as the AGENT's output, never as the error.
			self.append_line('sb_error', '✖ ' + error_text(body.error))
			if (typeof body.agent_output==='string' && body.agent_output.length) {
				self.append_line('sb_agent_output', body.agent_output)
			}
			break
		case 'turn_end':
			self.append_line('sb_turn_end', body.state === 'idle' ? '✓ done' : ('■ ' + body.state))
			break
		default:
			break
	}
}//end render_event



/**
 * STOP
 * Interrupt the running turn: ask the daemon to stop (session_stop), then tear down the
 * local stream. A refused stop is REPORTED and Stop stays available — the agent is still
 * editing the site and spending (RDA-330); only "no turn is running" counts as stopped.
 */
sitebuilder_controller.prototype.stop = async function() {

	const self = this
	const session_id = self.session_id
	if (!session_id) return
	const res = await self.request('session_stop', { session_id: session_id })
	if (self.session_id !== session_id) return
	if (request_failed(res) && res.error.code !== 'site_builder.not_running') return self.report(res)
	self.abort_stream()
	self.set_running(false)
}//end stop



/**
 * RUN_BUILD
 * Trigger a build (build action) and start polling its outcome. `building` guards against a
 * second build of the same site while one is in flight.
 */
sitebuilder_controller.prototype.run_build = async function() {

	const self = this
	const slug = self.selected
	if (!slug || self.building.has(slug)) return
	self.building.add(slug)
	self.append_line('sb_build_status', 'Building…')
	const res = await self.request('build', { slug: slug })
	if (request_failed(res)) { self.building.delete(slug); return self.report(res) }
	self.poll_build(slug, response_data(res)?.build_id)
}//end run_build



/**
 * POLL_BUILD
 * Poll get_build every 1.5s until the outcome is no longer 'running'. On success it reloads
 * the preview cache-busted so the freshly built output is shown; on failure it writes the
 * error into the chat log. Self-rescheduling via setTimeout — there is no separate timer to
 * clear because each tick either reschedules itself or stops.
 *
 * It follows the site the build STARTED on, whichever is selected now (RDA-288): the outcome
 * of another site's build is one notice naming it. A poll that could not be answered is not a
 * failed build: a passing failure (network, 5xx) is asked again, a refusal is reported as one.
 *
 * @param {string} slug - the site being built
 * @param {string} build_id
 */
sitebuilder_controller.prototype.poll_build = async function(slug, build_id) {

	const self = this
	const res		= await self.request('get_build', { slug: slug, build_id: build_id })
	const failed	= request_failed(res)
	const record	= (!failed && response_data(res)) || {}
	if (record.outcome === 'running' || (failed && may_pass(res.error))) {
		window.setTimeout(() => self.poll_build(slug, build_id), 1500)
		return
	}
	self.building.delete(slug)
	if (failed) return self.report(res)
	if (self.selected !== slug) {
		self.toast('Build of "' + slug + '" ' + (record.outcome === 'success' ? 'finished.' : 'failed.'))
		return
	}
	if (record.outcome === 'success') {
		self.append_line('sb_build_status', '✓ Built. Reloading preview…')
		await self.load_preview(true)
	} else {
		self.append_line('sb_error', '✖ Build failed: ' + (record.error || 'see log'))
	}
}//end poll_build



/** Whether the same request may be answered later unchanged (network, timeout, 5xx). */
const may_pass = (api_error) =>
	api_error.retryable === true || api_error.transport === true || api_error.status >= 500



/** The preview's address, with a fresh query when the browser must not answer from its cache. */
const preview_src = (url, bust) => {
	if (!bust) return url
	return url + (url.includes('?') ? '&' : '?') + 'v=' + Date.now()
}



/**
 * LOAD_PREVIEW
 * Right pane: an iframe on the site's preprod URL, a reload/open control, and — for a
 * publisher — a Publish button with a confirm dialog.
 */
sitebuilder_controller.prototype.load_preview = async function(bust) {

	const self = this
	const slug = self.selected
	if (!slug) return
	const res = await self.request('preview', { slug: slug })
	if (request_failed(res) || self.selected !== slug) return
	const preview = response_data(res) || {}

	const pane = self.nodes.preview
	pane.replaceChildren()

	const bar = self.preview_bar(preview, slug)

	const frame = document.createElement('iframe')
	frame.className = 'sb_preview_frame'
	// SANDBOX: 'allow-scripts' AND NOTHING ELSE.
	// The framed document is arbitrary agent-generated HTML/JS. Pairing 'allow-scripts'
	// with 'allow-same-origin' is the one combination that is worth nothing when the frame
	// is cross-origin and worth everything when it is not: on a preprod co-located with the
	// engine the agent's script would run AT THE ENGINE ORIGIN — reading the operator's
	// session cookie and driving the API as the logged-in operator. The preview needs only
	// scripts to render, so the attribute states the guarantee instead of borrowing it from
	// a deployment assumption. Gated by test/unit/sitebuilder_path_confinement_tripwire.
	frame.setAttribute('sandbox', 'allow-scripts')
	frame.src = preview_src(preview.url || 'about:blank', bust)

	pane.append(bar, frame)
}//end load_preview



/**
 * PREVIEW_BAR
 * The preview pane's controls: reload, open in its own tab, and — for a publisher — Publish,
 * for the release this preview shows, of the site it was loaded for.
 */
sitebuilder_controller.prototype.preview_bar = function(preview, slug) {

	const self = this
	const bar = document.createElement('div')
	bar.className = 'sb_preview_bar'
	const reload = document.createElement('button')
	reload.textContent = 'Reload'
	reload.addEventListener('click', () => self.load_preview(true))
	const open = document.createElement('a')
	open.textContent = 'Open ↗'
	open.target = '_blank'
	open.rel = 'noopener'
	open.href = preview.url || '#'
	bar.append(reload, open)

	if (self.can_publish) {
		const publish = document.createElement('button')
		publish.textContent = self.label('sitebuilder_publish', 'Publish')
		publish.className = 'sb_publish'
		// nothing built yet: nothing to approve
		publish.disabled = !preview.release
		publish.addEventListener('click', () => self.publish(preview, slug))
		bar.appendChild(publish)
	}

	return bar
}//end preview_bar



/**
 * PUBLISH
 * Push the site live (publish action) after a blocking confirm that shows the public URL.
 * What goes live is the release THIS preview shows: it is named, and the daemon refuses
 * when the draft has been rebuilt since (`site_builder.preview_changed`) — the new draft is
 * then loaded, because that is what has to be reviewed.
 * The button only exists when can_publish is true, but the server re-checks the publisher
 * gate and the confirm flag regardless — this dialog is UX, not the security boundary.
 */
sitebuilder_controller.prototype.publish = async function(preview, slug = this.selected) {

	const self = this
	if (!slug) return
	// eslint-disable-next-line no-alert
	if (!window.confirm('Publish "' + slug + '" to production?\nIt will be public at:\n' + (preview.production_url || ''))) return
	const res = await self.request('publish', { slug: slug, release: preview.release, confirm: true })
	if (request_failed(res)) {
		self.report(res)
		if (res.error.code === 'site_builder.preview_changed' && self.selected === slug) await self.load_preview(true)
		return
	}
	const url = response_data(res)?.url || preview.production_url
	self.toast('Published' + (url ? ': ' + url : '.'))
}//end publish



// --- small helpers ---

/** Toggle the Stop button: enabled only while a turn is streaming. */
sitebuilder_controller.prototype.set_running = function(running) {

	const self = this
	if (self.stop_btn) self.stop_btn.disabled = !running
}//end set_running



/**
 * Tear down the live SSE stream if one is open. Aborting the AbortController closes the
 * fetch, which the engine's pass-through cancel() propagates upstream to the daemon leg.
 * Idempotent — safe to call when no stream is running.
 */
sitebuilder_controller.prototype.abort_stream = function() {

	const self = this
	if (self.stream_abort) { self.stream_abort.abort(); self.stream_abort = null }
}//end abort_stream



/**
 * Append one styled line to the chat log and scroll to it. Uses textContent (not innerHTML)
 * — these lines carry daemon-supplied text (tool summaries, file names, errors) and must
 * never be interpreted as markup. append_agent_text is the only path that renders HTML.
 */
sitebuilder_controller.prototype.append_line = function(cls, text) {

	const self = this
	if (!self.chat_log) return
	const line = document.createElement('div')
	line.className = 'sb_line ' + cls
	line.textContent = text
	self.chat_log.appendChild(line)
	self.chat_log.scrollTop = self.chat_log.scrollHeight
}//end append_line



/** Echo the user's own prompt into the log immediately, before the daemon answers. */
sitebuilder_controller.prototype.append_user = function(text) {

	const self = this
	if (!self.chat_log) return
	const line = document.createElement('div')
	line.className = 'sb_line sb_user'
	line.textContent = text
	self.chat_log.appendChild(line)
	self.chat_log.scrollTop = self.chat_log.scrollHeight
}//end append_user



/**
 * APPEND_AGENT_TEXT
 * Stream agent prose into the log. The daemon emits `text` in many small deltas; rather
 * than a line per delta, consecutive deltas are accumulated onto one block (its raw source
 * stashed in dataset.raw) and re-rendered as markdown on each arrival. The `:last-child`
 * selector is what breaks the grouping: once any other event appends a line the agent block
 * is no longer the last child, so the next text run opens a fresh block.
 */
sitebuilder_controller.prototype.append_agent_text = function(text) {

	const self = this
	if (!self.chat_log) return
	// Group consecutive agent text into one rendered block (see the docblock: the
	// :last-child selector is the grouping break).
	let block = self.chat_log.querySelector('.sb_agent:last-child')
	if (!block) {
		block = document.createElement('div')
		block.className = 'sb_line sb_agent'
		block.dataset.raw = ''
		self.chat_log.appendChild(block)
	}
	block.dataset.raw += text
	block.innerHTML = markdown.render(block.dataset.raw)
	self.chat_log.scrollTop = self.chat_log.scrollHeight
}//end append_agent_text



/**
 * RENDER_EMPTY_STATE
 * Replace the whole workspace with a single explanatory line when there is nothing to build
 * against. Takes the SENTENCE, never a code: the two callers are a state the daemon
 * reported (unconfigured / unreachable) and an ApiError already resolved through
 * `error_text` — the local code→prose map that used to live here is gone with the
 * server-side registry that owns those words now.
 *
 * textContent, never innerHTML: the sentence can carry the server's own message.
 *
 * @param {string} message
 */
sitebuilder_controller.prototype.render_empty_state = function(message) {

	const self = this
	self.nodes.root.replaceChildren()
	const box = document.createElement('div')
	box.className = 'sb_empty'
	box.textContent = message || 'The site builder is unavailable.'
	self.nodes.root.appendChild(box)
}//end render_empty_state



sitebuilder_controller.prototype.toast = function(text) {
	// Minimal, non-blocking notice. A richer notification surface is a later refinement.
	// eslint-disable-next-line no-console
	console.warn('[site_builder]', text)
	this.append_line('sb_notice', text)
}//end toast



/** Resolve a localized tool label by name, falling back to the given literal when absent. */
sitebuilder_controller.prototype.label = function(name, fallback) {

	const self = this
	if (self.tool && typeof self.tool.get_tool_label === 'function') {
		const value = self.tool.get_tool_label(name)
		if (value) return value
	}
	return fallback
}//end label
