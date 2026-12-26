// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0



/**
* UPDATE_CODE_PHASES
* Pure state machine for the update_code progress track. NO imports, NO DOM:
* render_update_code.js feeds it stream frames and paints the returned state;
* test/unit/client_update_code_render.test.ts drives it directly.
*
* Frame contract (the server's background-job stream, `data` of each SSE chunk):
*   { phase, phases:[{id,status}], version, expected_version, message?,
*     rollback?:{performed,to} }
* phase  ∈ download|verify|extract|deps|preflight|swap|restart|health
* status ∈ pending|running|done|failed|skipped
*
* A synthetic `{interrupted:true}` frame means THE STREAM DIED — and ONLY that.
* The server-side job is not tied to the SSE connection, so where the job was
* decides what the death means: the swap/restart kills the serving process BY
* DESIGN, so an interruption at or after `swap` switches to health-polling;
* before `swap` the death is INDETERMINATE — the connection is gone but the
* job may still be running (a dropped stream during a long deps/preflight) —
* so the mode is `interrupted`, never `failed`. Only a frame that actually
* reports a failed phase (or a rollback) may say failed.
*/



/** The fixed phase order of the server-side update job. */
export const UPDATE_PHASES = ['download','verify','extract','deps','preflight','swap','restart','health']

const phase_index = (id) => UPDATE_PHASES.indexOf(id)



/**
* INIT_PHASE_STATE
* @param {string|null} [expected_version] - the version the job installs
* @param {string|null} [expected_digest] - sha256 of the ARCHIVE the job installs.
*   On a developer build the version is identical before and after the swap, so
*   this is the only token that tells the new tree from a rolled-back one.
* @returns {Object} state
*/
export const init_phase_state = function(expected_version=null, expected_digest=null) {
	return {
		phases				: UPDATE_PHASES.map(id => ({ id : id, status : 'pending' })),
		last_phase			: null,			// last phase id the stream reported
		mode				: 'streaming',	// streaming | polling | interrupted | done | failed | rolled_back
		message				: null,			// last human message (the last error sentence on failure)
		version				: null,			// version the server last reported
		expected_version	: expected_version,
		expected_digest		: expected_digest,	// sha256 of the archive being installed
		rollback			: null			// {performed, to} when the server rolled back
	}
}//end init_phase_state



/**
* APPLY_PHASE_FRAME
* Pure reducer: returns a NEW state, never mutates the given one.
* @param {Object} state - current state (init_phase_state shape)
* @param {Object} frame - stream frame, or the synthetic {interrupted:true}
* @returns {Object} next state
*/
export const apply_phase_frame = function(state, frame) {

	const next = {
		...state,
		phases : state.phases.map(p => ({ ...p }))
	}

	if (!frame || typeof frame!=='object') {
		return next
	}

	// interrupted: the stream died without a final frame.
	// At/after swap the restart is the PLANNED death → poll /health.
	// Before swap the DEATH IS INDETERMINATE: the job is not tied to the SSE
	// connection and may still be running server-side → 'interrupted' (the
	// caller keeps the resume key and tells the operator), NEVER 'failed'.
	if (frame.interrupted===true) {
		const reached = state.last_phase===null ? -1 : phase_index(state.last_phase)
		next.mode = (reached >= phase_index('swap'))
			? 'polling'
			: 'interrupted'
		return next
	}

	// phase statuses
	if (Array.isArray(frame.phases)) {
		for (const reported of frame.phases) {
			const row = next.phases.find(p => p.id===reported.id)
			if (row && typeof reported.status==='string') {
				row.status = reported.status
			}
		}
	}
	if (typeof frame.phase==='string' && phase_index(frame.phase)!==-1) {
		next.last_phase = frame.phase
	}
	if (typeof frame.message==='string' && frame.message.length>0) {
		next.message = frame.message
	}
	if (typeof frame.version==='string') {
		next.version = frame.version
	}
	if (typeof frame.expected_version==='string') {
		next.expected_version = frame.expected_version
	}
	if (frame.rollback && typeof frame.rollback==='object') {
		next.rollback = frame.rollback
	}

	// derived mode
	if (next.rollback && next.rollback.performed===true) {
		next.mode = 'rolled_back'
	} else if (next.phases.some(p => p.status==='failed')) {
		next.mode = 'failed'
	} else if (next.phases.every(p => p.status==='done' || p.status==='skipped')) {
		next.mode = 'done'
	}

	return next
}//end apply_phase_frame



/**
 * JOB_INTERRUPTED_PREFIX
 * The job manager's OWN marker for "this job's owning process died", written by
 * core/media/jobs.ts into `record.errors` on every interruption path:
 *   reconcileProcessFiles()  → 'interrupted: owning server process died (boot reconcile)'
 *   status() lazy reconcile  → 'interrupted: owning server process died (lazy reconcile)'
 *   interruptRunning(reason) → `interrupted: ${reason}`
 *
 * WHY A PREFIX AND NOT A FIELD. The record HAS a structured `status`
 * ('interrupted' vs 'error'), but the wire frame does not: JobStatusFrame is
 * `{pid, pfile, is_running, data, errors, total_time}` (jobs.ts frameOf, mirrored
 * by core/api/process_status.ts). The status collapses into `is_running:false`
 * before it reaches this client, so the only token that survives the wire is the
 * marker the same module stamps into `errors[]`. It is a machine-written
 * constant, not an operator sentence — a translation or a reworded message
 * cannot move it, and a worker's own thrown sentence never carries it.
 */
export const JOB_INTERRUPTED_PREFIX = 'interrupted: '

/** True when EVERY error the frame carries is that marker — i.e. the job was
 * reconciled, and nothing else went wrong. One real error in the array makes
 * this false, and the failure path keeps it. */
const is_job_interruption = function(errors) {
	return Array.isArray(errors)
		&& errors.length>0
		&& errors.every(e => typeof e==='string' && e.startsWith(JOB_INTERRUPTED_PREFIX))
}



/**
 * RESOLVE_FINAL_FRAME
 * Interprets the STREAM'S TERMINAL frame (`is_running:false`) once it is seen.
 * The job's final `data` is its RETURN ENVELOPE, not a phase snapshot — so a
 * fast install whose `swap → restart → done` tail lands inside one poll beat
 * delivers a track frozen mid-flight PLUS a terminal frame whose envelope
 * already knows the truth. That envelope outranks the frozen track:
 *
 *   {data:{ok:true,  data:{version}}}            → updated  (install landed)
 *   {errors:['interrupted: …']}                  → interrupted (see below)
 *   {data:{ok:false,error:{message}} | errors:[…]} → failed  (the sentence rides)
 *
 * INTERRUPTED IS NOT FAILED (2026-08-26). An operator who refreshes the panel
 * mid-run leaves the job orphaned; the swap restarts the server, and the NEW
 * process reconciles the pfile to status 'interrupted' (jobs.ts). When the panel
 * re-attaches, its FIRST frame is already terminal and carries only that marker
 * — an update or restore that COMPLETED was being reported as "the update
 * failed / interrupted: owning server process died", and /health was never
 * asked. Such a frame decides nothing about the outcome: it says the STREAM'S
 * owner died, exactly like the synthetic {interrupted:true} the live path emits
 * post-swap, so the caller must degrade to the same /health handoff.
 *
 * Returns {outcome:'updated', version} | {outcome:'interrupted', message}
 * | {outcome:'failed', message} | null when the frame decides nothing (caller
 * keeps its existing heuristics).
 * @param {Object} state - reducer state (unused today; symmetry + future use)
 * @param {Object|null} frame - the terminal JobStatusFrame, null when none seen
 */
export const resolve_final_frame = function(state, frame) {

	if (!frame || frame.is_running!==false) {
		return null
	}
	const result = frame.data
	const is_envelope = !!(result && typeof result==='object')
	if (is_envelope && result.ok===true && result.data && typeof result.data.version==='string') {
		// `release` (the identity the new tree answers /health with) when the job
		// named one — a prerelease or a release; a developer build's is its
		// archive's to say, so only its data triple rides (code_update.ts)
		return {
			outcome : 'updated',
			version : typeof result.data.release==='string' ? result.data.release : result.data.version
		}
	}
	// the reconciled job: terminal, but it never reported an outcome. An
	// EXPLICIT ok:false envelope outranks it — that is the pipeline itself
	// saying it failed, whatever the job manager stamped afterwards.
	if (!(is_envelope && result.ok===false) && is_job_interruption(frame.errors)) {
		return { outcome : 'interrupted', message : frame.errors.join(' ') }
	}
	if (is_envelope) {
		// The failure sentence, in wire order: the job frame's own `errors[]`
		// first (it collects the throw the worker caught), else envelope v2's
		// `error.message`. NEVER `result.msg` — `msg` is a handler extension key
		// the pipeline writes on SUCCESS only (src/core/update/code_update.ts
		// ok({version},{extend:{msg}})), so on a failed run it is undefined, and
		// on the degenerate ok-without-version run it is a success sentence
		// rendered as the failure's.
		const message = Array.isArray(frame.errors) && frame.errors.length > 0
			? frame.errors.join(' ')
			: (result.error && typeof result.error.message==='string' && result.error.message.length>0
				? result.error.message
				: null)
		if (result.ok===false || message!==null) {
			return { outcome : 'failed', message : message }
		}
	}
	if (Array.isArray(frame.errors) && frame.errors.length>0) {
		return { outcome : 'failed', message : frame.errors.join(' ') }
	}
	return null
}//end resolve_final_frame



/**
* RESOLVE_HEALTH_OUTCOME
* Decides the ending once /health answers (or the deadline passes).
*
* WHICH TOKEN DECIDES. The version cannot, on its own: a developer-channel
* install replaces the tree WITHOUT a version bump, so the rolled-back old tree
* answers /health with exactly the version the update expected — every such
* update would report success. When the panel knows which ARCHIVE it installed
* (`expected_digest`, straight from the manifest item's sha256) the digest
* decides, because that is what actually differs between the two trees.
*
* The fallback stays deliberate: a server too old to publish `install_digest`
* answers null, and calling that a rollback would break every update against an
* older install. Version compare is the honest answer there — the same answer
* this function always gave.
*
* THE EXPECTATION IS AN IDENTITY (2026-10-18, the identity walk). The job names
* what it installs by the release identity /health will answer
* (code_update.ts: the restart frame's `expected_version`, the envelope's
* `release`; the click passes the item's own, update_code_channel.js
* item_release), so the compare is EXACT. A prerelease never "meets" its bare
* triple: since the door walks within a triple (beta.6 → beta.7 → 7.0.0), the
* rolled-back tree answers the SAME triple, and a triple match would read every
* such rollback as an update.
*
* @param {Object} state - reducer state (mode 'polling')
* @param {string|null} health_version - `version` from /health, null when the
*   server never came back before the deadline
* THE NEW TREE MUST ALSO HAVE MIGRATED (update audit 2026-10-29, U-01). A
* server that boots the new code but whose boot migration FAILED answers /health
* 503 with `boot_schema: 'failed'`, and the server refuses to confirm the update.
* That is never 'updated', whatever the version or digest says: it is
* 'schema_failed' while the schema is untouched (`boot_schema_moved` false: the
* watchdog rolls the code back, so the caller keeps watching), and
* 'needs_restore' when it moved or nobody could tell (true/null: the sentinel
* is needs_restore, no automatic action will come — a human restores a backup).
*
* @param {Object} state - reducer state (mode 'polling')
* @param {string|null} health_version - `version` from /health, null when the
*   server never came back before the deadline
* @param {string|null} [health_digest] - `install_digest` from /health
* @param {string|null} [boot_schema] - `boot_schema` from /health (ok|failed|skipped|waiting;
*   absent on an older server). `waiting` (the server holds for its database) never
*   gets here: read_health_body answers it with no version, and the poll keeps going
* @param {boolean|null} [boot_schema_moved] - `boot_schema_moved` from /health
*   (present only when boot_schema is failed; null = unknown, read as moved)
* @returns {{outcome:string, message:(string|null)}}
*   outcome ∈ updated | schema_failed | needs_restore | rolled_back | server_gone
*/
export const resolve_health_outcome = function(state, health_version, health_digest=null, boot_schema=null, boot_schema_moved=null) {

	if (health_version===null || health_version===undefined || health_version==='') {
		return { outcome : 'server_gone', message : state.message }
	}
	if (boot_schema==='failed') {
		return boot_schema_moved===false
			? { outcome : 'schema_failed', message : state.message }
			: { outcome : 'needs_restore', message : state.message }
	}
	if (state.expected_digest && health_digest) {
		return health_digest===state.expected_digest
			? { outcome : 'updated', message : null }
			: { outcome : 'rolled_back', message : state.message }
	}
	if (state.expected_version && health_version===state.expected_version) {
		return { outcome : 'updated', message : null }
	}
	// the server is back but not on the new version → the job rolled back
	return { outcome : 'rolled_back', message : state.message }
}//end resolve_health_outcome



/**
* READ_HEALTH_BODY
* What one /health answer says to the poller. A 200 is a server that came back.
* A 503 still carries the body, and three 503s are verdicts, not a server still
* restarting: `boot_schema: 'failed'` (U-01 — resolve_health_outcome decides
* between schema_failed and needs_restore), `data_version.state: 'ahead'`
* (the database is newer than the booted code — a deliberate restore of older
* code across a data version: the operation HAPPENED, and the server stays
* unhealthy until a human restores the matching database), and
* `data_version.state: 'unreachable'` (the database is from an earlier major
* version no update of the booted code starts from — a v6 database: the server
* IS back, and stays unhealthy until that database is migrated; waiting for a
* 200 would end as "the server did not come back", which is false —
* WC-2026-11-19-data-version-unreachable). Any other answer (`version` null)
* keeps the poll going.
* A fourth 503 is an order, not a version verdict: `update_run.state`
* 'ROLLED_BACK_CODE' (`rollback_ordered`) — a phase of the run failed, the server
* answers, and it stays red until the supervisor puts the previous tree back
* (RCZ-243). Read as "no answer" it ended as "the server did not come back".
* A fifth is a server that answers and has nothing to decide yet: `boot_schema`
* 'waiting' (`waiting`) — it holds for its database and goes on by itself, so the
* wait has no deadline (health_poll_step, RDA-1485).
* `answers` is only that an ENGINE wrote the body, whatever its colour: the follower of
* an image request goes back to the panel for the recorded outcome (RDA-1690).
*
* @param {number} status - the HTTP status
* @param {Object|null} body - the parsed body (null when there is none)
* @returns {{version:(string|null), digest:(string|null), boot_schema:(string|null), boot_schema_moved:(boolean|null), data_ahead:boolean, data_unreachable:boolean, rollback_ordered:boolean, waiting:boolean, answers:boolean, run:(Object|null)}}
*/
export const read_health_body = function(status, body) {
	const boot_schema		= body?.boot_schema ?? null
	const data_ahead		= status===503 && body?.data_version?.state==='ahead'
	const data_unreachable	= status===503 && body?.data_version?.state==='unreachable'
	const came_back			= status===200
		|| (status===503 && (boot_schema==='failed' || data_ahead || data_unreachable))
	return {
		version				: came_back ? (body?.version ?? null) : null,
		// null on a server older than the install stamp — the verdict falls
		// back to the version compare in that case.
		digest				: body?.install_digest ?? null,
		boot_schema			: boot_schema,
		boot_schema_moved	: body?.boot_schema_moved ?? null,
		data_ahead			: data_ahead,
		data_unreachable	: data_unreachable,
		rollback_ordered	: status===503 && run_progress(body?.update_run ?? null)==='rolling_back',
		waiting				: status===503 && boot_schema==='waiting',
		answers				: typeof body?.version==='string',
		// the update run this boot belongs to (core/update/run/), or null
		run					: body?.update_run ?? null
	}
}//end read_health_body



/**
* RUN_PROGRESS
* Where the update run stands, read from /health's `update_run` (update audit
* 2026-10-29, Phase 2.6). The new tree answering is NOT the end of an update
* any more: after the restart the run applies the ontology, schema, data and
* ancillary phases, and confirms only once VERIFIED. Pure.
*  - 'none'          no run on this server (an older engine): the version verdict decides
*  - 'running'       phases still running — keep watching, the update is not done
*  - 'confirmed'     the run confirmed — the version verdict decides
*  - 'needs_restore' the walk crossed a data model and failed: a human restores a backup
*  - 'rolling_back'  the run ordered the previous code back — the old version answers next
*  - 'failed'        ended without a confirm (MANUAL / ABANDONED / FAILED_PRE_SWAP / REFUSED)
* @param object|null run
* @return string
*/
export const run_progress = function(run) {
	const state = run?.state ?? null
	if (state===null) {
		return 'none'
	}
	switch (state) {
		case 'CONFIRMED':			return 'confirmed'
		case 'NEEDS_DB_RESTORE':	return 'needs_restore'
		case 'ROLLED_BACK_CODE':	return 'rolling_back'
		case 'MANUAL':
		case 'ABANDONED':
		case 'FAILED_PRE_SWAP':
		case 'REFUSED':				return 'failed'
		default:					return 'running'
	}
}//end run_progress



/**
* RUNNING_RUN_STEP
* What the /health poller does while the update run is still applying phases
* (RCX-040). Pure: the poller keeps the returned `last_state` / `deadline` and
* calls again on the next answered tick.
*
*  - The server says the run is NOT terminal (`run.terminal === false`, WC-2026-11-30-
*    health-update-run-terminal): keep polling with NO deadline — a data rung may
*    run for hours, and "it is taking long" is not a verdict. The server answered,
*    so the server-gone deadline moves forward too. `phase` (`{kind, started}`, absent
*    between phases) is what the panel shows: "still applying <kind> since <started>".
*  - An older server (no `terminal` key): the state-list fallback — every new state
*    moves the deadline 600 s; once it passes with no new state the run is 'stalled':
*    the panel says it is still running and to reopen later. NEVER a success: the
*    version answering says nothing about a run that has not confirmed.
*  - `run.terminal === true` with a state this client does not know: 'settle' — the
*    run ended, the version verdict may read it.
*
* @param {Object} options
* @param {Object} options.run - /health's update_run ({state, terminal?, phase?})
* @param {string|null} options.last_state - the state seen on the previous tick
* @param {number} options.deadline - the current deadline (ms epoch)
* @param {number} options.now
* @returns {{action: 'poll'|'stalled'|'settle', last_state: string|null, deadline: number, phase: Object|null}}
*/
export const RUN_STATE_DEADLINE_MS	= 600000
export const SERVER_GONE_MS			= 120000
/**
* SCHEMA_ROLLBACK_WAIT_MS
* How long a rollback is waited on, from the FIRST answer that announced it (a
* 'schema_failed' boot, or a run that ordered its code back — RCZ-243): it comes only from the watchdog (deploy/dedalo-ts-watchdog.sh), which
* skips a red /health while the service is younger than its boot grace
* (dedalo-ts-watchdog.service `--grace 900`) and probes every 30 s
* (dedalo-ts-watchdog.timer `OnUnitActiveSec=30`). So: the grace, two probe
* periods and a minute of margin — never SERVER_GONE_MS, which declared the
* rollback "did not happen" ~13 minutes before the watchdog may even run it
* (RCY-300 review). Bound to the deploy files by client_update_code_render.
*/
export const SCHEMA_ROLLBACK_WAIT_MS	= (900 + 2 * 30 + 60) * 1000
export const running_run_step = function({ run, last_state, deadline, now }) {

	const state	= run?.state ?? null
	const phase	= (run?.phase && typeof run.phase.kind==='string') ? run.phase : null

	if (run?.terminal===true) {
		return { action: 'settle', last_state: state, deadline, phase }
	}

	if (run?.terminal===false) {
		return { action: 'poll', last_state: state, deadline: now + SERVER_GONE_MS, phase }
	}

	// an older server: no terminal key
	const moved		= state!==last_state
	const next		= moved ? now + RUN_STATE_DEADLINE_MS : deadline
	return {
		action		: now < next ? 'poll' : 'stalled',
		last_state	: state,
		deadline	: next,
		phase
	}
}//end running_run_step



/**
* RUN_PHASE_SINCE
* The "still applying <phase> since <time>" sentence of a running update run
* (RCX-040). Null when the run is between phases (the server sends no `phase`).
* @param {Object|null} phase - {kind, started}
* @param {string} template - label with two %s: phase kind, start time
* @returns {string|null}
*/
export const run_phase_since = function(phase, template) {
	if (!phase || typeof phase.kind!=='string') {
		return null
	}
	const started = (typeof phase.started==='string' || typeof phase.started==='number')
		? new Date(phase.started)
		: null
	const when = (started && !Number.isNaN(started.getTime()))
		? started.toLocaleString()
		: '?'
	return template.replace('%s', phase.kind).replace('%s', when)
}//end run_phase_since



/** The ending of a run that ordered its code back and was not obeyed (RCZ-243). */
const ROLLBACK_NOT_CARRIED_OUT = Object.freeze({ outcome: 'rollback_ordered', message: null })



/**
* HEALTH_TICK_VERDICT
* The WHOLE decision of one post-restart /health poll (render_update_code.js
* poll_health tick), in the order it is taken — so the order is gated by
* outcome, not by spelling (RCX-040 review #11). A non-terminal update run
* (`run_progress` 'running') is decided FIRST and alone: it polls, or — an older
* server whose run stopped moving — reports `stalled`; it never reaches a
* success / failure / deadline verdict while the server says the run goes on.
* A 'schema_failed' answer is a WAIT (the watchdog rolls the code back), for
* SCHEMA_ROLLBACK_WAIT_MS from its first sighting (`schema_failed_since`, the
* caller's): past it it is 'deadline' with the schema_failed ending.
* A run that ordered its code back (`rollback_ordered`) is the same wait, counted
* from `rollback_ordered_since`; past it it is 'deadline' with the ending
* 'rollback_ordered'. A GREEN answer of a run that ended rolled back is the
* previous tree (the server is red while the ordered-out one runs).
* @param {object} options
* @param {string|null} options.version - the answering version (null: no answer)
* @param {string|null} options.progress - run_progress(run)
* @param {object|null} options.run - the /health update_run
* @param {string|null} options.run_state - the last run state seen
* @param {number} options.deadline - the current server-gone / run deadline (ms)
* @param {number} options.now
* @param {object} options.state - the phase state (expected_version / expected_digest)
* @param {string|null} [options.digest]
* @param {string|null} [options.boot_schema]
* @param {boolean|null} [options.boot_schema_moved]
* @param {number|null} [options.schema_failed_since] - when 'schema_failed' was first
*   answered (ms); null: never yet (this answer is the first)
* @param {boolean} [options.rollback_ordered] - this answer is a red one whose run
*   ordered the code back (read_health_body)
* @param {number|null} [options.rollback_ordered_since] - its first sighting (ms)
* @returns {{action:string, step:object|null, ending:object|null, deadline:number}}
*   action: 'poll' | 'stalled' | 'needs_restore' | 'run_failed' | 'updated' |
*   'schema_failed' | 'rollback_ordered' | 'unconfirmed' | 'rolled_back' | 'deadline';
*   step: running_run_step's answer when the run is running (its last_state /
*   phase feed the poller), deadline: the deadline to keep
*/
export const health_tick_verdict = function({ version, progress, run, run_state, deadline, now, state, digest=null, boot_schema=null, boot_schema_moved=null, schema_failed_since=null, rollback_ordered=false, rollback_ordered_since=null }) {

	let step = null
	let current_deadline = deadline
	if (version!==null && progress==='running') {
		step = running_run_step({ run, last_state: run_state, deadline, now })
		current_deadline = step.deadline
		if (step.action==='poll' || step.action==='stalled') {
			return { action: step.action, step, ending: null, deadline: current_deadline }
		}
		// 'settle': a terminal state this client does not know — the version
		// verdict below reads it
	}
	const verdict = (action, ending=null) => ({ action, step, ending, deadline: current_deadline })
	if (rollback_ordered) {
		return now >= (rollback_ordered_since ?? now) + SCHEMA_ROLLBACK_WAIT_MS
			? verdict('deadline', ROLLBACK_NOT_CARRIED_OUT)
			: verdict('rollback_ordered')
	}
	if (version!==null && progress==='needs_restore') {
		return verdict('needs_restore')
	}
	if (version!==null && progress==='failed') {
		return verdict('run_failed')
	}
	if (version!==null) {
		const ending = resolve_health_outcome(state, version, digest, boot_schema, boot_schema_moved)
		// 'schema_failed' waits for the watchdog's rollback — but only for its
		// boot grace and cadence (SCHEMA_ROLLBACK_WAIT_MS from the first sighting):
		// past it the rollback did not come, and re-arming the tick forever would
		// leave the panel spinning with nothing reported (RCY-300). The
		// server-gone deadline is NOT that wait. The ending rides along so the
		// caller words the deadline as a schema failure.
		if (ending.outcome==='schema_failed'
			&& now >= (schema_failed_since ?? now) + SCHEMA_ROLLBACK_WAIT_MS) {
			return verdict('deadline', ending)
		}
		if (ending.outcome==='updated' || ending.outcome==='needs_restore' || ending.outcome==='schema_failed') {
			return verdict(ending.outcome, ending)
		}
		// nothing to compare against (panel resumed with no tokens): a rollback
		// the panel cannot see is as false as a success
		// (a green server whose run ended rolled back says it itself)
		if (!state.expected_version && !state.expected_digest && progress!=='rolling_back') {
			return verdict('unconfirmed', ending)
		}
		return verdict('rolled_back', ending)
	}
	// a rollback already announced: the wait is the watchdog's, and an
	// unreachable /health inside it is the rollback RESTARTING the service —
	// the server-gone deadline must not end it (RCY-300 review)
	const announced = rollback_ordered_since ?? schema_failed_since ?? null
	const gone_deadline = announced!==null
		? Math.max(current_deadline, announced + SCHEMA_ROLLBACK_WAIT_MS)
		: current_deadline
	if (now >= gone_deadline) {
		return verdict('deadline', rollback_ordered_since!==null ? ROLLBACK_NOT_CARRIED_OUT : null)
	}
	return verdict('poll')
}//end health_tick_verdict



/**
* INITIAL_HEALTH_POLL
* The /health poller's state when it starts (render_update_code poll_health):
* the server-gone deadline from `now`, no run state seen, no rollback announced.
* @param {number} now
* @returns {{deadline:number, run_state:(string|null), schema_failed_since:(number|null), rollback_ordered_since:(number|null)}}
*/
export const initial_health_poll = function(now) {
	return { deadline: now + SERVER_GONE_MS, run_state: null, schema_failed_since: null, rollback_ordered_since: null }
}//end initial_health_poll



/**
* HEALTH_POLL_STEP
* ONE tick of the /health poller, pure: what one answer (`observed`, read
* through read_health_body; all null when /health did not answer) decides, and
* the poller state the NEXT tick starts from. The poller holds nothing else:
* every value health_tick_verdict needs across ticks is threaded HERE — the
* RCY-300 bug class was a value (the first schema_failed sighting) the closure
* forgot to pass, which left the panel re-arming forever (C8 → C11 review).
*  - deadline: the verdict's (a new run state moves it, and so does every answer of a
*    server that waits for its database: it is not gone);
*  - run_state: the running run's last state, when the verdict stepped it;
*  - schema_failed_since / rollback_ordered_since: the FIRST such answer's time, kept.
* @param {Object} poll - initial_health_poll() or the previous step's `poll`
* @param {Object|null} observed - {version, digest, boot_schema, boot_schema_moved, rollback_ordered, waiting, run}
* @param {number} now
* @param {Object} state - the phase state (expected version/digest)
* @returns {{verdict:{action:string, step:(Object|null), ending:(Object|null), deadline:number}, poll:{deadline:number, run_state:(string|null), schema_failed_since:(number|null), rollback_ordered_since:(number|null)}}}
*/
export const health_poll_step = function(poll, observed, now, state) {

	const run = observed?.run ?? null
	const verdict = health_tick_verdict({
		version				: observed?.version ?? null,
		progress			: run_progress(run),
		run,
		run_state			: poll.run_state,
		deadline			: observed?.waiting ? now + SERVER_GONE_MS : poll.deadline,
		now,
		state,
		digest				: observed?.digest ?? null,
		boot_schema			: observed?.boot_schema ?? null,
		boot_schema_moved	: observed?.boot_schema_moved ?? null,
		schema_failed_since	: poll.schema_failed_since,
		rollback_ordered	: observed?.rollback_ordered ?? false,
		rollback_ordered_since : poll.rollback_ordered_since ?? null
	})
	const first_sighting = (action, since) => verdict.action===action ? (since ?? now) : since

	return {
		verdict,
		poll : {
			deadline			: verdict.deadline,
			run_state			: verdict.step!==null ? verdict.step.last_state : poll.run_state,
			schema_failed_since	: first_sighting('schema_failed', poll.schema_failed_since),
			rollback_ordered_since : first_sighting('rollback_ordered', poll.rollback_ordered_since ?? null)
		}
	}
}//end health_poll_step



// @license-end
