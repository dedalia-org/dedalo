// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global */
/*eslint no-undef: "error"*/



/**
* API_TRANSPORT
* The ONE fetch+normalise core of the client. No DOM, no page globals: imported
* by data_manager.js (page), page/js/worker_cache.js (Worker) and core/service_worker.js
* (module Service Worker) — there is no fourth copy of "how to call the API"
* (client_error_contract_tripwire).
*
* Algorithm (one attempt):
*   fetch never throws on status → read the body text ONCE → parse JSON when the
*   content-type says JSON (or the text looks like JSON) → normalize_api_error.
*   Success (a 2xx AND `ok===true`, both) returns {json, api_error:null, response}. Failure decides
*   `should_retry` from `api_error.retryable` and the `Retry-After` header
*   (honoured over the backoff) — NEVER from a status list — and, once out of
*   attempts, returns {json, api_error, response} (response null when the
*   network never answered). The loop emits NO UI: `on_wait(attempt, delay,
*   reason)` is the only hook ('busy' = the health probe found the server alive
*   mid-attempt and EXTENDED the deadline by that many ms; 'retry' = sleeping
*   before the next attempt).
*
* (!) Every attempt holds a live deadline at all times. A busy server buys the
* attempt more time; it never removes the timer (see `busy_grace` below). The
* headers do not end it either: while the body arrives, the deadline is the
* longest SILENCE allowed (`timeout_ms`, armed again by every chunk), so a slow
* large answer is read to the end and a connection that went dead is not.
*/

// imports
	import {
		drain_body,
		normalize_api_error,
		normalize_transport_error
	} from './api_error.js'



/**
* CHECK_HEALTH
* Cache-busted GET of the engine liveness endpoint. Tells a slow-but-alive
* server from a dead one; never throws.
* @param {string} health_url
* @return Promise<bool>
*/
export const check_health = async (health_url) => {
	try {
		const url		= health_url + (health_url.includes('?') ? '&' : '?') + 'time=' + Date.now() + Math.floor(Math.random() * 1000)
		const response	= await fetch(url, {method:'GET', cache:'no-cache'})
		if (response.ok) {
			drain_body(response)
			return true
		}
		// ALIVE BUT NOT READY (update audit 2026-10-29, U-01/U-04): a server whose
		// boot migration failed, or whose database is ahead of its code, answers
		// 503 with `db: 'ok'`. It is answering — this probe tells slow from DEAD,
		// so it must not read that as a dead server.
		if (response.status===503) {
			const body = await response.json().catch(() => null)
			return body?.db==='ok'
		}
		drain_body(response)
		return false
	} catch (error) {
		return false
	}
}//end check_health



/**
* READ_TEXT
* The body as text, telling `on_progress` about every chunk that arrives.
* @param {Response} response
* @param {Function} on_progress
* @return Promise<string>
*/
const read_text = async (response, on_progress) => {
	const reader = response.body?.getReader?.()
	if (!reader) return response.text()
	const decoder	= new TextDecoder()
	let text		= ''
	while (true) {
		const {done, value} = await reader.read()
		if (done) return text + decoder.decode()
		on_progress()
		text += decoder.decode(value, {stream:true})
	}
}//end read_text



/**
* PARSE_BODY
* Reads the body text once and parses it when it is (or looks like) JSON.
* @param {Response} response
* @param {Function} on_progress - called for every chunk of the body
* @return {json:*|null, text:string}
*/
const parse_body = async (response, on_progress) => {
	let text = ''
	try {
		text = await read_text(response, on_progress)
	} catch (error) {
		return {json:null, text:'', read_error:error}
	}
	const content_type	= response.headers?.get?.('content-type') || ''
	const looks_json	= /^\s*[\[{]/.test(text)
	if (!content_type.includes('json') && !looks_json) {
		return {json:null, text}
	}
	try {
		return {json: JSON.parse(text), text}
	} catch (error) {
		return {json:null, text, parse_error:error}
	}
}//end parse_body



/**
* RETRY_AFTER_MS
* `Retry-After` as milliseconds (seconds or HTTP-date), or null.
*/
const retry_after_ms = (response) => {
	const value = response?.headers?.get?.('retry-after')
	if (!value) return null
	const seconds = Number(value)
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
	const at = Date.parse(value)
	return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null
}//end retry_after_ms



/**
* UPLOAD_FLOOR_MS
* Upload time ADDED to the per-attempt deadline for a string body: its UTF-8
* size at a slow worst-case uplink. A fixed 5 s aborted multi-MB saves mid-upload
* while the server went on to COMMIT them, so the user saw an error for a stored save.
* shortcut: MIN_UPLINK_BYTES_PER_MS is an assumed link speed, not measured; tune if real remotes still abort.
* @param {*} body
* @return {number} ms (0 for non-string bodies: FormData uploads keep the caller's timeout)
*/
const MIN_UPLINK_BYTES_PER_MS = 64 // ~64 KB/s
export const upload_floor_ms = (body) => {
	// bytes on the wire, not UTF-16 units: multibyte text is up to 3x longer as UTF-8
	return typeof body==='string' ? Math.ceil(new TextEncoder().encode(body).length / MIN_UPLINK_BYTES_PER_MS) : 0
}//end upload_floor_ms



/**
* FETCH_API
* @param {string} url
* @param {Object} init - native fetch init (method, headers, body, signal, …)
* @param {Object} [options]
*   timeout_ms  {number}   per-attempt abort (default 5000; grows by the backoff delay per retry;
*                          plus upload_floor_ms(init.body) until an attempt times out). Once the
*                          headers are in: the longest silence allowed while the body arrives
*   retries     {number}   max attempts (default 5)
*   resend_body {string}   the body of attempts 2..n when it differs from init.body (RCX-035:
*                          a resend carries the ledger generation it is fenced to)
*   base_delay  {number}   backoff base in ms (default 500): delay = base_delay * 2^(attempt-1)
*   on_wait     {Function} (attempt, delay_ms, reason:'busy'|'retry') — UI hook, optional
*   health_url  {string}   liveness endpoint for the mid-attempt probe (default '/health')
*   busy_grace_ms {number} extra time granted ONCE per attempt when that probe finds
*                          the server alive (default: the attempt's backoff delay + 3000)
* @return Promise<{json:*, api_error:ApiError|null, response:Response|null}>
*/
export const fetch_api = async (url, init = {}, options = {}) => {

	const timeout_ms	= options.timeout_ms ?? 5000
	// upload time is ADDED (the server still needs its budget once the body is in).
	// Dropped after the first timed-out attempt so a dead link fails in ~one floor, not retries x floor.
	let upload_ms		= upload_floor_ms(init.body)
	const retries		= Math.max(1, options.retries ?? 5)
	const base_delay	= options.base_delay ?? 500
	const on_wait		= typeof options.on_wait==='function' ? options.on_wait : null
	const health_url	= options.health_url ?? '/health'
	const busy_grace_ms	= options.busy_grace_ms ?? null // null = derive per attempt (delay + 3000)
	const caller_signal	= init.signal || null
	// the bytes of attempts 2..n when they differ from the first (RCX-035: a
	// resend is fenced to the ledger generation the call was sent to)
	const resend_body	= typeof options.resend_body==='string' ? options.resend_body : null

	let attempt		= 0
	let last		= {json:null, api_error:null, response:null}

	while (attempt < retries) {
		attempt++
		const delay				= base_delay * Math.pow(2, attempt - 1)
		const current_timeout	= (attempt===1 ? timeout_ms : timeout_ms + delay) + upload_ms
		// the ONE extension a busy server earns; also the value on_wait reports, so
		// the notice and the wait it describes expire together
		const busy_grace		= busy_grace_ms ?? (delay + 3000)

		// one controller per attempt; the caller's signal aborts it too
		const controller	= new AbortController()
		let timed_out		= false
		let settled			= false
		const on_caller_abort = () => controller.abort()
		if (caller_signal) {
			if (caller_signal.aborted) controller.abort()
			else caller_signal.addEventListener('abort', on_caller_abort, {once:true})
		}
		// THE deadline for this attempt. In a `let` because the busy probe below
		// REPLACES it — the one thing it may never do is leave the attempt without one.
		// `attempt_started` is monotonic (performance.now, available in window, worker
		// and service worker alike) so the probe can extend the deadline additively.
		const attempt_started	= performance.now()
		const fire_timeout		= () => { timed_out = true; controller.abort() }
		let timeout_id			= setTimeout(fire_timeout, current_timeout)
		// mid-attempt health probe: an answering server is BUSY, not dead — so it
		// buys the attempt more time instead of being aborted at the deadline, and
		// the UI is told why it is waiting.
		// (!) It buys TIME, not IMMUNITY. This used to `clearTimeout(timeout_id)`
		// and never re-arm, so from the first successful probe the request had NO
		// timeout at all: a server that answered /health and then stalled left the
		// promise pending for the life of the page — busy toast already
		// auto-dismissed, frozen widget, no error path, and only a caller-supplied
		// AbortSignal (which almost no caller passes) could still end it.
		// ONE grant per attempt is deliberate: a server still busy when the grace
		// runs out fails this attempt and the retry loop hands the next one a larger
		// budget (timeout_ms + delay), which is where longer waits belong.
		const health_id = setTimeout(async () => {
			const alive = await check_health(health_url)
			// the probe may resolve after the request itself did — say nothing then
			if (alive && !settled) {
				// (!) ADDITIVE, never a replacement: re-arm at whatever is LEFT of the
				// original budget PLUS the grace, so a busy answer can only ever push
				// the deadline later. Re-arming at `busy_grace` alone would SHORTEN it
				// for every caller whose timeout exceeds twice the grace — make_backup
				// passes 3_600_000 ms for pg_dump, so a probe at the 30-minute mark
				// would have killed the backup 3.5 s later instead of at the hour.
				const remaining	= Math.max(0, current_timeout - (performance.now() - attempt_started))
				const extension	= remaining + busy_grace
				clearTimeout(timeout_id)
				timeout_id = setTimeout(fire_timeout, extension)
				if (on_wait) on_wait(attempt, extension, 'busy')
			}
		}, Math.floor(current_timeout / 2))

		try {
			const response	= await fetch(url, {
				...init,
				body	: (attempt > 1 && resend_body!==null) ? resend_body : init.body,
				signal	: controller.signal
			})
			settled = true
			clearTimeout(health_id)
			// the headers are in, the body may still stall: from here the deadline
			// is the longest silence allowed between two chunks
			const arm_body_deadline = () => {
				clearTimeout(timeout_id)
				timeout_id = setTimeout(fire_timeout, timeout_ms)
			}
			arm_body_deadline()
			const {json, read_error}	= await parse_body(response, arm_body_deadline)
			clearTimeout(timeout_id)
			// aborted while the body was still arriving: an abort, not an unreadable answer
			if (read_error && controller.signal.aborted) throw read_error
			// success = a 2xx AND `ok===true` (P2-26): a non-2xx is a failure whatever
			// its body, a 2xx without a success envelope (no JSON, a bare object) is
			// client.bad_response — both decided by the ONE normaliser
			const api_error	= normalize_api_error(response, json)
			last = {json, api_error, response}
			if (!api_error) return last
			// should_retry: the answer says so, or the server named a wait
			const wait = retry_after_ms(response)
			if (!(api_error.retryable===true || wait!==null) || attempt >= retries) return last
			// …unless this answer SPENT the request's idempotency key (dispatch.ts
			// stampSpentKey): a resend is never run, only answered
			// `idempotency.outcome_unknown`, which would hide the reason given here
			if (json?.idempotency_spent===true) return last
			const sleep = wait ?? delay
			if (on_wait) on_wait(attempt, sleep, 'retry')
			await new Promise((resolve) => setTimeout(resolve, sleep))
		} catch (error) {
			settled = true
			clearTimeout(timeout_id); clearTimeout(health_id)
			const caller_aborted = !!caller_signal?.aborted
			const api_error = normalize_transport_error(error, {timed_out, caller_aborted, timeout_ms: current_timeout, attempt})
			last = {json:null, api_error, response:null}
			if (timed_out) upload_ms = 0
			if (caller_aborted || api_error.retryable!==true || attempt >= retries) return last
			if (on_wait) on_wait(attempt, delay, 'retry')
			await new Promise((resolve) => setTimeout(resolve, delay))
		} finally {
			if (caller_signal) caller_signal.removeEventListener('abort', on_caller_abort)
		}
	}

	return last
}//end fetch_api



// @license-end
