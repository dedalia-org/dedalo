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



// ERROR POLICY. Every site_builder.* failure is about THIS tool's own workspace and is
// written in its conversation (show_error), where it stays. `silent` is the policy's word
// for "the caller renders it": the page's every-request listener hears each failure too, and
// under any other action it raised a toast for what the conversation already says. The core
// codes are untouched: a mid-run auth.not_logged still raises the relogin overlay.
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
	'site_builder.*'	: {action:'silent'}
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
	this.session_own	= true   // false: another user's, shown but never continued
	this.last_seq		= -1     // highest event of session_id already on screen
	this.echoed			= null   // the prompt already on screen when its turn starts
	this.can_publish	= false
	this.stream_abort	= null
	this.building		= new Set() // slugs with a build in flight
	this.build_line		= null   // the line saying how the selected site's build goes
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
 * Show a failed envelope (request_failed(api_response)===true).
 */
sitebuilder_controller.prototype.report = function(api_response) {

	return this.show_error(api_response.error)
}//end report



/**
 * SHOW_ERROR
 * This tool's own failures become a line of the conversation; any other code goes to the ONE
 * dispatcher, whose policy names its surface. No local code→prose map: the message is the
 * registry label (render_api_error).
 *
 * @param {ApiError} api_error
 */
sitebuilder_controller.prototype.show_error = function(api_error) {

	const self = this
	if (!api_error.code.startsWith('site_builder.')) {
		return handle_api_error(api_error, { scope: 'tool_sitebuilder' })
	}
	self.append_line('sb_error', '✖ ' + error_text(api_error))
	// on a phone the conversation stands under the list and over the preview
	self.chat_log?.lastElementChild?.scrollIntoView({ block: 'nearest' })
}//end show_error



/**
 * RENDER_EMPTY_LOG
 * The conversation pane with no site open: what the tool has to say is still read there.
 */
sitebuilder_controller.prototype.render_empty_log = function() {

	const self = this
	self.chat_log = document.createElement('div')
	self.chat_log.className = 'sb_chat_log'
	self.nodes.chat.replaceChildren(self.chat_log)
}//end render_empty_log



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
	self.render_empty_log()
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
	slug_input.placeholder = self.label('sitebuilder_slug_example', 'my-site')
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
		// the daemon names every site itself: one whose site.json cannot be read has no manifest
		const slug = site.slug || site.manifest?.slug
		const li = document.createElement('li')
		li.className = 'sb_site' + (slug === self.selected ? ' is_selected' : '')
		const label = document.createElement('span')
		label.className = 'sb_site_name'
		label.textContent = (site.problem ? '⚠ ' : '') + (site.manifest?.name || slug)
		const state = document.createElement('span')
		state.className = 'sb_site_state'
		state.textContent = site.session && site.session.state === 'running' ? '●' : ''
		li.append(label, state)
		li.addEventListener('click', () => self.select_site(slug))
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
	if (!slug || !name || !domain) return self.toast(self.label('sitebuilder_create_needs', 'A short name, a title and a domain are required.'))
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
	self.draft_node			= document.createElement('div')
	self.production_node	= document.createElement('div')
	self.nodes.preview.replaceChildren(self.draft_node, self.production_node)
	self.render_sites()
	const problem = self.sites.find((site) => site.slug === slug)?.problem
	self.render_chat_shell(problem)
	if (problem) {
		self.toast(self.site_problem_text(problem))
		return self.load_releases()
	}
	self.follow_build(slug)
	await Promise.all([self.load_preview(), self.load_history(), self.load_releases()])
}//end select_site



/** Why a site in the list cannot be worked on; its public pages can still be managed. */
sitebuilder_controller.prototype.site_problem_text = function(problem) {

	const self = this
	return problem === 'workspace_missing'
		? self.label('sitebuilder_workspace_missing', 'This site was deleted, and its public pages are still online.')
		: self.label('sitebuilder_manifest_unreadable', 'The file that describes this site cannot be read, so it cannot be edited or built. Its public pages are not affected.')
}//end site_problem_text



/**
 * LEAVE_SESSION
 * Forget the session on screen and close its stream. The agent itself is not touched: a
 * running one goes on, and is found again when its site is selected (load_history).
 */
sitebuilder_controller.prototype.leave_session = function() {

	const self = this
	self.join_session(null)
	self.echoed = null // the log it was printed in is left too (RDA-762)
	self.abort_stream()
}//end leave_session



/**
 * JOIN_SESSION
 * The session this pane shows. Its events are counted from none seen.
 * @param {string|null} session_id
 * @param {boolean} own - false: another user's, which can be watched and stopped (a global
 *	administrator sees every session) but is never what the next message continues
 */
sitebuilder_controller.prototype.join_session = function(session_id, own = true) {

	const self = this
	self.session_id		= session_id
	self.session_own	= own
	self.last_seq	= -1
}//end join_session



/**
 * DELETE_SITE
 * Delete the selected site (delete_site action) after a blocking confirm. A delete alone leaves
 * the PUBLIC pages online: the dialog says so with their address, and taking them down is a
 * second question of its own (RDA-544). What the daemon left behind is shown, never dropped.
 */
sitebuilder_controller.prototype.delete_site = async function() {

	const self = this
	const slug = self.selected
	if (!slug) return
	// asked now: the page may have been open since before the site was published
	const releases = await self.request('releases', { slug: slug })
	if (request_failed(releases)) return self.report(releases)
	const { current, url } = response_data(releases) || {}
	const options = self.confirm_delete(slug, current ? url : null)
	if (!options) return
	const res = await self.request('delete_site', options)
	if (request_failed(res)) {
		self.report(res)
		return self.refresh_sites()
	}
	if (self.selected === slug) {
		self.selected = null
		self.leave_session()
		self.nodes.preview.replaceChildren()
		self.render_empty_log()
	}
	self.report_deleted(slug, response_data(res) || {}, current ? url : null)
	await self.refresh_sites()
}//end delete_site



/**
 * CONFIRM_DELETE
 * @param {string} slug
 * @param {string|null} public_url - where the site is public now, null when it is not
 * @returns {Object|null} the options of delete_site; null when the user declines
 */
sitebuilder_controller.prototype.confirm_delete = function(slug, public_url) {

	const self = this
	const purge = { slug: slug, purge_prod: true, confirm: true }
	const purge_question = self.label('sitebuilder_confirm_purge', 'Take the PUBLIC site offline too?\n{0}\nOK removes its pages and every earlier version. Cancel leaves them online.', public_url)
	const gone = self.sites.find((site) => site.slug === slug)?.problem === 'workspace_missing'
	// only the public pages are left to remove
	// eslint-disable-next-line no-alert
	if (gone) return window.confirm(purge_question) ? purge : null
	const question = self.label('sitebuilder_confirm_delete', 'Delete site "{0}"? Its workspace, its conversations and its draft are removed. This cannot be undone.', slug)
	const online = public_url
		? '\n\n' + self.label('sitebuilder_stays_online', 'The public site stays online at {0}: the next question is about that.', public_url)
		: ''
	// eslint-disable-next-line no-alert
	if (!window.confirm(question + online)) return null
	// eslint-disable-next-line no-alert
	return public_url && window.confirm(purge_question) ? purge : { slug: slug }
}//end confirm_delete



/** Say what a delete left: a public site still online, and each surface the daemon did not touch. */
sitebuilder_controller.prototype.report_deleted = function(slug, result, public_url) {

	const self = this
	const skipped = result.skipped_surfaces || []
	const prod_kept = !result.purged_prod || skipped.some((entry) => entry.surface === 'prod')
	self.toast(self.label('sitebuilder_deleted', 'Site "{0}" deleted.', slug))
	if (public_url && prod_kept) {
		self.toast(self.label('sitebuilder_still_online', 'Its public pages are still online: {0}', public_url))
	}
	for (const entry of skipped) {
		self.append_line('sb_error', self.label('sitebuilder_left_behind', 'Not removed ({0}): {1}', self.surface_name(entry.surface), entry.reason))
	}
}//end report_deleted



/** The daemon's name of a surface, in the words the rest of the tool uses for it. */
sitebuilder_controller.prototype.surface_name = function(surface) {

	const self = this
	return surface === 'prod'
		? self.label('sitebuilder_surface_prod', 'public pages')
		: self.label('sitebuilder_surface_preprod', 'draft')
}//end surface_name



/**
 * RENDER_CHAT_SHELL
 * Center pane: a message log, a composer with send/stop, and a build button. Reused across
 * selection changes; the log is repopulated by load_history and the live stream. A site that
 * cannot be worked on (`problem`) gets the log and Delete alone.
 */
sitebuilder_controller.prototype.render_chat_shell = function(problem) {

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
	textarea.placeholder = self.label('sitebuilder_prompt', 'Describe the site or the change you want…')
	textarea.className = 'sb_prompt'
	self.prompt_input = textarea

	const send = document.createElement('button')
	send.textContent = self.label('sitebuilder_send', 'Send')
	send.className = 'sb_send'
	send.addEventListener('click', () => self.send())

	const stop = document.createElement('button')
	stop.textContent = self.label('sitebuilder_stop', 'Stop')
	stop.className = 'sb_stop'
	stop.disabled = true
	stop.addEventListener('click', () => self.stop())
	self.stop_btn = stop

	const build = document.createElement('button')
	build.textContent = self.label('sitebuilder_build', 'Build')
	build.className = 'sb_build'
	build.addEventListener('click', () => self.run_build())

	const del = document.createElement('button')
	del.textContent = self.label('sitebuilder_delete_site', 'Delete site')
	del.className = 'sb_delete'
	del.addEventListener('click', () => self.delete_site())

	const fresh = document.createElement('button')
	fresh.textContent = self.label('sitebuilder_new_conversation', 'New conversation')
	fresh.className = 'sb_new_conversation'
	fresh.addEventListener('click', () => self.new_conversation())
	self.new_btn = fresh

	composer.append(...(problem ? [del] : [textarea, send, stop, fresh, build, del]))
	pane.append(log, composer)
}//end render_chat_shell



/**
 * LOAD_HISTORY
 * Join the conversation this user would go on with: a session that is RUNNING — its events are
 * replayed and followed and Stop works, after a reload or after coming back from another site
 * (RDA-330) — else their own newest one, whose next message continues it (RDA-577). A session
 * of somebody else is never continued here; when one is at work, the pane says the site is busy.
 * @param {boolean} unanswered - a message got no answer in time: the turn it may have started is
 *	followed even with a session on screen, that same one included (RDA-716)
 */
sitebuilder_controller.prototype.load_history = async function(unanswered = false) {

	const self = this
	const slug = self.selected
	if (!slug) return
	const res = await self.request('session_history', { slug: slug })
	if (self.selected !== slug) return
	if (request_failed(res)) return self.report(res)
	const history = response_data(res) || {}
	const sessions = history.data || []
	const running = sessions.find((session) => session.state === 'running')
	if (history.other_running || running?.own === false) {
		self.toast(self.label('sitebuilder_other_at_work', 'Another user\'s agent is working on this site. You can send a message when it finishes.'))
	}
	if (unanswered && running) return self.follow_session(running)
	// newest first; a session the user started meanwhile is the current one already
	const current = running || sessions.find((session) => session.own)
	if (current && !self.session_id) self.follow_session(current)
}//end load_history



/** Show a session of the history: the one on screen goes on after its last event, another from its first. */
sitebuilder_controller.prototype.follow_session = function(session) {

	const self = this
	if (session.session_id !== self.session_id) {
		self.join_session(session.session_id, session.own !== false)
	}
	self.open_stream(session.state === 'running')
}//end follow_session



/**
 * NEW_CONVERSATION
 * Leave the conversation on screen: the next message starts another. A running turn is not
 * touched, and the daemon refuses a second one on the site until it ends.
 */
sitebuilder_controller.prototype.new_conversation = function() {

	const self = this
	if (!self.selected) return
	self.leave_session()
	self.render_chat_shell()
	self.prompt_input.focus()
}//end new_conversation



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
	self.echoed = prompt
	self.prompt_input.value = ''

	const session_id = self.session_own ? self.session_id : null
	const res = session_id
		? await self.request('session_message', { session_id: session_id, message: prompt })
		: await self.request('session_start', { slug: slug, prompt: prompt })
	if (self.selected !== slug) return
	if (request_failed(res)) {
		self.report(res)
		// it may have started: what runs is found, watched and stoppable
		if (outcome_unknown(res)) await self.load_history(true)
		return
	}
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
 *
 * @param {boolean} running - false for a finished conversation that is only read again
 */
sitebuilder_controller.prototype.open_stream = function(running = true) {

	const self = this
	if (!self.session_id) return
	self.abort_stream()
	const stream = new AbortController()
	self.stream_abort = stream
	self.set_running(running)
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
		on_error: (api_error) => {
			if (live()) self.show_error(api_error)
		},
		on_done	: () => {
			if (!live()) return
			self.set_running(false)
			if (running) self.load_preview()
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
			// a turn read again brings its own prompt; one just sent is on screen already
			if (body.prompt && body.prompt.trim() !== self.echoed) self.append_user(body.prompt)
			self.echoed = null
			self.append_line('sb_turn', '— ' + self.label('sitebuilder_turn', 'Turn {0}', body.turn) + ' —')
			break
		case 'text':
			self.append_agent_text(body.text)
			break
		case 'tool':
			self.append_line('sb_tool', '⚙ ' + (body.summary || body.name))
			break
		case 'file_change':
			// `truncated`: the daemon names only the first files of a very long list
			self.append_line('sb_files', '✎ ' + self.label('sitebuilder_files_changed', 'Files changed ({0}): {1}', body.files.length + (body.truncated ? '+' : ''), body.files.slice(0, 6).join(', ')))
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
			self.append_line('sb_turn_end', self.turn_end_text(body.state))
			break
		default:
			break
	}
}//end render_event



/** How a turn ended. A state this client does not know is shown as the daemon names it. */
sitebuilder_controller.prototype.turn_end_text = function(state) {

	const self = this
	if (state === 'idle') return '✓ ' + self.label('sitebuilder_turn_done', 'Finished')
	if (state === 'interrupted') return '■ ' + self.label('sitebuilder_turn_interrupted', 'Stopped before the end')
	return '■ ' + (state === 'error' ? self.label('sitebuilder_turn_error', 'Ended with an error') : state)
}//end turn_end_text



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
	self.show_build_progress(slug)
	const res = await self.request('build', { slug: slug })
	if (request_failed(res)) {
		self.building.delete(slug)
		self.drop_build_progress(slug)
		return self.report(res)
	}
	self.poll_build(slug, response_data(res)?.build_id)
}//end run_build



/**
 * POLL_BUILD
 * Poll get_build every 1.5s until the outcome is no longer 'running'. On success it reloads
 * the draft's release, which is what Publish names; on failure it writes the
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
	const unfinished = record.outcome === 'running' || record.outcome === 'queued'
	if (unfinished) {
		self.note_build(slug, { ...record, id: build_id })
		self.show_build_progress(slug, build_id, record)
	}
	if (unfinished || (failed && may_pass(res.error))) {
		window.setTimeout(() => self.poll_build(slug, build_id), 1500)
		return
	}
	self.end_build_progress(slug, record)
	if (failed) return self.report(res)
	if (self.selected !== slug) {
		self.toast(self.other_build_text(slug, record.outcome))
		return
	}
	if (record.outcome === 'cancelled') {
		self.append_line('sb_build_status', self.label('sitebuilder_build_cancelled', 'The build was cancelled before it started.'))
	} else if (record.outcome === 'success') {
		self.append_line('sb_build_status', self.label('sitebuilder_built', '✓ Built. Open the draft to see it.'))
		await self.load_preview()
	} else {
		self.append_line('sb_error', '✖ ' + self.label('sitebuilder_build_failed', 'The build failed. {0}', record.error))
		// the record names the step only: what went wrong in it is in the log's end (RDA-1440)
		if (record.log) self.append_line('sb_agent_output', record.log)
	}
}//end poll_build



/**
 * OTHER_BUILD_TEXT
 * How the build of a site that is not the selected one ended.
 * @param {string} slug
 * @param {string} outcome
 * @returns {string}
 */
sitebuilder_controller.prototype.other_build_text = function(slug, outcome) {

	const self = this
	switch (outcome) {
		case 'success':		return self.label('sitebuilder_other_built', 'The build of "{0}" finished.', slug)
		case 'cancelled':	return self.label('sitebuilder_other_build_cancelled', 'The build of "{0}" was cancelled.', slug)
		default:			return self.label('sitebuilder_other_build_failed', 'The build of "{0}" failed.', slug)
	}
}//end other_build_text



/**
 * SHOW_BUILD_PROGRESS
 * One line in the selected site's conversation says how its build goes: that it runs, or its
 * place while it waits for its turn (two builds run at once on a server), with the control that
 * cancels the wait. The line is rewritten only when what it says changes, so the control keeps
 * its focus between polls.
 *
 * @param {string} slug
 * @param {string} [build_id]
 * @param {Object} [record] - the build's status; without one the build was only just asked for
 */
sitebuilder_controller.prototype.show_build_progress = function(slug, build_id, record = {}) {

	const self = this
	if (self.selected !== slug || !self.chat_log) return
	if (!self.build_line || !self.chat_log.contains(self.build_line)) {
		self.append_line('sb_build_status', '')
		self.build_line = self.chat_log.lastElementChild
	}
	const waits	= record.outcome === 'queued' && record.queue_position > 0
	const text	= waits
		? self.label('sitebuilder_build_waiting', 'Waiting for its turn to build: place {0}.', record.queue_position)
		: self.label('sitebuilder_building', 'Building…')
	if (self.build_line.firstChild?.nodeValue === text) return
	self.build_line.replaceChildren(text, ...(waits ? [' ', self.cancel_build_control(slug, build_id)] : []))
}//end show_build_progress



/**
 * CANCEL_BUILD_CONTROL
 * The button that ends the wait of a build. The poll says the outcome: here only a refusal is
 * reported (the build may have started meanwhile).
 * @param {string} slug
 * @param {string} build_id
 * @returns {HTMLElement}
 */
sitebuilder_controller.prototype.cancel_build_control = function(slug, build_id) {

	const self = this
	const button = document.createElement('button')
	button.type = 'button'
	button.className = 'sb_cancel_build'
	button.textContent = self.label('sitebuilder_cancel_build', 'Cancel build')
	button.addEventListener('click', async () => {
		button.disabled = true
		const res = await self.request('cancel_build', { slug: slug, build_id: build_id })
		if (!request_failed(res)) return // it stays disabled: the poll says it was cancelled
		button.disabled = false
		self.report(res)
	})
	return button
}//end cancel_build_control



/**
 * DROP_BUILD_PROGRESS
 * The build was refused, so there is none to follow: its line goes, and the next build of the
 * site says how it goes in a line of its own.
 * @param {string} slug
 */
sitebuilder_controller.prototype.drop_build_progress = function(slug) {

	const self = this
	if (self.selected !== slug) return
	self.build_line?.remove()
	self.build_line = null
}//end drop_build_progress



/**
 * END_BUILD_PROGRESS
 * The build of a site is over for this page: its line offers no Cancel, and the site's entry
 * holds the outcome, so opening the site again does not follow it again.
 * @param {string} slug
 * @param {Object} record
 */
sitebuilder_controller.prototype.end_build_progress = function(slug, record) {

	const self = this
	self.building.delete(slug)
	self.note_build(slug, record)
	if (self.selected !== slug) return
	self.build_line?.querySelector('button')?.remove()
	self.build_line = null
}//end end_build_progress



/**
 * NOTE_BUILD
 * Keep in the site's entry what is known of its last build, so opening the site again says it.
 * @param {string} slug
 * @param {Object} record
 */
sitebuilder_controller.prototype.note_build = function(slug, record) {

	const site = this.sites.find((entry) => entry.slug === slug)
	if (site) site.last_build = record
}//end note_build



/**
 * FOLLOW_BUILD
 * A site whose last build had not ended when last heard of is followed from here: after a
 * reload, or for a build somebody else started, the page still says how it goes. One already
 * followed is only shown again: opening a site starts a new conversation pane.
 * @param {string} slug
 */
sitebuilder_controller.prototype.follow_build = function(slug) {

	const self = this
	const last = self.sites.find((site) => site.slug === slug)?.last_build
	if (last?.outcome !== 'running' && last?.outcome !== 'queued') return
	if (self.building.has(slug)) return self.show_build_progress(slug, last.id, last)
	self.building.add(slug)
	self.poll_build(slug, last.id)
}//end follow_build



/** Whether the same request may be answered later unchanged (network, timeout, 5xx). */
const may_pass = (api_error) =>
	api_error.retryable === true || api_error.transport === true || api_error.status >= 500



/** Whether the daemon may have carried out a change it did not answer. */
const outcome_unknown = (res) => res.error.code === 'site_builder.outcome_unknown'



/**
 * LOAD_PREVIEW
 * Right pane, the draft: when it was built, a link that opens it in its own tab and — for a
 * publisher — Publish. The draft is NOT framed here (RDA-528): it answers with
 * `frame-ancestors 'none'`, and this page's own policy names no other host, so a frame could
 * only ever stay blank.
 */
sitebuilder_controller.prototype.load_preview = async function() {

	const self = this
	const slug = self.selected
	if (!slug) return
	const res = await self.request('preview', { slug: slug })
	if (self.selected !== slug) return
	if (request_failed(res)) return self.report(res)
	const preview = response_data(res) || {}

	const state = document.createElement('div')
	state.className = 'sb_draft_state'
	state.textContent = preview.release
		? self.label('sitebuilder_draft', 'Draft {0}', preview.release)
		: self.label('sitebuilder_no_draft', 'Nothing built yet.')
	self.draft_node.replaceChildren(self.preview_bar(preview, slug), state)
}//end load_preview



/**
 * LOAD_RELEASES
 * Right pane, production: the address and the release the public gets, and the way back to an
 * earlier one (RDA-543). It answers for a site that can no longer be edited, too.
 */
sitebuilder_controller.prototype.load_releases = async function() {

	const self = this
	const slug = self.selected
	if (!slug || !self.can_publish) return
	const res = await self.request('releases', { slug: slug })
	if (self.selected !== slug) return
	if (request_failed(res)) return self.report(res)
	const { releases = [], current, url } = response_data(res) || {}
	self.production_node.className = 'sb_production'
	self.production_node.replaceChildren(self.production_state(current, url))
	const earlier = releases.filter((release) => release !== current)
	if (current && earlier.length > 0) {
		self.production_node.appendChild(self.rollback_control(slug, earlier, url))
	}
}//end load_releases



/** The line that says what the public gets now. */
sitebuilder_controller.prototype.production_state = function(current, url) {

	const self = this
	const state = document.createElement('div')
	state.className = 'sb_production_state'
	if (!current) {
		state.textContent = self.label('sitebuilder_not_public', 'Not published.')
		return state
	}
	const link = document.createElement('a')
	link.textContent = url
	link.target = '_blank'
	link.rel = 'noopener'
	link.href = url
	state.append(self.label('sitebuilder_public_release', 'Public release {0}:', current) + ' ', link)
	return state
}//end production_state



/** The earlier releases and the button that makes the chosen one public again. */
sitebuilder_controller.prototype.rollback_control = function(slug, earlier, url) {

	const self = this
	const box = document.createElement('div')
	box.className = 'sb_rollback'
	const choice = document.createElement('select')
	for (const release of earlier) choice.appendChild(new Option(release, release))
	choice.setAttribute('aria-label', self.label('sitebuilder_earlier_releases', 'Earlier releases'))
	const go = document.createElement('button')
	go.textContent = self.label('sitebuilder_rollback', 'Go back to this release')
	go.addEventListener('click', () => self.rollback(slug, choice.value, url))
	box.append(choice, go)
	return box
}//end rollback_control



/**
 * ROLLBACK
 * Make an earlier release public again (rollback action), after a blocking confirm that names it
 * and the public address. The draft and the workspace are not touched.
 */
sitebuilder_controller.prototype.rollback = async function(slug, release, url) {

	const self = this
	// eslint-disable-next-line no-alert
	if (!window.confirm(self.label('sitebuilder_confirm_rollback', 'Make release {0} the public site again?\n{1}\nThe draft is not changed.', release, url))) return
	const res = await self.request('rollback', { slug: slug, release: release, confirm: true })
	if (request_failed(res)) self.report(res)
	else self.toast(self.label('sitebuilder_rolled_back', 'The public site is release {0} again.', release))
	if (self.selected === slug) await self.load_releases()
}//end rollback



/**
 * PREVIEW_BAR
 * The draft's controls: reload, open in its own tab, and — for a publisher — Publish,
 * for the release this preview shows, of the site it was loaded for.
 */
sitebuilder_controller.prototype.preview_bar = function(preview, slug) {

	const self = this
	const bar = document.createElement('div')
	bar.className = 'sb_preview_bar'
	const reload = document.createElement('button')
	reload.textContent = self.label('sitebuilder_reload', 'Reload')
	reload.addEventListener('click', () => self.load_preview())
	const open = document.createElement('a')
	open.textContent = self.label('sitebuilder_open_draft', 'Open') + ' ↗'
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
	if (!window.confirm(self.label('sitebuilder_confirm_publish', 'Publish "{0}"?\nThis draft will be public at:\n{1}', slug, preview.production_url))) return
	self.toast(self.label('sitebuilder_publishing', 'Publishing "{0}"…', slug))
	const res = await self.request('publish', { slug: slug, release: preview.release, confirm: true })
	if (request_failed(res)) {
		self.report(res)
		if (self.selected !== slug) return
		if (res.error.code === 'site_builder.preview_changed') await self.load_preview()
		// it may be public by now: what production serves is the answer
		if (outcome_unknown(res)) await self.load_releases()
		return
	}
	self.poll_publish(slug, response_data(res)?.publish_id)
}//end publish



/**
 * POLL_PUBLISH
 * Ask how a publish ended, as poll_build does: a large site is copied for longer than a request
 * waits (RDA-442). The notice names the site, whichever is selected by then.
 */
sitebuilder_controller.prototype.poll_publish = async function(slug, publish_id) {

	const self = this
	const res		= await self.request('get_publish', { slug: slug, publish_id: publish_id })
	const failed	= request_failed(res)
	const record	= (!failed && response_data(res)) || {}
	if (record.outcome === 'running' || (failed && may_pass(res.error))) {
		window.setTimeout(() => self.poll_publish(slug, publish_id), 1500)
		return
	}
	if (failed) self.report(res)
	else if (record.outcome === 'success') self.toast(self.label('sitebuilder_published', 'Published "{0}": {1}', slug, record.url || ''))
	else self.append_line('sb_error', '✖ ' + self.label('sitebuilder_publish_failed', 'Publishing "{0}" failed. What the public sees now is shown beside the draft. {1}', slug, record.error || ''))
	if (self.selected === slug) await self.load_releases()
}//end poll_publish



// --- small helpers ---

/** Toggle the Stop button: enabled only while a turn is streaming; a new conversation waits for it. */
sitebuilder_controller.prototype.set_running = function(running) {

	const self = this
	if (self.stop_btn) self.stop_btn.disabled = !running
	if (self.new_btn) self.new_btn.disabled = running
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
	box.textContent = message
	self.nodes.root.appendChild(box)
}//end render_empty_state



sitebuilder_controller.prototype.toast = function(text) {
	// Minimal, non-blocking notice. A richer notification surface is a later refinement.
	// eslint-disable-next-line no-console
	console.warn('[site_builder]', text)
	this.append_line('sb_notice', text)
}//end toast



/**
 * Resolve a localized tool label by name, falling back to the given literal when absent.
 * `{0}`, `{1}`… in either are the values that follow.
 */
sitebuilder_controller.prototype.label = function(name, fallback, ...values) {

	const self = this
	const found = typeof self.tool?.get_tool_label === 'function' ? self.tool.get_tool_label(name) : null
	return values.reduce((text, value, index) => text.replace('{' + index + '}', () => String(value ?? '')), found || fallback)
}//end label
