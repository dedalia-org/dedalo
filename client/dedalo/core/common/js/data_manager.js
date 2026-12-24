// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, page_globals, SHOW_DEBUG, DEDALO_CORE_URL, DEDALO_API_URL, Promise */
/*eslint no-undef: "error"*/



/**
* DATA_MANAGER
* Central client-to-server request layer for Dédalo v7.
*
* Responsibilities:
* - Building and dispatching all API calls to the JSON endpoint
*   (`api/v1/json/`) with configurable HTTP options (method, mode, credentials).
* - Delegating the fetch itself to the shared, DOM-free transport
*   `api_transport.js` (`fetch_api`: read-once body, JSON parse, envelope
*   normalisation, retry keyed on `retryable` + `Retry-After`, per-attempt
*   timeout with the busy-server health probe). The same transport serves the
*   cache Worker and the Service Worker, so there is ONE request algorithm.
* - CSRF token management (SEC-008): reads the token from `page_globals.csrf_token`,
*   injects it as `X-Dedalo-Csrf-Token`, refreshes it from every response, and
*   performs a single transparent retry on CSRF rejection — both ONLY for a
*   session of the page's own user (`session_user_id` beside the token,
*   error_dispatch.settle_session_identity): another user's session latches the
*   page identity and reloads it instead.
* - The PAGE-IDENTITY LATCH (LEAD-2): while error_dispatch has revoked the page
*   identity (a re-login authenticated another user), `request`,
*   `request_stream` and `request_fetch_stream` send nothing but the login door
*   (`refused_by_page_identity`) and answer `client.aborted`
*   (`details.reason:'page_identity_revoked'`).
* - Short-circuit caching against the browser's IndexedDB (`cache_handler: {handler:'localdb'}`).
* - SSE / NDJSON streaming support via `request_stream` / `request_fetch_stream` /
*   `read_stream`.
* - Persisting UI state and cached lookups to IndexedDB through the
*   `*_local_db*` family of methods.
* - Convenience download helpers (`download_url`, `download_data`).
*
* ERROR CONTRACT (envelope v2, see api_error.js): `request` resolves the server
* envelope. On ANY failure — envelope `ok:false`, transport, unparseable body —
* the resolved object carries `error` = an `ApiError` (`request_failed(api_response)`
* is THE test), and the transport publishes `'api_error'` (the ApiError) on the
* event bus. The payload of a success is `response_data(api_response)`.
* A SUCCESS may also carry `notices[]` (non-fatal coded facts, ERRORS_SPEC §3):
* they are published once as `'api_notices'` and rendered by the page's
* `handle_api_notice` subscriber unless a caller reads them itself.
*
* IDEMPOTENCY CONTRACT (CLI-01 / P0-10, 2026-08-28 —
* WC-2026-08-28-idempotency-key): the retry loop above re-sends a POST the
* server may ALREADY be executing (the abort is client-side only; the engine
* has no request.signal handling, so an aborted attempt runs to completion and
* COMMITS). So every request this layer may resend is STAMPED: `execute_request`
* mints one `idempotency_key` per logical call and puts it in the body ONCE,
* before serialization, so all attempts of that call are byte-identical and the
* server replays the first answer instead of executing again. A request that
* CANNOT be stamped (a pre-serialized string body) is never resent more than
* once. Callers do not opt in and must not pass a key themselves — a key reused
* across two different operations is worse than no key at all.
*
* Main exports: `data_manager` (namespace object), `check_server_health`,
* `render_msg_to_inspector`, `download_url`, `download_data`.
*/

// imports
	import {JSON_parse_safely} from '../../../core/common/js/utils/util.js'
	import {event_manager} from './event_manager.js'
	import {dd_request_idle_callback} from './events.js';
	import {fetch_api, check_health} from './api_transport.js'
	import {
		ApiError,
		CLIENT_ERROR,
		client_failure,
		normalize_api_error,
		normalize_transport_error,
		response_data
	} from './api_error.js'
	import {render_error_toast} from './render_api_error.js'
	import {create_request_activity} from './request_activity.js'
	import {
		refused_by_page_identity,
		is_login_door_body,
		settle_session_identity
	} from './error_dispatch.js'



/**
* DATA_MANAGER
* Namespace / static object that owns all client-to-server communication.
* All API calls pass through `data_manager.request`; streaming calls use
* `data_manager.request_stream` or `data_manager.request_fetch_stream`.
* IndexedDB access is mediated by the `*_local_db*` methods.
*/
export const data_manager = function() { }

// static properties

/**
* CREDENTIALS
* Default `credentials` option for all `fetch()` calls.
* `'same-origin'` sends cookies only to the same origin (Dédalo default).
* Set to `'include'` when the API is on a different origin (cross-domain setup).
* @type {string}
*/
data_manager.credentials = 'same-origin'

/**
* MODE
* Default `mode` option for all `fetch()` calls.
* `'cors'` allows cross-origin requests subject to CORS headers.
* @type {string}
*/
data_manager.mode = 'cors'

/**
* URL
* Derived API endpoint URL.
* Prefers the global `DEDALO_API_URL` constant (set during page bootstrap)
* and falls back to the relative path `'../api/v1/json/'` for same-host installs.
* Accessed as a getter so it always reflects the current global value.
* @type {string}
*/
Object.defineProperty(data_manager, 'url', {
	get: function() {
		if(typeof DEDALO_API_URL !== 'undefined') {
			return DEDALO_API_URL
		}
		const api_url = '../api/v1/json/'

		return api_url
	}
});

/**
* HEALTH_URL
* URL of the engine's lightweight liveness endpoint. The TS/Bun engine serves it
* at the ORIGIN ROOT `/health` (src/server.ts: `url.pathname === '/health'`), NOT
* under the API path — the legacy `<api>/health/` path 404s on the TS engine
* (that stale path is why the system_info widget reported `false`). Kept as an
* absolute, origin-relative path so it resolves the same from any page depth; the
* reverse proxy must forward `/health` to the engine (see deploy/nginx.conf).
* Used by the transport's mid-attempt probe to tell a slow-but-alive server
* from a dead one.
* @type {string}
*/
Object.defineProperty(data_manager, 'health_url', {
	get: function() {
		return '/health'
	}
});



/**
* CHECK_SERVER_HEALTH
* Probes the lightweight health endpoint to verify the server is reachable
* and responding without triggering the full API bootstrap (cache-busted, so a
* proxy cannot mask an outage). Thin wrapper over the transport's `check_health`
* kept for the widgets that import it (system_info, diffusion_server_control).
* @returns {Promise<boolean>} true when the server responds with HTTP 2xx
*/
export const check_server_health = async () => {
	return check_health(data_manager.health_url)
}//end check_server_health



/**
* REQUEST
* Central API call dispatcher. Serializes `options.body` to JSON, attaches the
* CSRF token (SEC-008), dispatches through the shared transport (`fetch_api`),
* and resolves the API envelope.
*
* Algorithm:
*  0. Coalescing (READS ONLY): a request carrying
*     `cache_handler:{handler:'localdb', id}` — the caller's explicit declaration
*     that this is an idempotent, cacheable read — joins the in-flight request
*     for the same `cache_handler.id` instead of issuing a second identical
*     round-trip. Writes are NEVER coalesced: they carry no cache_handler, so
*     they cannot even reach the registry. Requests with a caller `signal` and
*     the internal `_csrf_retried` resend bypass coalescing (see
*     `in_flight_requests`). Joined callers on success receive a structuredClone
*     of the envelope, never the leader's object.
*  1. Merge options over the safe defaults (5 retries, 500 ms base delay,
*     5 000 ms timeout) — every default is overridable per call.
*  2. CSRF header from `page_globals.csrf_token` unless the caller set one.
*  3. `cache_handler.handler==='localdb'` → IndexedDB short-circuit on a hit.
*  4. URL / body validation → a `client.*` failure envelope, no network.
*  5. `fetch_api`: fetch never throws on status → body read ONCE → JSON →
*     `normalize_api_error` → retry ONLY when `api_error.retryable` or the
*     server sent `Retry-After` (no status list, no 401/403 carve-outs — an
*     auth/permission answer is an envelope like any other and is dispatched
*     on its CODE). The mid-attempt health probe only extends the deadline;
*     what the user sees of a wait is the `request_activity` state (elapsed
*     time, one page-level cue — see request_activity.js).
*  6. Refresh `page_globals.csrf_token` from every envelope (success or
*     failure) and publish `session_activity` (WC-051) — when the session is
*     the page user's (settle_session_identity 'adopt'). Otherwise the token is
*     not taken; a non-login-door call answers `client.aborted`
*     (`details.reason:'page_identity_revoked'`) and the page reloads.
*  7. `auth.csrf_failed` → resend exactly once
*     (`_csrf_retried`) — reached only after step 6 adopted the token.
*  8. Failure: attach `error` = the ApiError to the envelope (or synthesise
*     `{ok:false, error}` when no JSON), publish `'api_error'`, toast TRANSPORT
*     failures (the user must learn the network is down even when no caller
*     handles the failure), resolve the envelope.
*  9. Success: publish `'api_notices'` when the envelope carries any, write
*     through to IndexedDB on idle when cached; resolve the envelope.
*
* @param {Object} options - Request configuration
* @param {string} [options.url] - Override the default API URL
* @param {string} [options.method='POST'] - HTTP method
* @param {string} [options.cache='no-cache'] - Fetch cache mode
* @param {string} [options.mode] - Fetch mode (defaults to `data_manager.mode`)
* @param {string} [options.credentials] - Fetch credentials (defaults to `data_manager.credentials`)
* @param {Object} [options.headers] - HTTP request headers
* @param {string} [options.redirect='follow'] - Fetch redirect mode
* @param {string} [options.referrer='no-referrer'] - Fetch referrer
* @param {Object|string|null} [options.body=null] - Request payload; objects are JSON-stringified
* @param {AbortSignal} [options.signal] - Caller abort (→ `client.aborted`, never retried)
* @param {number} [options.retries=5] - Maximum attempts, an integer >= 1 (1 = send once, no
*   idempotency key). Anything else - undefined, null, NaN, a string - falls back to the
*   default (see normalize_retries): the stamp and the resend count are decided from ONE value
* @param {number} [options.base_delay=500] - Base exponential-backoff delay in ms
* @param {number} [options.timeout=5000] - Per-attempt timeout in ms
* @param {Object} [options.cache_handler] - IndexedDB cache descriptor `{handler:'localdb', id:string}`
* @param {string} [options.notices='page'] - Who renders a SUCCESS envelope's
*   `notices[]`: 'page' publishes `'api_notices'` (the page subscriber toasts them
*   through the policy table); 'caller' publishes NOTHING, because the caller
*   renders the notice in its own wrapper and a second toast would duplicate it.
* @param {Function|null} [options.silent_error=null] - `(api_error) => boolean`: true
*   for a failure the CALLER handles itself (e.g. a polling loop's "still running"
*   answers). Such a failure is returned but neither published as 'api_error',
*   toasted nor logged to the console. Every other failure still reaches the page
*   (relogin, no-access, toast).
* @param {boolean|null} [options.busy_notice=null] - Whether this call feeds the
*   slow-server cue. null = yes, unless its action is in BACKGROUND_ACTIONS or its
*   timeout exceeds LONG_WAIT_TIMEOUT_MS (a declared long operation); true =
*   always; false = never (the caller shows its own progress, or nobody waits).
* @param {Function} [options._end_wait] - Internal; the CSRF resend's inherited
*   slow-server entry. Callers never set it.
* @param {boolean} [options._csrf_retried] - Internal flag; prevents recursive CSRF retry
* @param {string} [options.idempotency_key] - Internal; the key minted for THIS
*   logical call and carried through the transparent CSRF resend so the resend
*   is the same operation, not a second one. Callers never set it.
* @param {string|null} [options._resend_generation] - Internal (RCX-035); set by
*   the CSRF resend and data_manager.replay: the call is a RESEND from its first
*   attempt, fenced to this ledger generation. Callers never set it.
* @param {number} [options._resend_sent_at] - Internal (RCY-288 review); set
*   with `_resend_generation`: when the FIRST attempt was sent (ms epoch), so a
*   replay handle's `created` stays the original call's, never a resend's.
* @returns {Promise<Object>} The API envelope. Always an object; on failure it
*   carries `error` (an ApiError) — test with `request_failed(api_response)`.
*/
data_manager.request = async function(options) {

	// THE PAGE-IDENTITY LATCH (LEAD-2): after a re-login as another identity the
	// page's cached state is not this session's — nothing but the login door
	// leaves it until it reloads (error_dispatch.refused_by_page_identity). Not
	// published, not toasted: client.aborted is silent by policy, and the reload
	// already asked for is the user's answer.
	if (refused_by_page_identity(options?.body)) {
		return client_failure(page_identity_error(options?.body))
	}

	// coalescing key. ONLY a request the caller explicitly declared cacheable
	// (`cache_handler:{handler:'localdb', id}`) is eligible: that declaration is
	// the caller's statement that the call is an idempotent READ, and the id is
	// already a complete fingerprint of the query (see get_section_elements_context
	// in common.js). Keying on the id — never on a hash of the body — makes it
	// structurally impossible to coalesce a write: two saves that happen to
	// serialize identically are two distinct operations and must both run.
	// Excluded on purpose:
	// - `options.signal`: a joined caller would inherit the leader's abort (and
	//   the leader the follower's non-abort); an abortable read runs alone.
	// - `options._csrf_retried`: the transparent CSRF resend fires INSIDE the
	//   leader's own execution while its promise is still registered — joining
	//   would await itself and deadlock.
	const coalesce_key = (
		options.cache_handler?.handler==='localdb'
		&& options.cache_handler.id
		&& !options.signal
		&& !options._csrf_retried
	)
		? options.cache_handler.id
		: null

	if (!coalesce_key) {
		return execute_request(options)
	}

	// join an in-flight identical read
	const in_flight = in_flight_requests.get(coalesce_key)
	if (in_flight) {
		const envelope = await in_flight
		// every joined caller gets its OWN success envelope (structuredClone),
		// mirroring the IndexedDB hit path, where each read returns an
		// independent structured clone — callers mutate what they get back
		// (context patching, response_data storage), so sharing one object
		// instance would cross-contaminate them. Failure envelopes are returned
		// shared: they carry an ApiError class instance (not cloneable without
		// losing its prototype) and callers only read them.
		return (envelope && envelope.ok===true)
			? structuredClone(envelope)
			: envelope
	}

	// leader: register the promise, clear it when it settles — success AND
	// failure — so a later call can retry after an error and the registry never
	// grows. The window closes at settle time, BEFORE the idle localdb
	// write-through lands; a caller arriving in that gap re-fetches (a missed
	// optimisation, never staleness) — keeping the entry longer would leave the
	// key live past the delete_local_db_data invalidation paths, which do not
	// know about this registry (the two-places hazard instances.js documents).
	const request_promise = execute_request(options)
	in_flight_requests.set(coalesce_key, request_promise)
	try {
		return await request_promise
	} finally {
		in_flight_requests.delete(coalesce_key)
	}
}//end request



/**
* REPLAY
* Re-sends, VERBATIM and under the SAME idempotency key, a stamped call whose
* outcome was unknown — the `replay` handle `request` attached to its failure
* envelope (RCX-035). The server's ledger recognises it as the same operation:
* it answers the original's stored answer (`idempotent_replay: true`), runs it
* ONCE if the original never reached this ledger, or refuses it again as still
* unknown (in_progress / outcome_unknown).
*
* The ledger is IN-MEMORY: it lives exactly as long as the server process. A
* replay that reaches a RESTARTED process would find no entry and execute as
* new — so the replay carries the ledger generation its handle recorded
* (`idempotency_generation`), and the server refuses a mismatch
* (`idempotency.replay_unavailable`, never replayable: the edit is pinned and
* the operator reloads and checks the record). Within one generation the key
* is answered by the ledger for its whole TTL — the client window
* (UNKNOWN_SAVE_REPLAY_WINDOW_MS) is inside it. Never a second execution.
*
* The bytes are the original's: the body is parsed back from the very string
* that was sent and re-stamped with the same key, so the server's request
* fingerprint (body minus key, generation and csrf token) is identical.
*
* @param {Object} handle - an envelope's `replay` (frozen, from `request`)
* @returns {Promise<Object>} the envelope, like `request`
*/
data_manager.replay = async function(handle) {

	return resend_handle(handle, {})
}//end replay



/**
* PROBE
* Asks the server's ledger, WITHOUT running anything, what became of a stamped
* call whose outcome was unknown (WC-2026-12-13-idempotency-probe): the replay
* handle's own bytes, key and generation plus `idempotency_probe: true` (outside
* the fingerprint). The ledger answers the original's stored answer
* (`idempotent_replay: true` — the record it created), its own unknown
* (outcome_unknown / in_progress), a refusal for a restarted ledger
* (replay_unavailable) — or, for a key it never saw, CLOSES the key and answers
* `idempotency.abandoned`: the original never ran and, should it still arrive,
* never will. The automatic settle of a lost creation (unknown_outcome.js) is
* its one caller. A background call: it feeds no busy cue and announces no
* failure (the caller reads its answer).
* @param {Object} handle - an envelope's `replay` (frozen, from `request`)
* @returns {Promise<Object>} the envelope, like `request`
*/
data_manager.probe = async function(handle) {

	return resend_handle(handle, {
		probe		: true,
		busy_notice	: false,
		silent_error: () => true
	})
}//end probe



/**
* RESEND_HANDLE
* The ONE call site that passes a key (replay and probe): the handle's own,
* minted by request for this very body (client_idempotency_tripwire names it).
* The body is the stored one minus its own key and generation — request
* re-stamps both — plus, for a probe, the probe flag.
* @param {Object} handle - an envelope's `replay`
* @param {Object} extra - {probe?, busy_notice?, silent_error?}
* @returns {Promise<Object>}
*/
const resend_handle = function(handle, extra) {

	const {
		idempotency_key			: _stored_key,
		idempotency_generation	: _stored_generation,
		idempotency_probe		: _stored_probe,
		...stored_body
	} = JSON.parse(handle.body)
	const { probe, ...request_extra } = extra
	const body = probe===true
		? {...stored_body, idempotency_probe: true}
		: stored_body

	return data_manager.request({
		...handle.options,
		...request_extra,
		body				: body,
		idempotency_key		: handle.idempotency_key,
		// every attempt of a replay is a resend, fenced to the handle's ledger
		_resend_generation	: handle.generation,
		// …and to the original's send time (the handle's `created`)
		_resend_sent_at		: handle.created
	})
}//end resend_handle



/**
* IN_FLIGHT_REQUESTS
* Module-level registry of in-flight cacheable READ requests, keyed by
* `cache_handler.id` → the pending envelope Promise. See the coalescing notes
* on `data_manager.request` (step 0 of the algorithm). Entries live only while
* the request is in flight; they are cleared on settle in `request` itself.
* @type {Map<string, Promise<Object>>}
*/
/**
* DEBUG_REDACTED
* A shallow copy of the request options for the SHOW_DEBUG request line, with
* EVERY body.options value replaced by a marker: the line shows the option KEY
* NAMES, never a value. The request itself is unchanged.
*
* Why every value and not a list of secret names: secrets ride in options under
* whatever name their form chose — the login password is `auth`, the reset flow
* sends `code` / `new_password` / `reset_id`, the publication-host pairing a
* `passphrase` and a sealed `package_base64` — and a list of names rots the day
* a new form ships (it had: `auth` was missing). A rule with no list cannot.
* ONE secret rides OUTSIDE options: the RQO's top-level `current_password` (the
* recovery-credential proof, RCY-160 — the server takes it out at dispatch's first
* line), masked here too.
* Gates: test_api_error.js "the SHOW_DEBUG request line" (an unlisted key's value
* never appears); test_current_password.js (f) (the proof never appears).
* @param {Object} merged_options
* @return {Object}
*/
export const debug_redacted = function(merged_options) {
	const body = merged_options?.body
	if (!body || typeof body!=='object') {
		return merged_options
	}
	const shown = { ...body }
	if (body.options && typeof body.options==='object') {
		const redacted = {}
		for (const key of Object.keys(body.options)) {
			redacted[key] = '[redacted]'
		}
		shown.options = redacted
	}
	if (Object.hasOwn(body, 'current_password')) {
		shown.current_password = '[redacted]'
	}
	return { ...merged_options, body: shown }
}//end debug_redacted

const in_flight_requests = new Map()

/**
* LEDGER_STATE
* The server ledger generation (RCX-035) last seen on an adopted envelope —
* `ledger_generation`, which dispatch sends beside `csrf_token` on every keyed
* answer. The ledger is in-memory and dies with its process: a replay handle
* records the generation its call went to, and `data_manager.replay` sends it
* back so a restarted server refuses (never re-executes) a replay it cannot
* answer. Null until a keyed call has been answered.
*/
const ledger_state = {generation: null}

/**
* STAMP_BODY
* The serialized-body object of a stamped call: the caller's body (never
* mutated) plus its idempotency key and, for a RESEND, the ledger generation it
* is fenced to (RCX-035).
* @param {Object} body
* @param {string} idempotency_key
* @param {string|null} generation
* @returns {Object}
*/
const stamp_body = function(body, idempotency_key, generation) {
	return typeof generation==='string'
		? {...body, idempotency_key: idempotency_key, idempotency_generation: generation}
		: {...body, idempotency_key: idempotency_key}
}//end stamp_body



/**
* BACKGROUND_ACTIONS
* API actions nobody is waiting on: heartbeat-like calls fired by the page
* itself. They never feed the slow-server cue (a caller may still opt any call
* in or out with `busy_notice`).
* @type {Set<string>}
*/
const BACKGROUND_ACTIONS = new Set([
	'update_lock_components_state',	// component lock heartbeat
	'get_lock_status',				// page.js release poll (every 3 s)
	'get_activity'					// job_tray read / diffusion refresh tick
])



/**
* LONG_WAIT_TIMEOUT_MS
* A call whose caller granted it more than this per attempt is a DECLARED long
* operation (backups, DB rebuilds, ontology/code updates: 10 min to 6 h) and
* shows its own progress. By default it stays out of the slow-server cue — the
* "taking longer than usual" sentence would be false for the whole run. Its
* caller may still opt in with `busy_notice:true`.
* @type {number}
*/
export const LONG_WAIT_TIMEOUT_MS = 60000



/**
* REQUEST_ACTIVITY
* The page's ONE slow-server tracker. Publishes `'request_activity'`
* {level:'idle'|'slow'|'very_slow', pending} on level CHANGES only; page.js
* renders it (request_activity_indicator.js).
*/
export const request_activity = create_request_activity({
	on_change : (state) => event_manager.publish('request_activity', state)
})



/**
* IDEMPOTENCY_KEY_PATTERN
* The wire grammar the server's rqo schema enforces (src/core/concepts/rqo.ts).
* Kept here as the client's own statement of it: a key this file mints and the
* server refuses would 400 every write on the install.
* @type {RegExp}
*/
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/**
* MINT_IDEMPOTENCY_KEY
* One opaque, unguessable key per logical request.
*
* `crypto.randomUUID` is FIRST but not assumed: it exists only in a SECURE
* context, and a Dédalo install served over plain http (a museum LAN, the docker
* simple stack) has none — there the property is `undefined` and calling it
* would throw inside the transport. `crypto.getRandomValues` has no such
* restriction and is the real workhorse; `Math.random` is the last resort so a
* key is ALWAYS produced. A weak key is not a security boundary here (the ledger
* is scoped per authenticated principal server-side); it only has to be unique.
* @return {string}
*/
const mint_idempotency_key = function() {

	if (typeof crypto!=='undefined') {
		if (typeof crypto.randomUUID==='function') {
			try {
				return crypto.randomUUID()
			} catch (error) {
				// fall through to getRandomValues
			}
		}
		if (typeof crypto.getRandomValues==='function') {
			const bytes = new Uint8Array(16)
			crypto.getRandomValues(bytes)
			return Array.from(bytes, (byte) => byte.toString(16).padStart(2,'0')).join('')
		}
	}

	return (
		'k'
		+ Date.now().toString(36)
		+ Math.random().toString(36).slice(2,14)
		+ Math.random().toString(36).slice(2,14)
	).slice(0,64)
}//end mint_idempotency_key



/**
* SAFE_IDEMPOTENCY_KEY
* The minter behind its own grammar check. A key the server would refuse turns
* EVERY stamped write on the install into a 400 `request.invalid_rqo`, so the
* check is here rather than trusted: an out-of-grammar mint (a browser whose
* `randomUUID` is not one, a truncating polyfill) degrades to the hex fallback,
* and only if THAT is also out of grammar does the request go unstamped — which
* then costs it its retries (effective_retries), never its correctness.
* @return {string|null}
*/
const safe_idempotency_key = function() {

	const minted = mint_idempotency_key()
	if (IDEMPOTENCY_KEY_PATTERN.test(minted)) {
		return minted
	}
	console.error('data_manager: minted idempotency key is out of grammar', minted)

	return null
}//end safe_idempotency_key



/**
* PAGE_IDENTITY_ERROR
* What every transport answers while the page identity is revoked
* (error_dispatch.refused_by_page_identity): `client.aborted` — the request was
* never sent — with the reason in `details`, so a caller that inspects it can
* tell it from its own abort. `request` resolves it in a failure envelope; the
* stream doors reject with it.
* @param {*} body - the refused request body (only its action is reported)
* @returns {ApiError}
*/
const page_identity_error = (body) => new ApiError({
	code	: CLIENT_ERROR.ABORTED,
	source	: 'transport',
	details	: {
		reason	: 'page_identity_revoked',
		action	: (body && typeof body==='object' && typeof body.action==='string') ? body.action : null
	}
})



/**
* REQUEST_TOOL
* The tool a request addressed: the `source.model` of a `dd_tools_api` /
* `tool_request` body, else null. A tool refusal carries `details.reason_key`, and
* the label that key names lives in THAT tool's register.json — error_text can only
* find it if the ApiError says which tool was asked. Read off the request, never
* off the response (the server does not echo it).
* @param {*} body - the request body (an object, a pre-serialized string, or null)
* @returns {string|null}
*/
const request_tool = (body) => {
	if (!body || typeof body!=='object' || body.dd_api!=='dd_tools_api' || body.action!=='tool_request') {
		return null
	}
	const model = body.source?.model
	return (typeof model==='string' && model.length) ? model : null
}//end request_tool



/**
* NORMALIZE_RETRIES
* The attempt count of one request, decided ONCE. `{...default_options, ...options}`
* lets a key present with the value `undefined` (or `null`) OVERRIDE the default, and
* the two consumers of the count disagreed about such a value: the idempotency stamp
* asks `retries > 1` (false for undefined / null: NO key) while fetch_api clamps with
* `Math.max(1, retries ?? 5)` (5 attempts) - five byte-identical, UNSTAMPED resends of
* a write, i.e. the CLI-01 duplicate record. A NaN gave zero attempts. Here every
* consumer reads the same normalised number: a finite number is floored and clamped to
* >= 1, anything else is the default.
* @param {*} value - the caller's `retries` (may be undefined, null, NaN, a string...)
* @param {number} fallback - the default attempt count
* @returns {number} an integer >= 1
*/
const normalize_retries = (value, fallback) => {
	return (typeof value==='number' && Number.isFinite(value))
		? Math.max(1, Math.floor(value))
		: fallback
}//end normalize_retries



/**
* EXECUTE_REQUEST
* The single-request execution body behind `data_manager.request` (steps 1-9 of
* the algorithm documented there). Module-private: every caller goes through
* `request`, which decides whether to coalesce; the internal CSRF resend
* re-enters `request` with `_csrf_retried` set, which routes straight back here.
* @param {Object} options - same shape as `data_manager.request`
* @returns {Promise<Object>} the API envelope
*/
/**
* IS_SAME_ORIGIN_URL (SEC7-159)
* Returns true iff `url` resolves to `window.location.origin`. Never attach
* X-Dedalo-Csrf-Token or adopt inbound session/CSRF state from cross-origin URLs.
*/
const is_same_origin_url = function(url) {
	if (typeof window === 'undefined' || !window.location || !window.location.origin) {
		return true
	}
	try {
		return new URL(url, window.location.origin).origin === window.location.origin
	} catch {
		return false
	}
}

const execute_request = async function(options) {

	const self = data_manager

	const default_options = {
		url			: options.url || self.url,
		method		: 'POST', // *GET, POST, PUT, DELETE, etc.
		cache		: 'no-cache', // *default, no-cache, reload, force-cache, only-if-cached
		mode		: self.mode, // no-cors, cors, *same-origin
		credentials	: self.credentials, // include, *same-origin, omit . Default Dédalo: 'same-origin' (use 'include' for cross origin API)
		headers		: {'Content-Type': 'application/json'}, // 'Content-Type': 'application/x-www-form-urlencoded'
		redirect	: 'follow', // manual, *follow, error
		referrer	: 'no-referrer', // no-referrer, *client
		body		: null, // body data type must match "Content-Type" header
		signal		: null,
		retries		: 5, // default request retries int
		base_delay	: 500, // default base delay in ms
		timeout		: 5000, // default timeout in ms
		notices		: 'page', // 'page' = publish 'api_notices' (default); 'caller' = the caller renders them itself
		silent_error: null, // (api_error) => true for a failure the caller handles itself: returned, not announced
		busy_notice	: null // null = default (on, except BACKGROUND_ACTIONS and timeouts > LONG_WAIT_TIMEOUT_MS); true = always; false = never
	};

	const merged_options = { ...default_options, ...options };

	// vars from options applying defaults
	const { url, method, mode, cache, credentials, headers, redirect, referrer, body, signal, base_delay, timeout, notices, silent_error, busy_notice } = merged_options;
	// ONE attempt count for both the stamp below and the retry loop (normalize_retries)
	const retries = normalize_retries(merged_options.retries, default_options.retries)

	// CLI-01 / P0-10 — THE IDEMPOTENCY STAMP (WC-2026-08-28-idempotency-key).
	// A request this layer may RESEND must be one the server can recognise as the
	// SAME operation, because the resend is not a replacement: the aborted attempt
	// is aborted only here, the engine has no request.signal handling, and its
	// handler runs to completion and COMMITS. Unstamped, one click on "New record"
	// on a throttled link produced up to five blank records in the catalogue.
	//
	// Minted ONCE per logical call and injected ONCE, below, before serialization:
	// every attempt of this call then ships byte-identical bytes, which is the
	// property the server's ledger keys on. Reused verbatim by the transparent
	// CSRF resend (that is the same operation retried, not a new one).
	//
	// Only a request that CAN be stamped gets one: a plain object body, into which
	// a key can be injected. A string body (pre-serialized by the caller) and an
	// array body cannot take one — see effective_retries for what that costs them.
	const stampable_body = (
		body!==null
		&& typeof body==='object'
		&& !Array.isArray(body)
	)
	const idempotency_key = (retries > 1 && stampable_body)
		? (options.idempotency_key || safe_idempotency_key())
		: null

	// DEFENCE IN DEPTH (P0-10 direction (b)), and the ONE place it can be applied
	// without depending on ~130 call sites remembering: retrying is CONDITIONAL on
	// being stamped. A body we could not stamp (a caller that pre-serialized its
	// own JSON string) is sent AT MOST ONCE, because a blind resend of an
	// unrecognisable write is exactly the defect. A request with NO body at all is
	// exempt: a bodyless GET (a read) duplicates
	// nothing on the server, and killing its retry would break a legitimate
	// recovery on a flaky link for no gain.
	const effective_retries = (retries > 1 && !idempotency_key && body!==null && body!==undefined)
		? 1
		: retries

	// RCX-035 — THE RESTART FENCE. The server's idempotency ledger is in-memory:
	// it dies with its process. A RESEND of this call that reaches a restarted
	// process finds no entry and would execute again. So the ledger generation is
	// SNAPSHOTTED ONCE, when the call is sent (the last generation adopted), and
	// every RESEND carries it (`idempotency_generation`): a process that does not
	// hold the key and is not that generation refuses it
	// (`idempotency.replay_unavailable`) instead of running it.
	//  - the FIRST attempt of a call is not a resend: unstamped;
	//  - a CSRF resend and a data_manager.replay are resends from their first
	//    attempt (`_resend_generation`, the original call's snapshot);
	//  - a null snapshot (no keyed answer seen yet on this page) is UNFENCED:
	//    nothing is stamped (WC-2026-12-06-client-unknown-outcome-replay).
	// A concurrent call adopting a newer generation meanwhile does not move this
	// call's snapshot — a stale snapshot only makes the server refuse more often.
	const is_resend_call	= options._resend_generation !== undefined
	const sent_generation	= idempotency_key
		? (is_resend_call ? options._resend_generation : ledger_state.generation)
		: null
	// when this logical call was SENT (a resend keeps its first attempt's): the
	// replay handle's `created` — what the "earlier attempt at …" notice names
	const sent_at = (is_resend_call && typeof options._resend_sent_at==='number')
		? options._resend_sent_at
		: Date.now()

	// SEC-008: attach the CSRF token captured from the previous API response
	// (or `null` on the very first call). The server requires the
	// X-Dedalo-Csrf-Token header for every action that is not in its bootstrap
	// allowlist. Headers is a plain object on the merged options so we can
	// extend it in place; do not overwrite a token already set by a caller.
	// SEC-008 / SEC7-159: attach CSRF token only on same-origin requests.
	const same_origin = is_same_origin_url(url)
	if (same_origin && typeof window !== 'undefined' && window.page_globals && window.page_globals.csrf_token) {
		if (!headers['X-Dedalo-Csrf-Token']) {
			headers['X-Dedalo-Csrf-Token'] = window.page_globals.csrf_token;
		}
	}

	// cache_handler
	const cache_handler = options.cache_handler || null
	if (cache_handler?.handler==='localdb') {
		const cached_data = await self.peek_local_db_data(
			cache_handler.id,
			'data' // string table
		);
		// Only an envelope v2 hit is a hit: a body cached before the error-system
		// cut (WC-2026-08-15-error-envelope-v2) still carries the retired
		// `{result,msg}` shape and would render as "menu without context". A stale
		// or foreign value falls through to the network and is overwritten below.
		if (cached_data && cached_data.value?.ok === true) {
			return cached_data.value
		}
	}

	// Debug request
	if(SHOW_DEBUG) {
		const action		= body?.action || 'load';
		const source_model	= body?.source?.model || ''
		console.warn(`> data_manager request ${method}:`, action.toUpperCase(), source_model, debug_redacted(merged_options));
	}

	window.page_globals.request_message = null;

	// Check URL. Nothing can be sent: resolve a client failure, no network.
	if (!url || !url.length) {
		const api_error = new ApiError({
			code	: CLIENT_ERROR.NETWORK,
			message	: 'Empty or invalid API URL',
			details	: {reason: 'invalid_url'},
			source	: 'client'
		})
		console.error(api_error.message, { typeof: typeof url, value: url });
		event_manager.publish('api_error', api_error)
		return client_failure(api_error);
	}

	// Prepare body for request
	let request_body = null;
	let resend_body = null;
	if (body) {
		if (typeof body === 'string') {
			request_body = body;
		} else {
			try {
				// the stamp rides in the SERIALIZED bytes, and the caller's own body
				// object is never mutated (a caller that reuses its body for a second,
				// genuinely different operation must not inherit this key).
				request_body = JSON.stringify(
					idempotency_key
						? stamp_body(body, idempotency_key, is_resend_call ? sent_generation : null)
						: body
				);
				// the bytes of every attempt AFTER the first: the same operation,
				// fenced to the generation it was sent to (the server's fingerprint
				// excludes the generation, so a twin is still recognised)
				resend_body = (idempotency_key && typeof sent_generation==='string')
					? JSON.stringify(stamp_body(body, idempotency_key, sent_generation))
					: request_body
			} catch (json_error) {
				const api_error = new ApiError({
					code	: CLIENT_ERROR.NETWORK,
					message	: `Failed to serialize request body: ${json_error.message}`,
					details	: {reason: 'body_serialize'},
					source	: 'client',
					raw		: json_error
				})
				console.error(api_error.message, json_error);
				event_manager.publish('api_error', api_error)
				return client_failure(api_error);
			}
		}
	}

	const request_start_time = performance.now();

	// slow-server cue: one page-level STATE (request_activity.js), counted per
	// logical call across all its retries — the transparent CSRF resend below
	// INHERITS this entry (`_end_wait`) instead of restarting the clock — and
	// ended on EVERY exit (`end_wait` is idempotent). Background calls and
	// declared long operations stay out of it.
	const end_wait = options._end_wait || (
		(busy_notice===null
			? (!BACKGROUND_ACTIONS.has(body?.action) && !(timeout > LONG_WAIT_TIMEOUT_MS))
			: busy_notice===true)
			? request_activity.begin()
			: null
	)

	// exec fetch through the shared transport
	let transport_result
	try {
		transport_result = await fetch_api(
			url,
			{
				method		: method,
				mode		: mode,
				cache		: cache,
				credentials	: credentials,
				headers		: headers,
				redirect	: redirect,
				referrer	: referrer,
				body		: request_body,
				signal		: signal || undefined
			},
			{
				timeout_ms	: timeout,
				retries		: effective_retries,
				resend_body	: resend_body,
				base_delay	: base_delay,
				health_url	: self.health_url,
				on_wait		: (attempt, delay, reason) => {
					// The loop itself is silent, and so is this hook: what the user sees
					// of a wait is request_activity's elapsed-time cue, not the probe.
					if(SHOW_DEBUG) {
						console.log(reason==='busy'
							? `Busy server: deadline extended by ${delay}ms (attempt ${attempt})`
							: `Retrying in ${delay}ms (attempt ${attempt})...`);
					}
				}
			}
		)
	} finally {
		// the wait ends with the transport — unless the CSRF resend below takes it
		// over (it then ends when the resend settles)
		const resend_inherits = transport_result?.api_error?.code === 'auth.csrf_failed'
			&& !options._csrf_retried
		if (end_wait && !resend_inherits) end_wait()
	}
	const {json, api_error} = transport_result

	// SEC-008: refresh the cached CSRF token from every response so the
	// next call carries the latest one (the server may rotate it on auth
	// state changes such as login or logout). Failure envelopes carry it too.
	// THE TOKEN IS AN IDENTITY (LEAD-2): it is adopted only when the session
	// that answered is the page user's (`session_user_id`, beside the token) —
	// error_dispatch.settle_session_identity. A session replaced by a login
	// elsewhere is never carried over: not by this refresh, not by the CSRF
	// resend below. A login-door answer keeps its envelope (the login door
	// decides); any other answer from such a session is not this page's —
	// the page is latched and reloads, and the caller gets client.aborted.
	let token_refused = false
	if (same_origin && json && typeof json.csrf_token === 'string' && json.csrf_token.length > 0) {
		if (settle_session_identity(json, body)!=='adopt') {
			token_refused = true
			if (!is_login_door_body(body)) {
				if (end_wait) end_wait()
				return client_failure(page_identity_error(body))
			}
		}else{
			if (typeof window !== 'undefined' && window.page_globals) {
				window.page_globals.csrf_token = json.csrf_token;
			}
			// RCX-035: the ledger generation that answered (keyed calls only)
			if (typeof json.ledger_generation === 'string' && json.ledger_generation.length > 0) {
				ledger_state.generation = json.ledger_generation
			}
			// WC-051: the same signal, for the same reason. A response carrying a CSRF
			// token IS an authenticated response, which is exactly what refreshed the
			// server's `last_seen` — so it is the honest beat for the client's idle
			// clock (session_expiry.js). Published rather than called directly to keep
			// the data layer free of a UI dependency, and to avoid an import cycle.
			event_manager.publish('session_activity');
		}
	}
	// a refused token is never resent (below), so a csrf_failed wait the finally
	// above left for the resend ends here (end_wait is idempotent)
	if (token_refused && end_wait) end_wait()

	// SEC-008: transparent retry on CSRF rejection. This handles the bootstrap
	// race where a non-exempt action fires before the SPA has obtained a
	// token from `start` (e.g. parallel menu/read calls during page build,
	// or the post-login full page reload that resets page_globals). The
	// rejection response already carries a fresh token (captured above), so
	// we just resend the original request exactly once. The `_csrf_retried`
	// flag on options prevents infinite loops if the server still refuses.
	if (
		same_origin
		&& api_error
		&& api_error.code === 'auth.csrf_failed'
		&& !options._csrf_retried
		&& !token_refused
	) {
		console.warn('CSRF token mismatch; retrying once with fresh token.');
		// SAME key: the CSRF refusal happened at the dispatch gate, so the handler
		// never ran and the ledger holds nothing — but if the original attempt DID
		// land on another connection, the resend must be recognised as its twin.
		// The resend is the same logical call: it carries this call's wait entry,
		// and the entry ends when the resend settles, whatever path it takes.
		try {
			return await self.request({
				...options,
				_csrf_retried		: true,
				_end_wait			: end_wait,
				idempotency_key		: idempotency_key || options.idempotency_key,
				// a resend from its first attempt, fenced to THIS call's snapshot
				_resend_generation	: sent_generation,
				_resend_sent_at		: sent_at
			});
		} finally {
			if (end_wait) end_wait()
		}
	}

	if(SHOW_DEBUG) {
		console.log(`_*_Time to request: ${(performance.now() - request_start_time).toFixed(2)}ms`);
	}

	// failure
	if (api_error) {

		// envelope: the server's own FAILURE body when there is one (its named
		// failure extension keys ride on it), else synthesised. A transport-class
		// failure (client.http_status / bad_response: a non-2xx whose body is no
		// failure envelope, a 2xx without ok:true — P2-26) keeps NONE of that body:
		// a foreign answer's `data` / `msg` would otherwise read as a payload.
		const envelope = (api_error.transport !== true && json && typeof json === 'object' && !Array.isArray(json))
			? json
			: client_failure(api_error)
		envelope.ok		= false
		envelope.error	= api_error

		// THE REPLAY HANDLE (RCX-035). A stamped call that failed may have run on
		// the server (outcome_unknown: a timeout, a dropped answer, a twin refused
		// in_progress). Its ONLY lawful resend is the SAME operation under the SAME
		// key, byte-identical, so the server's ledger answers it (the original
		// answer, or its own unknown). The caller gets that resend as an opaque,
		// frozen handle (non-enumerable: never serialized, never cached) for
		// data_manager.replay — it never holds or passes a key itself.
		// A call that carried the current-password proof (RCY-160) keeps NO handle: the
		// handle holds the very bytes sent, so the password would stay on the instance
		// and travel again on a replay. Unreplayable, the user saves again — and is
		// asked again (component_common recover_save_error).
		const carries_proof = body && typeof body==='object' && Object.hasOwn(body, 'current_password')
		if (idempotency_key && typeof request_body === 'string' && !carries_proof) {
			Object.defineProperty(envelope, 'replay', {
				value : Object.freeze({
					idempotency_key	: idempotency_key,
					body			: request_body,
					// the RESOLVED values this call used (never the caller's raw
					// options: an omitted url spread back as `undefined` would
					// override the default and the replay would never leave)
					options			: Object.freeze({
						url			: url,
						timeout		: timeout,
						retries		: retries
					}),
					// the ledger this call went to: its own answer's, else the
					// snapshot taken when it was SENT (never the page's latest:
					// a concurrent call may have adopted a restarted process's
					// generation meanwhile). Null = unknown: never replayable
					// (unknown_outcome.js is_replayable)
					generation		: (json && typeof json.ledger_generation==='string' && json.ledger_generation.length > 0)
						? json.ledger_generation
						: sent_generation,
					// when the ORIGINAL call was sent — not when it failed (all its
					// attempts can take tens of seconds), nor a resend's own time
					created			: sent_at
				}),
				enumerable		: false,
				configurable	: true
			})
		}

		// the tool the request addressed — BEFORE the 'api_error' publish below, whose
		// page subscriber toasts synchronously (error_text needs it for reason_key)
		if (api_error.tool===null || api_error.tool===undefined) {
			api_error.tool = request_tool(body)
		}

		// a failure the caller declared its own (silent_error): returned, not
		// announced — no event, no toast, no console line (error_capture records each)
		if (typeof silent_error === 'function' && silent_error(api_error) === true) {
			return envelope;
		}

		// debug console message. Lock-state chatter is not worth a red line, nor is a
		// request its own caller cancelled (e.g. a search superseded by the next keystroke).
		if (body?.action !== 'update_lock_components_state' && api_error.code !== CLIENT_ERROR.ABORTED) {
			console.error(`data_manager request failed [${api_error.code}]:`, api_error, envelope);
		}

		// THE failure event: one ApiError, dispatched on its code by whoever listens
		// (page.js relogin/no-access, error_dispatch.handle_api_error).
		event_manager.publish('api_error', api_error);

		// Transport failures (network/timeout/foreign status/unreadable body) get a
		// toast HERE: no caller can act on them and the user must know the server
		// is unreachable. Envelope failures are the caller's / policy's to render.
		// (REMOVAL: once every caller awaits handle_api_error, this toast moves
		// into the '*' policy and this block goes.)
		if (api_error.transport === true && api_error.code !== CLIENT_ERROR.ABORTED) {
			if (window.page_globals.request_message !== api_error.code) {
				render_error_toast(api_error, {remove_time: 10000});
				window.page_globals.request_message = api_error.code;
				setTimeout(() => {
					window.page_globals.request_message = null;
				}, 3000);
			}
		}

		return envelope;
	}

	// notices[] (ERRORS_SPEC §3): a SUCCESS may carry non-fatal coded facts —
	// a refused child delete, a degraded external source, a login soft warning.
	// They are published once, generically; error_dispatch.handle_api_notice
	// resolves each through the SAME policy table an ApiError goes through, so a
	// tool/area can silence or re-route its own domain with register_error_policy.
	// Callers that want to render a notice next to their own widget read
	// `api_response.notices` themselves — this event is the page-level default.
	if (notices !== 'caller' && json && Array.isArray(json.notices) && json.notices.length > 0) {
		event_manager.publish('api_notices', {notices: json.notices, api_response: json});
	}

	// cache_handler. Only cache successful envelope v2 bodies
	if (cache_handler?.handler==='localdb' && json?.ok === true) {
		dd_request_idle_callback(
			() => {
				self.set_local_db_data(
					{
						id		: cache_handler.id,
						value	: json
					},
					'data' // string table
				);
			}
		);
	}

	return json
}//end execute_request



/**
* RENDER_MSG_TO_INSPECTOR
* Publishes a user-visible notification via the `event_manager` 'notification' channel.
* The inspector UI subscribes to this event and renders a temporary banner.
* Generic page notice helper (the slow-server cue is request_activity, not
* a notification); ApiErrors go through
* `render_api_error.render_error_toast` instead.
* @param {string} msg - Human-readable notification text
* @param {string} type - Severity level: `'error'`, `'warning'`, or `'info'`
* @param {number|null} remove_time - Auto-dismiss delay in ms; pass `null` for sticky notifications
* @returns {void}
*/
export const render_msg_to_inspector = (msg, type, remove_time) => {

	event_manager.publish('notification', {
		msg			: msg,
		type		: type,
		remove_time	: remove_time
	})
}//end render_msg_to_inspector



/**
* REQUEST_STREAM
* Opens a Server-Sent Events (SSE) streaming connection to the API.
* Unlike `data_manager.request`, this method does not parse JSON — it resolves
* with the raw `ReadableStream` from `response.body`, which must then be consumed
* by `data_manager.read_stream`.
*
* The body is force-patched with `is_stream: true` before serialization, signalling
* to the PHP endpoint that it should switch to `Content-Type: text/event-stream`
* and flush chunks incrementally.
*
* Also carries the CSRF token (SEC-008) in the `X-Dedalo-Csrf-Token` header.
*
* @see https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/ReadableStream
* @param {Object} options - Request configuration (same shape as `data_manager.request`)
* @param {Object} options.body - Request payload; `is_stream` is appended automatically
* @param {string} [options.url] - Override the default API URL
* @param {string} [options.method='POST'] - HTTP method
* @param {Object} [options.headers] - HTTP headers; `Accept: text/event-stream` set by default
* @param {AbortSignal} [options.signal] - Aborts the fetch itself. `reader.cancel()`
*   cannot: a fetch still awaiting response headers has no reader yet, so a caller
*   that gives up during connect had no way to release the request without this.
* @returns {Promise<ReadableStream>} Resolved with the raw `response.body` stream
* @throws {ApiError} Rejects with `client.aborted` (never sent) while the page
*   identity is revoked; with an ApiError on network failure (`client.*`,
*   see normalize_transport_error) or on a non-2xx answer (the server's envelope
*   error when the body is one — e.g. `auth.not_logged` — else `client.http_status`)
*/
data_manager.request_stream = async function(options) {

	const self = this

	// the page-identity latch, as in `request`
	if (refused_by_page_identity(options?.body)) {
		throw page_identity_error(options?.body)
	}

	// short vars
	const url			= options.url || self.url
	const method		= options.method || 'POST' // *GET, POST, PUT, DELETE, etc.
	const cache			= options.cache || 'no-cache' // *default, no-cache, reload, force-cache, only-if-cached
	const mode			= options.mode || self.mode // no-cors, cors, *same-origin
	const credentials	= options.credentials || self.credentials // include, *same-origin, omit . Default Dédalo: 'same-origin' (use 'include' for cross origin API)
	const headers		= options.headers || {
		'Content-Type'		: 'application/json',
		'Accept'			: 'text/event-stream',
		'Content-Encoding'	: 'none',
	}
	const redirect		= options.redirect || 'follow' // manual, *follow, error
	const referrer		= options.referrer || 'no-referrer' // no-referrer, *client
	const body			= options.body // body data type must match "Content-Type" header
	// always force the request as a stream
	body.is_stream = true

	// SEC-008 / SEC7-159: SSE stream must carry the per-session CSRF token only on same-origin URLs.
	if (is_same_origin_url(url) && typeof window !== 'undefined' && window.page_globals && window.page_globals.csrf_token) {
		if (!headers['X-Dedalo-Csrf-Token']) {
			headers['X-Dedalo-Csrf-Token'] = window.page_globals.csrf_token
		}
	}

	return new Promise(function(resolve, reject){

		fetch(
			url,
			{
				method		: method,
				mode		: mode,
				cache		: cache,
				credentials	: credentials,
				headers		: headers,
				redirect	: redirect,
				referrer	: referrer,
				body		: JSON.stringify(body),
				signal		: options.signal
			}
		)
		.then(response => {

			// (!) A non-2xx here is NOT a stream. Before this check the JSON error
			// body of a 401/500 was handed straight to read_stream, which found no
			// "data:\n…\n\n" framing, never fired on_read, and then ended cleanly —
			// so a hard failure was indistinguishable from a stream that had simply
			// finished, and the caller silently showed nothing.
			// The body is read (once) so the server's envelope error — its CODE —
			// is what the caller gets (`auth.not_logged` mid-job triggers relogin);
			// a non-envelope answer becomes `client.http_status`.
			if (!response.ok) {
				response.text()
					.then((text) => JSON_parse_safely(text))
					.catch(() => null)
					.then((json) => {
						const api_error = normalize_api_error(response, json)
							|| new ApiError({code: CLIENT_ERROR.HTTP_STATUS, status: response.status, details: {status: response.status, status_text: response.statusText}, source: 'transport'})
						if (api_error.code==='request.too_many_streams' && body.options?.snapshot!==true) {
							// this user already follows as many jobs as the server allows: same frames, asked for
							resolve(create_snapshot_stream(self, options))
							return
						}
						console.error('request_stream failed:', api_error.code, api_error);
						event_manager.publish('api_error', api_error)
						reject(api_error)
					})
				return
			}

			// Get the readable stream from the response body
			const stream = response.body;

			// (!) A 2xx WITHOUT a body is not a stream either. Resolving `null`
			// broke this method's own contract (a ReadableStream) and left every
			// caller to notice — update_process_status did not, and its caller
			// waited forever. Rejected as the coded failure it is.
			if (!stream) {
				const api_error = new ApiError({code: CLIENT_ERROR.BAD_RESPONSE, status: response.status, details: {status: response.status, reason: 'no_body'}, source: 'stream'})
				console.error('request_stream failed:', api_error.code, api_error);
				event_manager.publish('api_error', api_error)
				reject(api_error)
				return
			}

			resolve(stream)
		})
		.catch(error => {
			// (!) REJECT, do not just log. This used to `console.error` and return,
			// leaving the promise permanently PENDING — so `await request_stream(…)`
			// on a network failure never resumed and the caller hung forever with no
			// error path to run. Logging preserved: the console line was the only
			// diagnostic callers had. Rejects with an ApiError (`client.aborted`
			// when the caller's own signal fired — silent by policy).
			const api_error = normalize_transport_error(error, {caller_aborted: !!options.signal?.aborted})
			console.error('request_stream failed:', api_error.code, error);
			if (api_error.code !== CLIENT_ERROR.ABORTED) {
				event_manager.publish('api_error', api_error)
			}
			reject(api_error)
		});
	})
}//end request_stream



// how often a refused job stream asks for the state of its job (ms)
const SNAPSHOT_RATE_MS = 3000



/**
* CREATE_SNAPSHOT_STREAM
* The stand-in for a job progress stream the server refused because this user holds
* the maximum already (`request.too_many_streams`, src/core/api/stream_slots.ts). It
* asks the same action with `options.snapshot` — one frame, no connection held — every
* SNAPSHOT_RATE_MS and passes the frames on, until the frame that says the job ended.
* The caller reads and cancels it as any other stream. A snapshot that fails errors it.
* @param {Object} manager - data_manager
* @param {Object} options - the refused request_stream options (`snapshot_rate_ms`: test seam)
* @returns {ReadableStream}
*/
const create_snapshot_stream = function(manager, options) {

	const controller	= new AbortController()
	const signal		= options.signal
		? AbortSignal.any([options.signal, controller.signal])
		: controller.signal
	const rate			= options.snapshot_rate_ms ?? SNAPSHOT_RATE_MS
	const encoder		= new TextEncoder()
	let first			= true

	return new ReadableStream({
		async pull(sink) {
			if (!first) {
				await new Promise(resolve => setTimeout(resolve, rate))
			}
			first = false
			if (controller.signal.aborted) {
				return
			}
			const stream = await manager.request_stream({
				...options,
				signal	: signal,
				body	: {
					...options.body,
					options : {...options.body.options, snapshot : true}
				}
			})
			const text		= await new Response(stream).text()
			const parser	= create_sse_frame_parser()
			const frames	= [...parser.push(text), ...parser.flush()]
			const last		= JSON_parse_safely(frames[frames.length-1])
			if (controller.signal.aborted) {
				return
			}
			sink.enqueue(encoder.encode(text))
			if (last?.is_running!==true) {
				sink.close()
			}
		},
		cancel() {
			controller.abort()
		}
	})
}//end create_snapshot_stream



/**
* REQUEST_FETCH_STREAM
* Generic fetch stream request using the `ReadableStream` API.
* Intended for NDJSON or other binary/line-delimited streams, as opposed to
* `request_stream` which is SSE-specific (`Content-Type: text/event-stream`).
* Primarily used by `tool_export` to stream rows row-by-row without the overhead
* of `EventSource`.
*
* Unlike `request_stream`, this method does NOT set `is_stream` on the body; the
* caller is responsible for signalling the desired transfer mode in the body payload.
* Throws immediately on a non-2xx response instead of wrapping in a Promise.
*
* Also carries the CSRF token (SEC-008) via `X-Dedalo-Csrf-Token`.
*
* @param {Object} options - Request configuration
* @param {string} [options.url] - Override the default API URL
* @param {string} [options.method='POST'] - HTTP method
* @param {Object} [options.headers] - HTTP headers; defaults to `application/x-ndjson` Accept
* @param {Object} options.body - Request payload (will be JSON-stringified)
* @returns {Promise<ReadableStream>} Raw `response.body` stream for NDJSON consumption
* @throws {ApiError} `client.aborted` (never sent) while the page identity is
*   revoked; on network failure (`client.*`) or a non-2xx answer (the
*   envelope's error code when the body is an envelope, else `client.http_status`)
*/
data_manager.request_fetch_stream = async function(options) {

	const self = this

	// the page-identity latch, as in `request`
	if (refused_by_page_identity(options?.body)) {
		throw page_identity_error(options?.body)
	}

	const url			= options.url || self.url
	const method		= options.method || 'POST'
	const headers		= options.headers || {
		'Content-Type'	: 'application/json',
		'Accept'		: 'application/x-ndjson, application/json'
	}
	const body			= options.body

	// SEC-008: streaming fetch must also carry the per-session CSRF token.
	// Mirror the logic in data_manager.request: take the cached token from
	// page_globals (refreshed on every API response) and inject the
	// X-Dedalo-Csrf-Token header unless the caller already set it.
	// SEC-008 / SEC7-159: streaming fetch must carry CSRF token only on same-origin URLs.
	if (is_same_origin_url(url) && typeof window !== 'undefined' && window.page_globals && window.page_globals.csrf_token) {
		if (!headers['X-Dedalo-Csrf-Token']) {
			headers['X-Dedalo-Csrf-Token'] = window.page_globals.csrf_token
		}
	}

	let response
	try {
		response = await fetch(url, {
			method	: method,
			headers	: headers,
			body	: JSON.stringify(body),
			signal	: options.signal
		});
	} catch (error) {
		const api_error = normalize_transport_error(error, {caller_aborted: !!options.signal?.aborted})
		if (api_error.code !== CLIENT_ERROR.ABORTED) {
			event_manager.publish('api_error', api_error)
		}
		throw api_error
	}

	if (!response.ok) {
		// read the body once: an envelope names the failure, anything else is a foreign status
		const json = JSON_parse_safely(await response.text().catch(() => ''))
		const api_error = normalize_api_error(response, json)
			|| new ApiError({code: CLIENT_ERROR.HTTP_STATUS, status: response.status, details: {status: response.status, status_text: response.statusText}, source: 'transport'})
		event_manager.publish('api_error', api_error)
		throw api_error
	}

	return response.body;
}//end request_fetch_stream



/**
* CREATE_SSE_FRAME_PARSER
* An incremental parser for the engine's SSE framing: `data:\n<json><pad>\n\n`
* (job_stream.ts / diffusion/jobs/sse.ts / process_status.ts). Feed it the raw
* byte chunks in order; it answers the payload string of every frame each chunk
* COMPLETES, whatever the chunk boundaries (RCX-166):
*  - one TextDecoder per stream, `stream:true`: a multibyte character split
*    across two reads is decoded whole, never as U+FFFD;
*  - frames are cut at '\n\n' over a buffer that carries the remainder, so a
*    separator split across reads, a frame split anywhere, or several frames
*    in one read all come out as the same frames;
*  - the payload is the frame minus its leading 'data:' line marker, with the
*    right padding trimmed; empty frames are skipped.
* `flush()` at the end of the stream returns the last frame when the server
* closed without its final '\n\n'. Pure (no DOM, no network).
* @returns {{push: function((Uint8Array|string)): Array<string>, flush: function(): Array<string>}}
*/
export const create_sse_frame_parser = function() {

	const decoder	= new TextDecoder()
	let buffer		= ''

	const payload_of = (frame) => {
		// SSE comment lines (':' first — the diffusion status stream's ':\n'
		// heartbeat carries no separator of its own, so it rides at the head of
		// the next frame) are not payload: drop them, line by line. A frame
		// made only of comments yields nothing.
		let text = frame
			.split('\n')
			.filter(line => !line.startsWith(':'))
			.join('\n')
		if (text.startsWith('data:')) {
			text = text.slice(5)
			if (text.startsWith('\n')) {
				text = text.slice(1)
			} else if (text.startsWith(' ')) {
				text = text.slice(1)
			}
		}
		return text.trim()
	}

	const take_frames = () => {
		const out = []
		let index = buffer.indexOf('\n\n')
		while (index !== -1) {
			const payload = payload_of(buffer.slice(0, index))
			buffer = buffer.slice(index + 2)
			if (payload !== '') {
				out.push(payload)
			}
			index = buffer.indexOf('\n\n')
		}
		return out
	}

	return {
		push(chunk) {
			buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, {stream: true})
			return take_frames()
		},
		flush() {
			buffer += decoder.decode()
			const out = take_frames()
			const payload = payload_of(buffer)
			buffer = ''
			if (payload !== '') {
				out.push(payload)
			}
			return out
		}
	}
}//end create_sse_frame_parser



/**
* READ_STREAM
* Reads an SSE `ReadableStream` chunk-by-chunk and dispatches parsed SSE messages
* to caller-supplied callbacks.
*
* Framing: frames are cut by `create_sse_frame_parser` — one streaming
* TextDecoder and a buffer cut at every '\n\n', so a frame split across reads,
* a separator split across reads and several frames in one read all yield the
* same frames, each delivered once, in order (RCX-166). A frame still buffered
* when the stream ends is flushed before on_done.
* - JSON parsing uses `JSON_parse_safely` to avoid breaking the read loop on
*   malformed messages; invalid JSON yields a synthetic frame carrying
*   `error` = ApiError `client.bad_response` (source 'stream') — consumers
*   read it with `normalize_stream_error(frame)`, which also understands the
*   server's own end-of-run error frames (v2 `frame.error.code`).
*
* The reader is pushed into `page_globals.stream_readers` so that navigation away
* from the page can abort all in-flight readers. That registry is the LAST resort,
* not the lifecycle: a consumer that stops caring before the page unloads must
* release its own reader with `release_stream_reader` — an SSE stream held open by
* a dead consumer still occupies one of the browser's six per-origin HTTP/1.1
* connections, and six of them starve the whole origin (`/health` included).
*
* (!) This function now releases the reader ITSELF when the stream ends — on
* completion and on a read failure alike. It previously did neither, so the
* registry grew unboundedly and a failed read left both the entry and the
* connection behind.
*
* @see https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/getReader
* @param {ReadableStream} stream - Body stream obtained from `response.body`
* @param {Function} on_read - Called for each complete SSE message: `on_read(sse_response, reader)`
* @param {Function} on_done - Called EXACTLY ONCE when the stream ends, whatever
*   the reason: `on_done(true)` on normal completion, `on_done(false)` on an
*   abnormal end — a read failure OR a throw out of the consumer's own
*   `on_read`. The reader is released (cancelled and spliced out of
*   `page_globals.stream_readers`) before it fires, on both paths. A throw out
*   of `on_done` itself is reported as a consumer bug and never re-enters it.
* @returns {ReadableStreamDefaultReader} the reader driving this stream, so the
*   caller can release it (see `release_stream_reader`). Returned rather than only
*   handed to `on_read`: a consumer that must cancel BEFORE the first frame arrives
*   had no other way to reach it.
*/
data_manager.read_stream = function(stream, on_read, on_done) {

	// Get the reader from the stream
	const reader = stream.getReader();

	// register reader (allow stop on page navigation)
	page_globals.stream_readers.push(reader)

	// THE single terminal path. `on_done` must fire exactly once however the
	// stream ends, and the `.catch` below sits on the SAME promise chain as the
	// success handler — so without this guard a consumer whose own on_done()
	// threw would land in that catch and be called a SECOND time, with a
	// console line blaming a transport failure that never happened.
	let ended = false
	const end_stream = (ok, reason, error) => {
		if (ended===true) {
			// we already ended: this is the consumer's own callback throwing back
			// through our chain, not a stream failure. Report it as what it is.
			console.error('[data_manager] read_stream: the consumer on_done/on_read handler threw', error);
			return
		}
		ended = true
		// release BEFORE on_done, so a consumer that starts another stream from
		// its completion handler sees a clean registry
		release_stream_reader(reader, reason)
		on_done(ok)
	}

	// exec previous callback
	on_read({
		data : {
			msg : 'Preparing data...'
		},
		is_running	: true
	}, reader)

	// THE INCREMENTAL SSE PARSER (RCX-166). Frames are `data:\n<json><pad>\n\n`
	// (src/core/api/job_stream.ts encodeSseChunk) and a frame of 16 KiB spans
	// several network reads, so chunk boundaries fall ANYWHERE — inside the
	// separator, inside 'data:', inside a multibyte character. The previous
	// heuristic judged each chunk alone and merged two frames (or never closed
	// the last one) when a boundary split '\n\n': a FINISHED job's terminal
	// frame was reported as an invalid-JSON failure, its return value lost.
	const parser = create_sse_frame_parser()

	// deliver one frame payload: parsed JSON, or the coded invalid-JSON frame
	const deliver = (data_string) => {
		const sse_response = JSON_parse_safely(data_string) || (() => {
			const api_error = new ApiError({
				code	: CLIENT_ERROR.BAD_RESPONSE,
				message	: 'Invalid JSON stream message',
				details	: {reason: 'invalid_json'},
				source	: 'stream',
				raw		: data_string
			})
			return {
				data : {
					msg : 'JSON invalid SSE message'
				},
				is_running	: true,
				error		: api_error,
				total_time	: '0 sec',
				data_string	: data_string
			}
		})()
		if(sse_response){
			// exec callback function on_read
			on_read(sse_response, reader)
		}
	}

	// Define a function to read each chunk
	const readChunk = () => {
		// Read a chunk from the reader

		reader.read()
			.then(({
				value,
				done
			}) => {

				// Check if the stream is done
				if (done) {
					// a complete frame still buffered (a final '\n\n' the server
					// never sent, or the decoder's held bytes) is delivered, not lost
					for (const data_string of parser.flush()) {
						deliver(data_string)
					}
					// Log a message
					console.log('Stream finished', done, value);
					// (!) RELEASE. A finished stream still left this reader in the shared
					// page_globals.stream_readers registry, which nothing else ever prunes —
					// so the array grew by one entry per stream for the life of the page.
					// Released BEFORE on_done so a consumer that starts another stream from
					// its completion handler sees a clean registry. Double release is safe:
					// release_stream_reader splices by identity and ignores an unknown reader.
					end_stream(true, 'stream finished')
					// Return from the function
					return;
				}

				// every COMPLETE frame this chunk closes, in order
				for (const data_string of parser.push(value)) {
					deliver(data_string)
				}

				// Read the next chunk
				readChunk();
			})
			.catch(error => {
				// (!) A read failure ENDS the stream, so the consumer must be told. This
				// used to only log: on_done never fired, so a consumer waiting on it
				// waited forever — job_follow calls finish() from on_done, so a dropped
				// connection mid-job left the caller with no outcome and no error,
				// indistinguishable from a job still running. The reader also stayed in
				// the registry, holding one of the browser's six per-origin HTTP/1.1
				// connections against a stream that is over.
				// Degraded behaviour: on_done(false) — the same completion signal, with
				// `false` naming it an abnormal end (both consumers today ignore the
				// argument, so this only adds information).
				// Reached by a read() rejection (dropped connection) AND by a throw from
				// the consumer's own on_read — both end the stream, so both end here.
				// end_stream tells them apart: if the stream had already ended it
				// reports a consumer-handler bug instead of a transport failure.
				if (ended===false) {
					console.error('[data_manager] read_stream ended abnormally', error);
				}
				end_stream(false, 'read failed', error)
			});
	};
	// Start reading the first chunk
	readChunk();


	return reader
}//end read_stream



/**
* RELEASE_STREAM_READER
* Cancel one SSE reader and drop it from the shared `page_globals.stream_readers`
* registry. THE teardown for any consumer that stops following a stream before the
* page unloads.
*
* WHY IT MATTERS. Cancelling the reader is what closes the underlying HTTP
* connection. A browser allows six per origin over HTTP/1.1, so six abandoned
* streams — six panels opened over a long transcode, say — queue every subsequent
* request on the page FOREVER, `/health` included. That starves the very probe
* `_fetch_with_retry_and_timeout` uses to tell a busy server from a dead one, so
* the UI reports timeouts against a server that is answering perfectly.
*
* (!) Splices the entry by IDENTITY. The registry is shared with make_backup,
* unit_test, the move_* widgets, tool_diffusion and job_follow — a `length = 0`
* here would silently orphan every other consumer's reader.
*
* @param {ReadableStreamDefaultReader|null} reader
* @param {string} [reason='consumer released'] - passed to reader.cancel()
* @returns {boolean} true when a reader was actually released
*/
export const release_stream_reader = function(reader, reason='consumer released') {

	if (!reader) {
		return false
	}

	try {
		// (!) `cancel()` on an ERRORED stream returns a promise REJECTED with the
		// stored error — the try/catch only guards a SYNCHRONOUS throw, so without
		// handling the returned promise every dropped connection logged an
		// "Uncaught (in promise)" on top of its real error (twice, when the
		// consumer released as well). Nothing to do with it: we are abandoning
		// this stream and the caller already has the failure.
		const cancelled = reader.cancel(reason)
		if (cancelled && typeof cancelled.catch==='function') {
			cancelled.catch(() => {})
		}
	} catch (error) {
		if (SHOW_DEBUG===true) {
			console.warn('release_stream_reader: cancel failed', error)
		}
	}

	const registry = (typeof page_globals!=='undefined' && Array.isArray(page_globals.stream_readers))
		? page_globals.stream_readers
		: null
	if (registry) {
		const at = registry.indexOf(reader)
		if (at !== -1) {
			registry.splice(at, 1)
		}
	}

	return true
}//end release_stream_reader



/**
* GET_ELEMENT_CONTEXT
* Fetches the full server-side context object for an element identified by a
* minimal source descriptor. The server resolves the model class, ontology
* relationships, and data-layer metadata from the given `tipo` / `section_tipo`.
*
* Typical source shape:
* ```js
* {
*   model        : 'component_input_text',
*   tipo         : 'test159',
*   section_tipo : 'test65',
*   section_id   : null,
*   mode         : 'search'
* }
* ```
*
* Always sends `prevent_lock: true` to avoid acquiring a section lock just for
* a context lookup.
*
* @param {Object} source - Minimal element locator descriptor
* @param {string} source.tipo - Ontology tipo of the element
* @param {string} [source.section_tipo] - Ontology tipo of the parent section
* @param {string|null} [source.section_id] - Record ID (null for non-record contexts)
* @param {string} [source.mode] - Rendering mode (`'edit'`, `'search'`, `'list'`, …)
* @param {string} [source.model] - Component model class name (optional; server resolves if omitted)
* @returns {Promise<Object>} Full API response containing the resolved context
*/
data_manager.get_element_context = async function(source) {

	// api request
	const api_response = await this.request({
		body : {
			action			: 'get_element_context',
			prevent_lock	: true,
			source			: source
		}
	})


	return api_response
}//end get_element_context



/**
* RESOLVE_MODEL
* Resolves the PHP component model class name for a given ontology `tipo`.
* Fetches a lightweight `simple` context from the server (skips data resolution)
* and caches the result in `page_globals.models` keyed by `tipo` to avoid
* repeated API calls within the same page session.
*
* Used by `ts_object.js` to determine which JS/PHP component class to load
* when only the `tipo` is known at construction time.
*
* @param {string} tipo - Ontology tipo of the element (e.g. `'dd345'`)
* @param {string} section_tipo - Ontology tipo of the parent section
* @returns {Promise<string|null>} Model class name (e.g. `'component_input_text'`) or `null` if unresolvable
*/
data_manager.resolve_model = async function(tipo, section_tipo) {

	// cache from page_globals
		const cache_key = tipo
		page_globals.models = page_globals.models || {}
		if (page_globals.models[cache_key]) {
			return page_globals.models[cache_key]
		}

	// api request
		const api_response = await this.request({
			body : {
				action			: 'get_element_context',
				prevent_lock	: true,
				simple			: true, // force simple context here
				source			: {
					tipo			: tipo,
					section_tipo	: section_tipo
				}
			}
		})

	// model from context simple response (THE payload accessor)
		const model = response_data(api_response)?.model || null

	// store in cache
		page_globals.models[cache_key] = model


	return model
}//end resolve_model



/**
* GET_PAGE_ELEMENT
* Fetches a fully rendered page element from the server, including all context,
* data, and child components needed to mount it in the browser.
* The server action `get_page_element` accepts the following PHP-side properties
* (all optional, resolved from ontology when omitted):
*
* ```
* $tipo           = $options->tipo         ?? null;
* $model          = $options->model        ?? ontology_node::get_model_by_tipo($tipo, true);
* $lang           = $options->lang         ?? DEDALO_DATA_LANG;
* $mode           = $options->mode         ?? 'list';
* $section_id     = $options->section_id   ?? null;
* $component_tipo = $options->component_tipo ?? null;
* ```
*
* @param {Object} options - PHP-side options forwarded verbatim as the `options` body property
* @param {string} [options.tipo] - Ontology tipo of the page element
* @param {string} [options.model] - PHP model class name (resolved server-side when omitted)
* @param {string} [options.lang] - Language code (server default when omitted)
* @param {string} [options.mode='list'] - Rendering mode
* @param {string|null} [options.section_id] - Record ID
* @param {string} [options.component_tipo] - Specific component tipo within the element
* @returns {Promise<Object>} Full API response with the rendered page element
*/
data_manager.get_page_element = async function(options) {

	// api request
		const api_response = await data_manager.request({
			body : {
				action	: 'get_page_element',
				options	: options
			}
		})


	return api_response
}//end get_page_element



/**
* @var {Promise<IDBDatabase|false>|null} local_db_promise
* THE single open connection to the 'dedalo' IndexedDB, memoized as the Promise
* that opens it.
*
* (!) WHY A SINGLETON. Every `*_local_db*` helper below used to call
* `get_local_db()`, and `get_local_db()` used to call `indexedDB.open()` — so a
* page opened one connection PER read and PER write, none of them ever closed
* (there is no `db.close()` on any of those paths, because the helpers never
* owned the handle long enough to close it). Two costs: the open/version-check
* round trip was paid on every cache lookup, and the accumulated connections
* pinned the database open, so any future `deleteDatabase` could only ever fire
* `onblocked` while the tab lived.
*
* The memo holds the PROMISE, not the handle, so concurrent first callers share
* one open() instead of racing several. It is dropped again whenever the
* connection stops being usable (see the `close` / `versionchange` wiring in
* `get_local_db`), so the next caller transparently reopens.
*/
let local_db_promise = null

/**
* @const {number} LOCAL_DB_TIMEOUT_MS
* Max wait for an IndexedDB open or read. The local db is a UI-state cache: a
* stalled one must degrade to "no cache", never block the caller.
*/
const LOCAL_DB_TIMEOUT_MS = 3000



/**
* CLOSE_LOCAL_DB
* Close the memoized connection and forget it, so the next `get_local_db()`
* opens a fresh one.
*
* Required before `indexedDB.deleteDatabase()`: an open connection blocks the
* delete (the request fires `onblocked` and never completes while this tab holds
* the database). Safe to call when nothing is open.
*
* @returns {Promise<void>}
*/
const close_local_db = async function() {

	const pending = local_db_promise
	if (!pending) {
		return
	}

	// stop handing this connection out BEFORE awaiting, so a caller arriving
	// during the await opens a fresh one instead of adopting the closing handle
	local_db_promise = null

	try {
		const db = await pending
		if (db && typeof db.close==='function') {
			db.close()
		}
	} catch (error) {
		// an open that never succeeded has nothing to close
		if (SHOW_DEBUG===true) {
			console.warn('[close_local_db] ignored failed open', error);
		}
	}
}//end close_local_db



/**
* GET_LOCAL_DB
* Returns THE shared connection to the browser's IndexedDB `'dedalo'` database
* at schema version 11, opening (and if necessary upgrading) it on first call.
*
* (!) Memoized — see `local_db_promise` above. One connection serves every store
* and every helper for the life of the page; callers must NOT close the handle
* they receive (use `close_local_db`, which also clears the memo). Concurrent
* first callers share a single `open()`.
*
* Object stores managed:
* - `rqo`        — cached request/query objects
* - `context`    — component/section context cache
* - `status`     — UI state (e.g. section_group collapsed/expanded)
* - `data`       — generic transient data (e.g. menu datum resolution)
* - `ontology`   — ontology node cache
* - `pagination` — pagination state (replaced the now-deleted `sqo` store)
*
* The `onupgradeneeded` handler is idempotent: it only creates stores that do not
* already exist, and deletes the legacy `sqo` store if still present.
*
* Resolves with `false` if IndexedDB is unavailable, blocked by another tab
* holding an older version open, or the open otherwise fails — and a failed open
* is never memoized, so the next call retries. Callers must guard against a
* falsy result before proceeding.
*
* (!) `false` on `blocked` means WE gave up, not that the request ended: the
* browser keeps the open pending and may still complete it later. That late
* connection is closed on arrival (see the `settled` flag) so it cannot linger
* as an unreferenced handle blocking future upgrades.
*
* @returns {Promise<IDBDatabase|false>} Shared database instance, or `false` on failure
*/
data_manager.get_local_db = async function() {

	// memoized connection. One open per page (per invalidation), shared by every
	// store and every helper. Concurrent first callers await the SAME open().
		if (local_db_promise) {
			return local_db_promise
		}

	// db storage
		// In the following line, you should include the prefixes of implementations you want to test.
		const current_indexedDB = window.indexedDB || window.mozIndexedDB || window.webkitIndexedDB || window.msIndexedDB;

	// invalid local db case
		if (!current_indexedDB) {
			console.error("[get_local_db] Your browser doesn't support a stable version of IndexedDB. Such and such feature will not be available.");
			return false
		}

	const opening = new Promise(function(resolve, reject){

		// (!) `blocked` does NOT end the request: per spec the open stays PENDING
		// and still fires `success` once the blocking connection goes away. We give
		// up on `blocked` (below) so callers are not stranded, which means a real
		// IDBDatabase can still arrive afterwards — with nobody holding it and no
		// invalidation wired. That orphan would block every future upgrade/delete
		// for the life of the page: precisely the leak this whole singleton exists
		// to remove. This flag lets `success` recognise that case and close it.
			let settled = false

		// stall case. Safari can leave an open() that never fires any event; memoized,
		// it would hang every later caller (an area build, so every search) until reload.
			const stall_timer = setTimeout(function(){
				if (settled===false) {
					console.error('[get_local_db] open stalled: giving up, running without cache');
					settled = true
					reject(false)
				}
			}, LOCAL_DB_TIMEOUT_MS)

		// open db. Let us open our database (name, version)
			const db_request = current_indexedDB.open('dedalo', 11);

		// error case
			db_request.onerror = function(event) {
				if(SHOW_DEBUG){
					console.error("[get_local_db] error:", event.target);
				}else{
					console.error("[get_local_db] It's not possible get_local_db, IndexedDB is blocked, Dédalo will run slowly without cache.");
				}

				settled = true
				clearTimeout(stall_timer)
				reject(false)
			};

		// blocked case. Another tab holds an older version open and is refusing the
		// upgrade. Without this the request never settles and every awaiting caller
		// hangs forever on a Promise that is now memoized for the whole page.
			db_request.onblocked = function(event) {
				console.error("[get_local_db] Upgrade blocked by another open tab. Close the other Dédalo tabs and reload.", event.target);
				settled = true
				clearTimeout(stall_timer)
				reject(false)
			};

		// success case
			db_request.onsuccess = function(event) {

				const db = event.target.result;

				// late arrival after we already gave up (see `settled` above). The
				// promise is spoken for, so this connection is unreachable — close it
				// here or it pins the database open forever.
				if (settled===true) {
					console.log("[get_local_db] open completed after it was abandoned: closing the orphan connection");
					try {
						db.close()
					} catch (error) {
						console.warn("[get_local_db] could not close the orphan connection", error);
					}
					return
				}

				settled = true
				clearTimeout(stall_timer)
				resolve(db)
			};

		// onupgradeneeded event
			db_request.onupgradeneeded = function(event) {

				console.log("[get_local_db] onupgradeneeded:", event.target);

				const db = event.target.result;
				console.log(`[get_local_db] Upgrading indexedDB 'dedalo' to version ${db.version}`);

				// objectStore

				// rqo
					db.objectStoreNames.contains('rqo') || db.createObjectStore('rqo', { keyPath:'id' });
				// context
					db.objectStoreNames.contains('context') || db.createObjectStore('context', { keyPath:'id' });
				// status
				// Used to store elements status like section_group collapse display
					db.objectStoreNames.contains('status') || db.createObjectStore('status', { keyPath:'id' });
				// data
				// Used to store temp data like menu datum resolution
					db.objectStoreNames.contains('data') || db.createObjectStore('data', { keyPath:'id' });
				// ontology
					db.objectStoreNames.contains('ontology') || db.createObjectStore('ontology', { keyPath:'id' });
				// sqo. No longer used (replaced by 'pagination')
					if (db.objectStoreNames.contains('sqo')) {
						db.deleteObjectStore("sqo");
						console.log(`[get_local_db] Deleting ObjectStore (table) sqo`);
					}
				// pagination
					db.objectStoreNames.contains('pagination') || db.createObjectStore('pagination', { keyPath:'id' });
			};
	})
	.then(db => {

		// invalidation. The memo must not outlive the usability of the handle it
		// holds, or every later caller gets a dead connection and all IndexedDB
		// silently stops working for the rest of the page's life.
			db.onclose = function() {
				// fired when the connection is closed abnormally (storage evicted,
				// user cleared site data)
				if (local_db_promise===opening) {
					local_db_promise = null
				}
			}
			db.onversionchange = function() {
				// ANOTHER tab is upgrading or deleting the database. Holding this
				// connection open blocks it, so step aside immediately.
				console.log("[get_local_db] versionchange from another tab: closing this connection");
				db.close()
				if (local_db_promise===opening) {
					local_db_promise = null
				}
			}

		return db
	})
	.catch(err => {
		// a failed open must NOT be memoized, or the page never retries
		if (local_db_promise===opening) {
			local_db_promise = null
		}
		console.error(err)
		return false
	});

	local_db_promise = opening


	return opening
}//end local_db



/**
* LOCAL_DB_TRANSACTION
* Open a transaction on the shared connection, reopening it ONCE when the handle
* is dead.
*
* (!) A memoized handle can die without the `close` event that drops the memo:
* Safari tears down the IndexedDB server connection of a backgrounded tab, and
* `db.transaction()` then throws InvalidStateError on every call for the rest of
* the page's life — which killed whatever awaited it (an area build, so every
* later search) until a reload. A second failure is the caller's to handle.
*
* `abort` rejects too: a transaction aborted by the browser (connection lost
* mid-flight) fires neither request handler, and the awaiting caller would hang.
*
* @param {string} table - object store name
* @param {string} mode - 'readonly' | 'readwrite'
* @param {Function} reject - the caller Promise's reject
* @returns {Promise<IDBTransaction|false>} false when IndexedDB is unavailable
*/
const local_db_transaction = async function(table, mode, reject) {

	let db = await data_manager.get_local_db()
	if (!db) {
		return false
	}

	let transaction
	try {
		transaction = db.transaction(table, mode)
	} catch (error) {
		console.warn('[local_db_transaction] dead connection, reopening:', error?.message);
		await close_local_db()
		db = await data_manager.get_local_db()
		if (!db) {
			return false
		}
		transaction = db.transaction(table, mode)
	}

	transaction.onerror = transaction.onabort = function(event) {
		console.error(`[local_db_transaction] ${event.type} on '${table}':`, event.target?.error);
		reject(event.target?.error || false)
	}

	return transaction
}//end local_db_transaction



/**
* SET_LOCAL_DB_DATA
* Writes (upserts) a record into the specified IndexedDB object store using
* `IDBObjectStore.put()`. The record must have an `id` property matching the
* store's `keyPath`.
*
* Available tables / stores:
* - `'status'`   — UI element state (collapsed, expanded, …)
* - `'rqo'`      — request/query object cache
* - `'ontology'` — ontology node cache
* - `'data'`     — generic transient data (e.g. menu datum resolution)
* - `'context'`  — component/section context cache
* - `'pagination'` — pagination state
*
* Example:
* ```js
* data_manager.set_local_db_data({ id: 'my_key', value: 42 }, 'data')
* ```
*
* Resolves `false` if IndexedDB is unavailable.
*
* @param {Object} data - Record to store; must contain `id` (keyPath)
* @param {string} table - Name of the IndexedDB object store
* @returns {Promise<IDBValidKey|false>} Resolved with the record key on success, `false` on failure
*/
data_manager.set_local_db_data = async function(data, table) {

	return new Promise(function(resolve, reject){
		local_db_transaction(table, 'readwrite', reject)
		.then(function(transaction){
			if (!transaction) {
				return resolve(false) // IndexedDB unavailable
			}
			const request = transaction.objectStore(table).put(data)
			request.onsuccess = (event) => resolve(event.target.result)
			request.onerror = (event) => reject(event.target.error)
		})
		.catch(reject)
	})
}//end set_local_db_data



/**
* GET_LOCAL_DB_DATA
* Reads a single record from the specified IndexedDB object store by its `id` key.
*
* The connection is the shared, memoized one from `get_local_db()` — there is no
* per-table handle cache any more, and no `indexedDB.open()` per call.
*
* Throws and re-throws on unexpected errors so that callers can decide how to
* handle them; returns `false` when IndexedDB is unavailable.
*
* Example:
* ```js
* const cached = await data_manager.get_local_db_data('tool_export_config', 'data')
* ```
*
* @param {string} id - Key of the record to retrieve (must match the store's `keyPath`)
* @param {string} table - Name of the IndexedDB object store
* @param {boolean} [use_cache=false] - IGNORED. Accepted for backward compatibility
*   with the nine call sites that still pass `true` (section.js, render_inspector.js ×2,
*   render_area_maintenance.js ×3, area_thesaurus.js, ui.js, area_graph.js). The connection is now memoized
*   for every caller (see `local_db_promise`), so there is nothing left to opt in
*   to; passing it neither helps nor harms.
* @returns {Promise<*|false>} The stored record value, `undefined` when not found, or `false` on unavailability
* @throws {Error} On IndexedDB transaction or request errors
*/
data_manager.get_local_db_data = async function(id, table, use_cache=false) {

	const self = this

	try {

		// Input validation
		if (!id || !table) {
			throw new Error('Missing required parameters: id and table');
		}

		// Get data from IndexedDB
		// (!) READONLY: overlapping readwrite transactions on a store are serialised,
		// readonly ones run concurrently — a pure get must not queue behind every
		// other lookup and write-through on the busiest stores.
		const result = await new Promise(function(settle_resolve, settle_reject){
			// a transaction that stalls silently (no success/error/abort) must not hang
			// the caller: give up and drop the memo so the next call reopens
			const stall_timer = setTimeout(function(){
				close_local_db()
				settle_reject(new Error(`local db read stalled on '${table}'`))
			}, LOCAL_DB_TIMEOUT_MS)
			const done = (fn) => (value) => { clearTimeout(stall_timer); fn(value) }
			const resolve = done(settle_resolve)
			const reject = done(settle_reject)
			local_db_transaction(table, 'readonly', reject)
			.then(function(transaction){
				if (!transaction) {
					console.warn('[get_local_db_data] IndexedDB not available, running without cache');
					return resolve(false)
				}
				const request = transaction.objectStore(table).get(id)
				request.onsuccess = (event) => resolve(event.target.result)
				request.onerror = (event) => reject(event.target.error)
			})
			.catch(reject)
		})

		return result;

	} catch (error) {
		console.error('[get_local_db_data] Error:', error.message);
		throw error; // Re-throw to let caller handle
	}
}//end get_local_db_data



/**
* PEEK_LOCAL_DB_DATA
* The same read for a caller that only LOOKS: a cached answer, a remembered panel
* state. A read that failed or stalled is "nothing stored" (`false`, as when IndexedDB
* is unavailable), so no build, render or request dies on a cache it can do without
* (RDA-1071). NOT for a read whose value is changed and written back: there a failure
* taken as "nothing stored" would overwrite what is stored — use get_local_db_data.
* @param {string} id
* @param {string} table
* @returns {Promise<*|false>}
*/
data_manager.peek_local_db_data = async function(id, table) {

	try {
		return await this.get_local_db_data(id, table)
	} catch (_error) { // swallow:probe a UI-state cache; get_local_db_data already logged why
		return false
	}
}//end peek_local_db_data



/**
* DELETE_LOCAL_DB_DATA
* Deletes a single record from the specified IndexedDB object store by its `id` key.
* Uses a `'readwrite'` transaction and `IDBObjectStore.delete()`.
* Resolves `false` if IndexedDB is unavailable.
* @param {string} id - Key of the record to delete
* @param {string} table - Name of the IndexedDB object store
* @returns {Promise<IDBValidKey|false>} Resolved with the delete result on success, `false` on failure
*/
data_manager.delete_local_db_data = async function(id, table) {

	return new Promise(function(resolve, reject){
		local_db_transaction(table, 'readwrite', reject)
		.then(function(transaction){
			if (!transaction) {
				return resolve(false) // IndexedDB unavailable
			}
			const request = transaction.objectStore(table).delete(id)
			request.onsuccess = (event) => resolve(event.target.result)
			request.onerror = (event) => reject(event.target.error)
		})
		.catch(reject)
	})
}//end delete_local_db_data



/**
* DELETE_LOCAL_DB_DATA_BY_PREFIX
* Deletes all records in the specified IndexedDB object store whose `id` key
* begins with `prefix`, using an `IDBKeyRange.bound` range from `prefix` to
* `prefix + '￿'` (Unicode high surrogate — effectively "all strings starting
* with prefix").
* Useful for bulk-invalidating namespaced cache groups, e.g. `'menu_'` entries.
* (!) Note: the parameter order is `(table, prefix)`, not `(prefix, table)`.
* @param {string} table - Name of the IndexedDB object store
* @param {string} prefix - Key prefix; all matching records will be deleted
* @returns {Promise<void>} Resolves when deletion is complete
* @throws {Error} On IndexedDB errors
*/
data_manager.delete_local_db_data_by_prefix = async function(table, prefix) {

	const self = this

	try {
		// get local db
		const db = await self.get_local_db()

		// check if is possible create and use IndexDB, if not, the promise will return undefined and we use false
		if(!db){
			return false
		}

		const transaction = db.transaction(table, 'readwrite');
		const store = transaction.objectStore(table);

		// Create a key range for the prefix
		const range = IDBKeyRange.bound(prefix, prefix + '\uffff');

		// Delete all records in the range
		const request = store.delete(range);

		return new Promise((resolve, reject) => {
			request.onsuccess = () => resolve();
			request.onerror = () => reject(request.error);
		});
	} catch (error) {
		console.error('Error deleting data:', error);
		throw error;
	}
}//end delete_local_db_data_by_prefix



/**
* DELETE_WHOLE_LOCAL_DB
* Deletes the entire `'dedalo'` IndexedDB database from the browser.
* Triggers `get_local_db` to recreate and re-migrate the schema on the next
* call. Use after major application updates that change the stored data shape.
*
* (!) Closes THIS page's shared connection first (`close_local_db`). An open
* connection blocks the delete: before the connection was a singleton, the page
* held one handle per read and per write with no way to close any of them, so
* `onblocked` was the only branch this function could ever reach while the tab
* lived. Closing is not enough on its own — `onblocked` still fires when ANOTHER
* tab holds the database open, which is why that handler stays.
*
* @returns {Promise<*>} Resolves on successful deletion
* @throws {Error} (via rejection) when deletion fails
*/
data_manager.delete_whole_local_db = async function() {

	// release this page's connection, or the delete below can only block
	await close_local_db()

	return new Promise(function(resolve, reject) {

		const db = window.indexedDB || window.mozIndexedDB || window.webkitIndexedDB || window.msIndexedDB;

		const request = db.deleteDatabase('dedalo');

		request.onsuccess = function(event) {
			console.log("[delete_whole_local_db] Deleted database successfully");
			resolve(event.target.result)
		};
		request.onerror = function(event) {
			console.log("[delete_whole_local_db] Couldn't delete database");
			reject(event.target.error);
		};
		request.onblocked = function () {
			console.log("[delete_whole_local_db] Couldn't delete database due to the operation being blocked. Reload page to apply changes");
		};
	})
}//end delete_whole_local_db



/**
* CLEAR_LOCAL_DB_TABLE
* Empties a single IndexedDB object store without deleting the store itself
* or affecting other stores. Uses `IDBObjectStore.clear()`.
* Useful after application updates that invalidate cached data for one category
* (e.g. clearing all `'context'` entries after an ontology change).
* Runs on the shared memoized connection (`get_local_db`) — it no longer opens a
* second, version-less connection of its own.
* @param {string} table - Name of the IndexedDB object store to clear
* @returns {Promise<boolean>} Resolves `true` on success, `false` when IndexedDB is
*   unavailable; rejects on a transaction or clear-request error
*/
data_manager.clear_local_db_table = async function(table) {

	const self = this

	// shared connection. Was a SECOND, independent `indexedDB.open("dedalo")`
	// with no version and no error handler — a duplicate connection that also
	// raced the schema-11 upgrade owned by get_local_db().
		const db = await self.get_local_db()

		if (!db) {
			return false
		}

	return new Promise(function(resolve, reject) {

		// clear previous data
		const transaction = db.transaction([table], "readwrite");
		transaction.oncomplete = (event) => {
			console.log('[clear_local_db_table] Transaction done successful');
		};
		transaction.onerror = (event) => {
			console.error(`[clear_local_db_table] Transaction not opened due to error: ${transaction.error}`);
			reject(false)
		};

		const objectStore			= transaction.objectStore(table);
		const objectStoreRequest	= objectStore.clear();

		objectStoreRequest.onsuccess = (event) => {
			console.log('[clear_local_db_table] Request clear successful');
			resolve(true)
		};
		objectStoreRequest.onerror = (event) => {
			console.error('[clear_local_db_table] Request clear failed:', event.target);
			reject(event.target.error)
		};
	})
}//end clear_local_db_table



/**
* DOWNLOAD_URL
* Fetches the resource at `url` as a binary blob and triggers a browser download
* using a temporary `<a>` element with the `download` attribute.
* The object URL is not explicitly revoked after the click; the browser handles
* cleanup when the document is unloaded.
* @param {string} url - URL of the resource to download
* @param {string} filename - Suggested filename for the downloaded file
* @returns {void}
*/
export function download_url(url, filename) {
	return fetch(url).then(function(response) {
		return response.blob().then((blob)=>{
			const object_url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = object_url;
			a.setAttribute("download", filename);
			a.click();
			a.remove();
			// release the object URL to avoid leaking memory
			URL.revokeObjectURL(object_url);
		});
	})
	.catch((error) => {
		console.error('download_url failed:', url, error);
	});
}//end download_url



/**
* DOWNLOAD_DATA
* Serializes `data` to a pretty-printed JSON string, wraps it in an
* `octet/stream` Blob, and triggers a browser download via a temporary `<a>`
* element. The object URL is revoked immediately after the click to free memory.
* @param {*} data - Any JSON-serializable value
* @param {string} filename - Suggested filename for the downloaded file
* @returns {boolean} Always `true` (download triggered)
*/
export function download_data(data, filename) {

	const json	= JSON.stringify(data, null, 2)
	const blob	= new Blob([json], {type: "octet/stream"})
	const url	= window.URL.createObjectURL(blob)

	const a = document.createElement("a")
	a.style = "display: none"
	document.body.appendChild(a)
	a.href = url
	a.download = filename
	a.click()
	window.URL.revokeObjectURL(url)

	return true
}//end download_data



// @license-end
