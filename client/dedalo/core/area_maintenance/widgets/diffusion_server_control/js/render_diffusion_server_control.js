// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL, DEDALO_API_URL */
/*eslint no-undef: "error"*/



// imports
	import {ui} from '../../../../common/js/ui.js'
	import {dd_request_idle_callback} from '../../../../common/js/events.js'
	import {client_failure, request_failed, normalize_transport_error, response_data, response_extension} from '../../../../common/js/api_error.js'
	import {render_run_failure} from '../../../js/move_transform.js'
	import {error_text} from '../../../../common/js/render_api_error.js'
	// the ONE progress model, shared with the live layer (see progress_model.js)
	import {refresh_keeping_response} from '../../../js/render_area_maintenance.js'
	import {format_int, progress_view, row_signature} from './progress_model.js'
	import {build_rollup_block} from './rollup_panel.js'
	import {create_live_controller} from './live_diffusion_server_control.js'



/**
* RENDER_DIFFUSION_SERVER_CONTROL
* Client-side render module for the diffusion_server_control area_maintenance widget.
*
* This module is the view layer. The companion diffusion_server_control.js owns the
* constructor and prototype wiring; this file owns every DOM-building function that
* produces the widget UI from the `value` snapshot returned by the server.
*
* The widget targets the NATIVE diffusion engine (no separate daemon). Widget value
* shape (set on `self.value` by the server get_value handler):
*   {
*     engine    : { state, title, checks: { engine, formats } }   // native advisory
*     scheduler : { running, max_runners, queued, stale_after_seconds, paused }
*     jobs      : Array<{ job_id, process_id, state, element_tipo, section_tipo,
*                         type, counter, total, total_time, msg, attempt,
*                         max_attempts, ... }>
*     pending   : number|null   // pending unpublish deletions; null when not applicable
*     config    : { native, native_elements, resolve_levels, langs, batch_rows,
*                   batch_records, target_db_socket, target_db_host,
*                   target_db_user_configured, formats }
*     is_admin  : boolean
*   }
*
* The module exports only the constructor stub `render_diffusion_server_control`;
* the real entry point is `render_diffusion_server_control.prototype.list`, which
* diffusion_server_control.js assigns to both `.edit` and `.list`.
*
* All private helpers (get_content_data_edit, build_* functions, run_action,
* reload_widget) are module-scope constants — not exported, not prototype members.
*/



/**
* RENDER_DIFFUSION_SERVER_CONTROL
* Constructor stub for the render module. Exists solely to anchor prototype
* methods that are assigned to the main diffusion_server_control instance by
* diffusion_server_control.js (prototype-mixin pattern used throughout Dédalo widgets).
* The constructor itself performs no work.
*/
export const render_diffusion_server_control = function() {

	return true
}//end render_diffusion_server_control



/**
* LIST
* Entry point for both 'edit' and 'list' render modes (diffusion_server_control.js
* assigns this prototype method to both `.edit` and `.list`). Builds the full widget
* DOM from the pre-loaded `self.value` snapshot.
*
* When `options.render_level` is 'content' the function returns the inner
* content_data node directly, bypassing the outer wrapper shell. This is the
* fast-path used when reloading only the widget body (e.g. after an action).
*
* @param {Object} options - render options forwarded by widget_common
* @param {string} [options.render_level='full'] - 'full' = wrapper+content; 'content' = content only
* @returns {HTMLElement} wrapper (render_level 'full') or content_data (render_level 'content')
*/
render_diffusion_server_control.prototype.list = async function(options) {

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
* Assembles the full widget content node from the current `self.value` snapshot.
* Delegates each visual region to a dedicated build_* helper so this function
* stays a structural overview only.
*
* Layout order (top to bottom):
*   1. Status block    — native engine advisory (state + served formats)
*   2. Scheduler block — running/max, queued backlog, stale window + pause/resume
*   3. Jobs block      — durable job queue table with cancel/requeue + purge control
*   4. Pending block   — pending unpublish-deletion count + Retry button
*   5. Config block    — read-only diagnostics (native flags, langs, levels, target DB)
*   6. Refresh button  — re-fetches value from the server without a full page reload
*   7. body_response   — <pre> element; updated by run_action after each API call
*
* The returned node is detached from the document; the caller (list) attaches it
* inside the wrapper produced by ui.widget.build_wrapper_edit.
*
* @param {Object} self - the diffusion_server_control widget instance
* @returns {Promise<HTMLElement>} the populated content_data div
*/
const get_content_data_edit = async function(self) {

	// short vars
		const value = self.value || {}

	// (!) Destroy any controller from a previous render FIRST. Together with the
	// single creation site at the end of this function, that is what makes "one
	// stream per widget" structural: there is no path that can leave two.
	if (self.live) {
		self.live.destroy()
		self.live = null
	}

	// content_data
		const content_data = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'content_data diffusion_server_control_content'
		})

	// rollup band — "what is publishing right now", first block
		build_rollup_block(value, content_data)

	// status + advisory block
		build_status_block(value, content_data)

	// scheduler status + flow control (pause / resume)
		build_scheduler_block(self, value, content_data)

	// durable job queue
		build_jobs_block(self, value, content_data)

	// pending deletions
		build_pending_block(self, value, content_data)

	// config / diagnostics block
		build_config_block(value, content_data)

	// refresh button (footer action: re-reads server state)
		const footer = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'diffusion_server_control_footer',
			parent			: content_data
		})
		const button_refresh = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'light button_refresh',
			inner_html		: get_label.refresh || 'Refresh',
			parent			: footer
		})
		button_refresh.addEventListener('click', async (e) => {
			e.stopPropagation()
			button_refresh.classList.add('button_spinner')
			try {
				await reload_widget(self, content_data)
			} finally {
				button_refresh.classList.remove('button_spinner')
			}
		})

	// body_response (action results)
	// <pre> is populated by run_action with a JSON summary of the last API response,
	// giving the admin immediate feedback without opening dev-tools.
		ui.create_dom_element({
			element_type	: 'pre',
			class_name		: 'body_response',
			parent			: content_data
		})

	// live layer — THE single creation site (see the destroy at the top).
	//
	// Registered in self.ar_instances so the framework's own teardown reaches it:
	// refresh({destroy:true}) — which every mutating action triggers — runs
	// destroy(false, true, false), and do_delete_dependencies destroys every
	// ar_instances entry. Without this registration the controller would be
	// invisible to the framework and every action would strand a stream.
	//
	// evaluate() rather than an unconditional open: this render also runs for a
	// widget that is still collapsed (the background/idle load path), and a
	// collapsed widget must never hold a stream.
		self.live = create_live_controller(self, content_data, {
			on_reload : () => reload_widget(self, content_data)
		})
		if (Array.isArray(self.ar_instances)) {
			self.ar_instances.push(self.live)
		}
		dd_request_idle_callback(() => self.live?.evaluate())


	return content_data
}//end get_content_data_edit



/**
* ADD_ROW
* Reusable two-column label/value row builder used by the status and config blocks.
*
* The `label` string is injected via `inner_html` (trusted widget-internal copy).
* The `row_value` string is assigned via `.textContent` — server-sourced strings are
* never parsed as HTML (SEC-XSS guard).
*
* An optional `class_name` token is applied to the inner badge (.dd_badge) so the
* status chip hugs its own text instead of stretching the grid cell. Callers use
* it for semantic states: `pill_danger`/`pill_warning`/`pill_ok` (the advisory
* pill), `state_ok`/`state_warning`/`state_danger` (health chips), or `mono`
* (machine strings: hosts, lang codes, formats).
*
* @param {HTMLElement} parent     - container to append the row to
* @param {string}      label      - human-readable field name (trusted, set as innerHTML)
* @param {string}      row_value  - field value (untrusted; set as textContent)
* @param {string}      [class_name=''] - state token for the value badge
* @returns {HTMLElement} the newly created row div
*/
const add_row = function(parent, label, row_value, class_name='') {

	const row = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_row',
		parent			: parent
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_k',
		inner_html		: label,
		parent			: row
	})
	const value_node = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_v',
		parent			: row
	})
	const value_badge = ui.create_dom_element({
		element_type	: 'span',
		class_name		: ('dd_badge ' + class_name).trim(),
		parent			: value_node
	})
	value_badge.textContent = row_value

	return row
}//end add_row



/**
* BUILD_STATUS_BLOCK
* Renders the native diffusion engine advisory.
*
* Source: `value.engine` — the server buildEngineAdvisory() payload. Shape:
*   { state: 'ok'|'warning'|'error', title: string, checks: { engine, formats[] } }
*
* The native engine is in-process (no separate daemon to be "down"): `state` is
* 'ok' whenever this code is answering. The block shows the advisory pill, its
* title, the engine kind ("native") and the served writer formats.
*
* @param {Object}      value  - the full widget value snapshot (see module header)
* @param {HTMLElement} parent - container to append the status block to
* @returns {HTMLElement} the populated status_block div
*/
const build_status_block = function(value, parent) {

	const engine = value.engine || {}
	const checks = engine.checks || {}

	// Wrapped in a titled section since the rollup band took the top slot: an
	// untitled readout sitting under a titled band read as a stray panel.
	const status_block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'diffusion_server_control_status',
		parent			: parent
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		inner_html		: 'Engine',
		parent			: status_block
	})
	const grid = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: status_block
	})

	// advisory state → pill vocabulary
		const state = typeof engine.state === 'string' ? engine.state : 'error'
		const state_map = { ok: 'pill_ok', warning: 'pill_warning', error: 'pill_danger' }
		const state_label_map = { ok: 'Ready', warning: 'Degraded', error: 'Down' }
		add_row(grid, 'Engine', state_label_map[state] || state, state_map[state] || 'pill_danger')
		if (engine.title) {
			add_row(grid, 'Detail', engine.title)
		}

	// engine kind + served formats
		add_row(grid, 'Kind', checks.engine ? String(checks.engine) : 'native', 'mono')
		const formats = Array.isArray(checks.formats) ? checks.formats : []
		add_row(grid, 'Writer formats', formats.length ? formats.join(', ') : 'none',
			formats.length ? 'mono' : 'state_warning')


	return status_block
}//end build_status_block



/**
* BUILD_SCHEDULER_BLOCK
* Renders the scheduler status and the flow-control pause/resume toggle.
*
* Source: `value.scheduler` — { running, max_runners, queued, stale_after_seconds,
* paused, draining }. The scheduler claims queued jobs up to `max_runners` and
* spawns one runner process per claim; while `paused` no new jobs are dispatched
* (in-flight runners finish, queued jobs wait). Pausing is in-memory and resets
* to running on a server restart. `draining` is a quiesce in progress: paused,
* and waiting for the running jobs to finish before resuming by itself.
*
* @param {Object}      self   - the diffusion_server_control widget instance
* @param {Object}      value  - the full widget value snapshot (see module header)
* @param {HTMLElement} parent - content_data node (needed by run_action for reload)
* @returns {HTMLElement} the scheduler_block div
*/
const build_scheduler_block = function(self, value, parent) {

	const is_admin	= value.is_admin===true
	const scheduler	= value.scheduler || {}
	const paused	= scheduler.paused===true
	const draining	= scheduler.draining===true

	const scheduler_block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'diffusion_server_control_scheduler',
		parent			: parent
	})

	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		inner_html		: 'Scheduler',
		parent			: scheduler_block
	})

	const grid = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: scheduler_block
	})

	const running	= scheduler.running ?? 0
	const max		= scheduler.max_runners ?? 0
	const queued	= scheduler.queued ?? 0

	// (!) The live layer rewrites this pill in place (dsc_sched_dispatch), so the
	// three states must be produced by ONE expression here and there. A drain is
	// always paused too — report the more specific state.
	add_row(
		grid,
		'Dispatch',
		draining ? 'Draining' : (paused ? 'Paused' : 'Running'),
		draining ? 'pill_warning' : (paused ? 'pill_warning' : 'pill_ok')
	).classList.add('dsc_sched_dispatch')
	// (!) These two rows show the SAME running/queued quantities the live stream
	// carries. Left un-patched they would disagree with the rollup within
	// seconds — one number, two values, one screen. The stable classes are the
	// live layer's handle for keeping them in step.
	add_row(grid, 'Runners', running + ' / ' + max, 'mono').classList.add('dsc_sched_running')
	add_row(grid, 'Queued backlog', String(queued), queued>0 ? 'state_warning' : '')
		.classList.add('dsc_sched_queued')
	add_row(grid, 'Stale after', (scheduler.stale_after_seconds ?? '?') + ' s', 'mono')

	// Dispatch lifecycle (admin only).
	//
	// (!) These act on job DISPATCH, not on a process. Diffusion runs INSIDE this
	// server (WC-005) — there is no daemon left to start or stop, which is why
	// these are not the old PHP start/stop/restart_server actions (those are
	// tripwired as denied). "Drain & resume" is the honest analogue of a restart:
	// hold dispatch, let the running jobs finish, then dispatch again.
	if (is_admin) {
		const actions = [
			{
				key			: 'resume',
				label		: 'Resume dispatch',
				css			: 'success',
				disabled	: !paused || draining,
				confirm		: 'Resume dispatching diffusion jobs?'
			},
			{
				key			: 'pause',
				label		: 'Pause dispatch',
				css			: 'danger',
				disabled	: paused || draining,
				confirm		: 'Hold dispatch? Running jobs finish; queued jobs wait.'
			},
			{
				key			: 'drain_resume',
				label		: 'Drain & resume',
				css			: 'warning',
				disabled	: draining,
				confirm		: 'Hold dispatch, wait for the running jobs to finish, then resume?'
			}
		]

		const button_bar = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dsc_sched_actions',
			parent			: scheduler_block
		})

		for (const action of actions) {
			const button = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'light button_scheduler ' + action.css,
				inner_html		: action.label,
				parent			: button_bar
			})
			button.dataset.scheduler_action = action.key
			button.disabled = action.disabled
			button.addEventListener('click', async (e) => {
				e.stopPropagation()
				if (!confirm((get_label.sure || 'Sure?') + '\n' + action.confirm)) {
					return
				}
				button.classList.add('button_spinner')
				try {
					await run_action(self, parent, scheduler_block, () => self.set_scheduler(action.key))
				} finally {
					button.classList.remove('button_spinner')
				}
			})
		}
	}


	return scheduler_block
}//end build_scheduler_block



/**
* BUILD_PROGRESS_CELL
* The PROGRESS cell: a counter/message line, then the bar and its caption.
*
* (!) The bar sits on its OWN LINE, not inline with the counter. At the narrow
* end the cell's content box is ~112px and the counter already claims most of it;
* a bar as a third flex item on one row is starved to a few pixels. Stacking also
* preserves the intent of the counter gutter this replaces — the message still
* starts on one vertical line down the column, and the bars now carry that
* alignment themselves.
*
* (!) The track carries NO min-width. Its flex minimum is 0 because it holds no
* text, and it must stay that way: .dd_td has no overflow of its own and grid
* items do not push their siblings, so any minimum wider than the cell would
* paint the bar straight over the Attempt column.
*
* @param {Object}      job - one job row from the widget value
* @param {HTMLElement} tr  - the row to append the cell to
* @returns {HTMLElement} the progress cell
*/
const build_progress_cell = function(job, tr) {

	const td_progress = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_td job_progress',
		parent			: tr
	})

	// counter + message line
	const head = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'job_progress_head',
		parent			: td_progress
	})
	const counter = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'job_counter',
		parent			: head
	})
	// "1,284,300 / 0" is worse than useless — a zero total means NO estimate was
	// supplied, not a job with nothing to do. Show the bare tally instead; the
	// caption below says "No estimate" in words.
	counter.textContent = Number(job.total) > 0
		? format_int(job.counter) + ' / ' + format_int(job.total)
		: format_int(job.counter)
	// total time the finished job took (server-formatted, the same figure
	// tool_diffusion prints); null while the job has not finished
	if (job.total_time) {
		const total_time = ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'job_total_time',
			title			: 'Total time',
			parent			: head
		})
		total_time.textContent = '· ' + job.total_time
	}
	if (job.msg) {
		const msg = ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'job_msg',
			parent			: head
		})
		msg.textContent = job.msg
	}

	// bar + caption (active jobs only)
	const view = progress_view(job)
	if (view.show===true) {
		const bar = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_bar' + (view.indeterminate===true ? ' indeterminate' : ''),
			parent			: td_progress
		})
		// the bar is a status readout, not a control: expose it as a progressbar
		// so it is not silently invisible to assistive tech
		bar.setAttribute('role', 'progressbar')
		if (view.indeterminate===true) {
			bar.setAttribute('aria-valuetext', view.caption)
		} else {
			bar.setAttribute('aria-valuemin', '0')
			bar.setAttribute('aria-valuemax', '100')
			bar.setAttribute('aria-valuenow', String(view.percent))
		}
		const fill = ui.create_dom_element({
			element_type	: 'div',
			class_name		: ('dd_bar_fill ' + view.severity).trim(),
			parent			: bar
		})
		// (!) The inline width is set ONLY for a determinate bar. An indeterminate
		// bar takes its width from the .indeterminate rule (and from the
		// reduced-motion override, which widens it to a full dimmed track); an
		// inline 0% would beat both on specificity and freeze the sweep at zero
		// width — a bar that silently reports nothing while a job runs.
		if (view.indeterminate!==true) {
			fill.style.width = view.percent + '%'
		}

		if (view.caption!=='') {
			const note = ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'dd_bar_note',
				parent			: td_progress
			})
			note.textContent = view.caption
		}
	}


	return td_progress
}//end build_progress_cell



/**
* BUILD_JOBS_BLOCK
* Renders the durable job queue as a shared kit `.dd_table` grid (admin scope:
* all jobs, 24h window), with per-row Cancel / Requeue buttons and a block-level
* Purge control. The column template lives in diffusion_server_control.less — see
* the comment there for why it must be explicit.
*
* Source: `value.jobs` — projected durable job rows. Each item shape:
*   { job_id, process_id, state, owner_user_id, owner_name, element_tipo,
*     section_tipo, type, counter, total, msg, attempt, max_attempts, cancel_requested, created_at,
*     started_at, finished_at, errors }
*
* Buttons (admin only):
*   - Cancel  when state ∈ { queued, running }  → self.cancel_process(job_id)
*   - Requeue when state ∈ { failed, interrupted, cancelled } → self.requeue_job(job_id)
*   - Purge terminal jobs (block-level, hours input) → self.purge_jobs(hours)
*
* All server-sourced strings are set via `.textContent` (SEC-XSS guard).
*
* @param {Object}      self   - the diffusion_server_control widget instance
* @param {Object}      value  - the full widget value snapshot (see module header)
* @param {HTMLElement} parent - content_data node (needed by run_action for reload)
* @returns {HTMLElement} the jobs_block div
*/
const build_jobs_block = function(self, value, parent) {

	const is_admin	= value.is_admin===true
	const jobs		= Array.isArray(value.jobs) ? value.jobs : []

	const jobs_block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'diffusion_server_control_jobs',
		parent			: parent
	})

	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		inner_html		: 'Job queue',
		parent			: jobs_block
	})

	// active states (cancelable) and terminal states (requeueable)
	const CANCELABLE	= ['queued','running']
	const REQUEUEABLE	= ['failed','interrupted','cancelled']
	// state badge vocabulary
	const state_class = {
		queued		: 'state_warning',
		running		: 'state_ok',
		completed	: 'state_ok',
		failed		: 'state_danger',
		cancelled	: '',
		interrupted	: 'state_warning'
	}

	if (jobs.length===0) {
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_note',
			inner_html		: 'No diffusion jobs in the last 24 hours.',
			parent			: jobs_block
		})
	} else {
		// shared kit table: a CSS grid whose column template lives in the widget
		// stylesheet. Rows are display:contents, so header and data cells share one
		// grid — every cell in a column aligns, whatever its content height.
		const table = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_table diffusion_server_control_job_table' + (is_admin ? ' with_actions' : ''),
			parent			: jobs_block
		})

		// header row. (!) must live INSIDE the .dd_table grid so its cells take the
		// same column template as the data cells. The action column is rendered only
		// for admins — nobody else gets buttons, so nobody else gets a dead column.
		const head_row = ui.create_dom_element({ element_type:'div', class_name:'dd_tr', parent:table })
		const headings = [
			{ label:'Process',	class_name:'dd_th' },
			{ label:'Target',	class_name:'dd_th' },
			{ label:'User',		class_name:'dd_th' },
			{ label:'State',	class_name:'dd_th' },
			{ label:'Progress',	class_name:'dd_th' },
			{ label:'Attempt',	class_name:'dd_th num' }
		]
		if (is_admin) {
			headings.push({ label:'', class_name:'dd_th act' })
		}
		for (const heading of headings) {
			const th = ui.create_dom_element({
				element_type	: 'div',
				class_name		: heading.class_name,
				parent			: head_row
			})
			th.textContent = heading.label
		}

		for (const job of jobs) {
			const state	= String(job.state || 'unknown')
			const tr = ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'dd_tr diffusion_server_control_job job_state_' + state,
				parent			: table
			})
			// Row identity + structural signature for the live layer: the stream
			// finds a row by job_id and patches it in place while the signature
			// holds, and asks for a rebuild the moment it does not. Written here,
			// at the only place that knows what was actually rendered.
			tr.dataset.job_id = String(job.job_id ?? '')
			tr.dataset.signature = row_signature(job, progress_view(job))

			// process id
			const td_proc = ui.create_dom_element({ element_type:'div', class_name:'dd_td job_id', parent:tr })
			td_proc.textContent = job.process_id || job.job_id || 'unknown'

			// element → section (+ type)
			const td_target = ui.create_dom_element({ element_type:'div', class_name:'dd_td job_target', parent:tr })
			td_target.textContent = (job.element_tipo || '?') + ' → ' + (job.section_tipo || '?')
				+ (job.type ? ' (' + job.type + ')' : '')

			// user who fired the process: name, falling back to the bare id when
			// the user record has no name (root, an unnamed account)
			const td_user = ui.create_dom_element({ element_type:'div', class_name:'dd_td job_user', parent:tr })
			td_user.textContent = job.owner_name || (job.owner_user_id!=null ? '#' + job.owner_user_id : '?')
			if (job.owner_user_id!=null) {
				td_user.title = 'User id: ' + job.owner_user_id
			}

			// state badge. The state word is a single token and is never wrapped;
			// a requested cancel is a separate sub-line rather than a suffix, so it
			// cannot force the badge to break mid-word.
			const td_state = ui.create_dom_element({ element_type:'div', class_name:'dd_td job_state', parent:tr })
			const badge = ui.create_dom_element({
				element_type	: 'span',
				class_name		: ('dd_badge ' + (state_class[state] || '')).trim(),
				parent			: td_state
			})
			badge.textContent = state
			if (job.cancel_requested===true) {
				ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'dd_note job_cancelling',
					inner_html		: 'cancelling',
					parent			: td_state
				})
			}

			// progress: counter/message line + the bar and its honest caption
			build_progress_cell(job, tr)

			// attempt/max (kit .num cell: right-aligned tabular monospace)
			const td_attempt = ui.create_dom_element({ element_type:'div', class_name:'dd_td num job_attempt', parent:tr })
			td_attempt.textContent = (job.attempt ?? 0) + '/' + (job.max_attempts ?? 0)

			// actions
			if (!is_admin) {
				continue
			}
			const td_actions = ui.create_dom_element({ element_type:'div', class_name:'dd_td act job_actions', parent:tr })
			if (CANCELABLE.includes(state)) {
				const button_cancel = ui.create_dom_element({
					element_type	: 'button',
					class_name		: 'light button_cancel danger',
					inner_html		: get_label.cancel || 'Cancel',
					parent			: td_actions
				})
				button_cancel.addEventListener('click', async (e) => {
					e.stopPropagation()
					if (!confirm((get_label.sure || 'Sure?') + '\nCancel ' + (job.process_id || '') + '?')) {
						return
					}
					button_cancel.classList.add('button_spinner')
					try {
						await run_action(self, parent, jobs_block, () => self.cancel_process(job.job_id))
					} finally {
						button_cancel.classList.remove('button_spinner')
					}
				})
			}
			if (REQUEUEABLE.includes(state)) {
				const button_requeue = ui.create_dom_element({
					element_type	: 'button',
					class_name		: 'light button_requeue warning',
					inner_html		: 'Requeue',
					parent			: td_actions
				})
				button_requeue.addEventListener('click', async (e) => {
					e.stopPropagation()
					if (!confirm((get_label.sure || 'Sure?') + '\nRequeue ' + (job.process_id || job.job_id || '') + '?')) {
						return
					}
					button_requeue.classList.add('button_spinner')
					try {
						await run_action(self, parent, jobs_block, () => self.requeue_job(job.job_id))
					} finally {
						button_requeue.classList.remove('button_spinner')
					}
				})
			}
		}

		// What the percentages actually mean. A plain muted note on purpose — this
		// is a DEFINITION, not an alert, and tinting it amber would spend the
		// severity vocabulary on a permanent caption (the global warning-bar
		// antipattern this widget family avoids).
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_note diffusion_server_control_estimate_note',
			inner_html		: 'Percentages use the record estimate supplied when each job was queued — the server never re-counts. "Estimate exceeded" means a job has already processed more records than it estimated; it is not an error. The time remaining is measured in this browser from how fast each running job has advanced over the last few minutes, so it needs a few seconds of live updates before it appears, and queued jobs are not included.',
			parent			: jobs_block
		})
	}

	// block-level purge control (admin only)
	if (is_admin) {
		const purge_bar = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'diffusion_server_control_purge',
			parent			: jobs_block
		})
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'dd_k',
			inner_html		: 'Purge terminal jobs older than (hours):',
			parent			: purge_bar
		})
		const input_hours = ui.create_dom_element({
			element_type	: 'input',
			class_name		: 'purge_hours',
			parent			: purge_bar
		})
		input_hours.type	= 'number'
		input_hours.min		= '0'
		input_hours.value	= '24'
		const button_purge = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'light button_purge',
			inner_html		: 'Purge',
			parent			: purge_bar
		})
		button_purge.addEventListener('click', async (e) => {
			e.stopPropagation()
			const hours = Number(input_hours.value)
			const older_than_hours = Number.isFinite(hours) && hours>=0 ? hours : 24
			if (!confirm((get_label.sure || 'Sure?') + '\nPurge terminal jobs older than ' + older_than_hours + 'h?')) {
				return
			}
			button_purge.classList.add('button_spinner')
			try {
				await run_action(self, parent, purge_bar, () => self.purge_jobs(older_than_hours))
			} finally {
				button_purge.classList.remove('button_spinner')
			}
		})
	}


	return jobs_block
}//end build_jobs_block



/**
* BUILD_PENDING_BLOCK
* Renders the pending-unpublish-deletions count and a Retry button.
*
* Source: `value.pending` — an integer count of dd1758 unpublish_pending rows.
* It is `null` when the diffusion ontology is not installed (not an error;
* simply not applicable), so the UI shows "unknown" instead of "0".
*
* The Retry button triggers `self.retry_pending_deletions()`, which re-propagates
* each pending deletion to the diffusion targets. The operation can be
* long-running (widget_request timeout is 1 hour in diffusion_server_control.js).
*
* @param {Object}      self   - the diffusion_server_control widget instance
* @param {Object}      value  - the full widget value snapshot (see module header)
* @param {HTMLElement} parent - content_data node (needed by run_action for reload)
* @returns {HTMLElement} the pending_block div
*/
const build_pending_block = function(self, value, parent) {

	const is_admin	= value.is_admin===true
	const pending	= value.pending // int | null

	const pending_block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'diffusion_server_control_pending',
		parent			: parent
	})

	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		inner_html		: 'Unpublish queue',
		parent			: pending_block
	})

	// (!) the row MUST hang off a .dd_readout: .dd_row is display:contents, and the
	// kit only styles .dd_k / .dd_v as *descendants of .dd_readout*. Appended to a
	// bare flex block the two spans lose all padding, background and borders — the
	// one key/value pair in this widget not sitting on a panel.
	const grid = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: pending_block
	})

	const count_known	= typeof pending === 'number'
	const count_label	= !count_known
		? 'unknown (no diffusion ontology / not applicable)'
		: String(pending)
	add_row(
		grid,
		'Pending deletions',
		count_label,
		count_known && pending>0 ? 'state_warning' : ''
	)

	// retry button (admin + pending>0)
	if (is_admin && count_known && pending>0) {
		const button_retry = ui.create_dom_element({
			element_type	: 'button',
			class_name		: 'light button_retry warning',
			inner_html		: 'Retry pending deletions',
			parent			: pending_block
		})
		button_retry.addEventListener('click', async (e) => {
			e.stopPropagation()
			button_retry.classList.add('button_spinner')
			try {
				await run_action(self, parent, pending_block, () => self.retry_pending_deletions())
			} finally {
				button_retry.classList.remove('button_spinner')
			}
		})
	}


	return pending_block
}//end build_pending_block



/**
* BUILD_CONFIG_BLOCK
* Renders a read-only diagnostics panel showing the effective NATIVE engine
* configuration.
*
* Source: `value.config`. No secrets are exposed: only presence flags are
* reported for the target DB user; the socket/host are shown as configured.
*
* Rows rendered:
*   - Native routing      — on/off (DEDALO_DIFFUSION_NATIVE)
*   - Native elements     — csv|'all'|none (DEDALO_DIFFUSION_NATIVE_ELEMENTS)
*   - Resolve levels      — integer (DEDALO_DIFFUSION_RESOLVE_LEVELS)
*   - Publication languages (DEDALO_DIFFUSION_LANGS). The server sends an ALREADY
*     PARSED string[], never the raw setting: the key accepts a JSON array or a
*     comma list and DERIVES the project languages when unset, so parsing it here
*     would be a second, disagreeing implementation. Order is meaningful — the
*     first entry is the main publication language.
*   - Batch rows/records  — integers
*   - Target DB           — socket / host presence + user configured flag
*   - Writer formats      — the formats the native engine can write
*
* @param {Object}      value  - the full widget value snapshot (see module header)
* @param {HTMLElement} parent - container to append the config block to
* @returns {HTMLElement} the config_block div
*/
const build_config_block = function(value, parent) {

	const config = value.config || {}

	const config_block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'diffusion_server_control_config',
		parent			: parent
	})

	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		inner_html		: 'Configuration',
		parent			: config_block
	})

	const grid = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: config_block
	})

	add_row(grid, 'Native routing', config.native===true ? 'on' : 'off',
		config.native===true ? 'state_ok' : 'state_warning')
	add_row(grid, 'Native elements', config.native_elements ? String(config.native_elements) : 'none (permissive)', 'mono')
	add_row(grid, 'Resolve levels', config.resolve_levels!==null && config.resolve_levels!==undefined ? String(config.resolve_levels) : 'unknown')
	add_row(grid, 'Publication languages', Array.isArray(config.langs) ? (config.langs.join(', ') || 'none') : 'none',
		Array.isArray(config.langs) && config.langs.length ? 'mono' : '')
	add_row(grid, 'Batch rows / records',
		(config.batch_rows ?? '?') + ' / ' + (config.batch_records ?? '?'), 'mono')

	// target MariaDB transport (presence only; the DB name is resolved per element)
	const target_bits = []
	if (config.target_db_socket===true) target_bits.push('socket')
	if (config.target_db_host) target_bits.push('host: ' + config.target_db_host)
	add_row(grid, 'Target DB', target_bits.length ? target_bits.join(', ') : 'not configured',
		target_bits.length ? 'mono' : 'state_warning')
	add_row(grid, 'Target DB user', config.target_db_user_configured===true ? 'configured' : 'not configured',
		config.target_db_user_configured===true ? 'state_ok' : 'state_warning')
	add_row(grid, 'Writer formats', Array.isArray(config.formats) ? (config.formats.join(', ') || 'none') : 'none', 'mono')


	return config_block
}//end build_config_block



/**
* ACTION_SUMMARY
* The text of an action's answer: the server's own sentence (`msg`), then the coded
* outcome as JSON.
* @param {Object} api_response
* @returns {string}
*/
const action_summary = function(api_response) {

	const summary = {
		ok		: request_failed(api_response)===false,
		data	: response_data(api_response) ?? null,
		error	: request_failed(api_response) ? error_text(api_response.error) : null
	}
	const msg = response_extension(api_response, 'msg')

	return [msg, JSON.stringify(summary, null, 2)].filter(Boolean).join('\n')
}//end action_summary



/**
* RUN_ACTION
* Shared orchestrator for all mutating API calls (cancel, requeue, purge,
* set_scheduler, retry). Callers MUST show a confirmation dialog BEFORE calling
* this function; run_action does not prompt — it executes immediately.
*
* Sequence:
*   1. Locks the entire content_data node (CSS `lock` class disables pointer events).
*   2. Appends a spinner element inside `anchor` (the sub-block that owns the button).
*   3. Awaits the `api_call` thunk; any thrown exception is caught and normalised into
*      a failed api_response so the rest of the flow always completes cleanly.
*   4. Removes the spinner and releases the lock.
*   5. Writes the server's sentence and a JSON summary to the `.body_response` <pre>.
*   6. On success (payload `true` or a non-null object), calls reload_widget to
*      re-fetch the server state and re-render; the answer stays (RDA-1264). On failure, body_response shows
*      the label and the server's sentence (render_run_failure).
*
* The `ok` check accepts `typeof data === 'object' && data !== null` in addition to
* `data === true` because some API actions (e.g. retry_pending_deletions) return a
* payload object instead of a boolean on success.
*
* (!) Failures NEVER reach alert(): the page runs the policy (relogin), and the
* panel shows the failure itself: this area shows no toast.
*
* @param {Object}      self         - the diffusion_server_control widget instance
* @param {HTMLElement} content_data - top-level widget content node (lock target + body_response host)
* @param {HTMLElement} anchor       - sub-block to attach the spinner to during the call
* @param {Function}    api_call     - zero-argument async thunk returning a Promise<Object> api_response
* @returns {Promise<void>}
*/
const run_action = async function(self, content_data, anchor, api_call) {

	const body_response = content_data.querySelector('.body_response')
	content_data.classList.add('lock')

	let api_response
	try {
		api_response = await api_call()
	} catch (error) {
		console.error(error)
		// a thrown transport failure becomes an ApiError like every other failure
		api_response = client_failure(normalize_transport_error(error))
	}

	content_data.classList.remove('lock')

	// SEC-XSS: textContent prevents any HTML parsing of server strings
	if (body_response) {
		body_response.textContent = action_summary(api_response)
	}

	const action_data = response_data(api_response)
	// a held drain is an ok answer that did nothing: say so in the warning colour
	body_response?.classList.toggle('state_warning', action_data?.busy===true)
	const ok = request_failed(api_response)===false
		&& (action_data===true || (typeof action_data === 'object' && action_data!==null))
	if (ok) {
		await reload_widget(self, content_data, {keep_response : true})
	} else {
		console.error('diffusion_server_control run_action failed:', api_response)
		if (request_failed(api_response)) {
			body_response?.replaceChildren(render_run_failure(api_response.error))
		}
	}
}//end run_action



/**
* RELOAD_WIDGET
* Re-fetches the widget value from the server and schedules a full re-render via
* `self.refresh()`, replacing the entire widget DOM with a fresh build.
*
* The lock class is applied to the content_data node during the value fetch so the
* user cannot trigger additional actions while the data is in flight.
*
* `self.get_value()` is `area_maintenance.prototype.get_value` (assigned by
* diffusion_server_control.js); it calls widget_request('get_value') and returns
* the api_response. `self.value` is set to the full api_response so that the render
* functions receive the same shape they would on the initial load.
*
* `dd_request_idle_callback` defers the DOM rebuild to browser idle time, avoiding
* layout thrashing while the widget is being used. `build_autoload: false` skips the
* redundant get_value call inside refresh since value is already current.
* `destroy: true` tears down the old node before creating the new one.
*
* @param {Object}      self         - the diffusion_server_control widget instance
* @param {HTMLElement} content_data - the widget content node (locked during fetch)
* @param {Object} [options]
* @param {boolean} [options.keep_response=false] - carry the last action's answer over
* @returns {Promise<void>}
*/
const reload_widget = async function(self, content_data, {keep_response=false}={}) {

	content_data.classList.add('lock')
	try {
		self.value = await self.get_value()
	} catch (error) {
		console.error(error)
	}
	if (keep_response) {
		refresh_keeping_response(self)
		return
	}
	dd_request_idle_callback(
		() => {
			self.refresh({
				build_autoload	: false, // value is already updated
				destroy			: true
			})
		}
	)
}//end reload_widget



// @license-end
