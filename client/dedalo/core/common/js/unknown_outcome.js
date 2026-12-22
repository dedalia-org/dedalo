// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

/**
 * UNKNOWN_OUTCOME
 * The ONE home of the client's replay law for a write whose outcome is UNKNOWN
 * (RCX-035, WC-2026-12-06-client-unknown-outcome-replay): a stamped call that
 * failed with an outcome-unknown error (a timeout, a lost answer, a twin
 * refused in_progress) may have run on the server. Its only lawful resend is
 * the SAME operation under the SAME key (data_manager.replay) — a re-click
 * that sends it anew mints a NEW key and the server executes it AGAIN.
 *
 * Two users of the law:
 *  - component_common (a component save): holds `self.unknown_outcome_save`
 *    and replays it before any later save (replay_unknown_save);
 *  - every RECORD-CREATING door that is not a component save (RCY-288: the
 *    portal/select '+', the section New/Duplicate, a ts add_child, a note or
 *    reference tag, a dataframe frame, a graph nexus, a search preset):
 *    request_once below. A creation re-executed is a second heritage record
 *    that nobody asked for, found and deleted by hand.
 *
 * Gates: test/unit/client_idempotency_tripwire.test.ts §E3 (the probe never
 * executes; a key never seen is closed), test/unit/client_unknown_outcome_save.test.ts (window < server TTL,
 * codes ⊂ classifier, every creating door goes through request_once, every door
 * rendering its answer as state reads `earlier_creation`),
 * client/dedalo/test/client/js/test_unsaved_guard.js ('UNKNOWN-OUTCOME': the
 * earlier record marked and said once), test_component_portal.js (the portal
 * '+' re-reads an earlier answer).
 */

import { client_failure, request_failed } from './api_error.js';
import { format_label } from './common.js';
// imports
import { data_manager, request_activity } from './data_manager.js';
import { outcome_unknown } from './error_dispatch.js';
import { event_manager } from './event_manager.js';

/**
 * UNKNOWN_SAVE_REPLAY_WINDOW_MS
 * How long a held unknown-outcome write may still be REPLAYED under its key.
 * Strictly inside the server ledger's reservation TTL (dispatch.ts
 * IDEMPOTENCY_TTL_MS, 15 min): past that the server forgets the key and a
 * replay would EXECUTE again — exactly the duplicate this guards against.
 * Gate: test/unit/client_unknown_outcome_save.test.ts pins window < TTL.
 */
export const UNKNOWN_SAVE_REPLAY_WINDOW_MS = 10 * 60 * 1000;

/**
 * NON_REPLAYABLE_CODES
 * Unknown outcomes a replay can never resolve: the server's ledger answers the
 * same refusal for the key's whole life (a leader that threw after it may have
 * written; a leader that ran but whose answer was too large to keep).
 */
export const NON_REPLAYABLE_CODES = new Set([
	'idempotency.outcome_unknown',
	'idempotency.replay_unavailable',
]);

/**
 * IS_REPLAYABLE
 * Whether a held unknown-outcome write may still be replayed: it is not
 * pinned (`superseded`: a newer save of the same field retired part of it —
 * component_common release_or_pin_hold), its last answer is not one the ledger
 * repeats forever, it is inside the replay window, and it knows the ledger
 * generation its call went to (RCX-035: the server refuses a replay for a
 * restarted ledger, `idempotency.replay_unavailable`; a handle with no
 * generation cannot be proven to reach the same ledger, so it is pinned —
 * reload and check the record — instead of sent).
 * @param {Object} held - {replay, error, superseded?}
 * @param {number} [now]
 * @returns {boolean}
 */
export const is_replayable = function (held, now = Date.now()) {
	return (
		held?.superseded !== true &&
		!NON_REPLAYABLE_CODES.has(held?.error?.code) &&
		typeof held?.replay?.generation === 'string' &&
		held.replay.generation.length > 0 &&
		typeof held?.replay?.created === 'number' &&
		now - held.replay.created < UNKNOWN_SAVE_REPLAY_WINDOW_MS
	);
}; //end is_replayable

/**
 * CREATE_HOLDS
 * door_key → hold {replay, error, settling, timer, taken, outcome}: the
 * record-creating calls whose outcome is unknown, page-wide (a door may be
 * re-rendered, or its instance rebuilt, between the failure and the operator's
 * re-click: the hold must outlive it). Bounded by the doors a page offers; an
 * entry leaves on a known answer — usually the AUTOMATIC SETTLE's (settle_hold).
 */
const create_holds = new Map();

/**
 * RUNNING_CREATIONS
 * door_key → {promise, started}: the request_once call on the wire at each door. A
 * hold exists only AFTER a failure, so a second click on a busy '+' went out under a
 * key of its own and created a second record (RCZ-240).
 */
const running_creations = new Map();

/**
 * SETTLE_DELAYS_MS
 * When the automatic settle asks the ledger again after an answer that does not
 * settle the hold (the original still running — `in_progress` —, the probe
 * itself lost): the first probe goes out AT ONCE, the next ones after these
 * delays (the last repeats), for as long as the hold is replayable (the replay
 * window, inside the ledger TTL).
 */
export const SETTLE_DELAYS_MS = Object.freeze([2000, 5000, 15000, 30000, 60000]);

/**
 * REQUEST_ONCE
 * data_manager.request for a door that must never run twice (RCY-288).
 *  - A call for `door_key` already RUNNING (a double click): nothing is sent. The
 *    second gesture gets the first one's answer; a success is marked
 *    `earlier_creation` with `in_flight: true` and not said — the first gesture is
 *    showing that record. One call per door also means one hold per door: no answer
 *    can replace another's hold.
 *  - No hold for `door_key`: the request goes out STAMPED (`retries` is forced
 *    above 1, so it carries an idempotency key and gets a replay handle; a
 *    transport resend is the same operation, answered by the ledger). An
 *    outcome-unknown failure is HELD under `door_key`.
 *  - THE HOLD SETTLES ITSELF (RCY-288 owner ruling 2026-12-13): at once, with no
 *    click, the client asks the ledger what became of it (start_settle,
 *    data_manager.probe — never executes) and releases it: the earlier attempt
 *    created record N, or created nothing (the probe closed the key). So a later
 *    deliberate gesture normally finds NO hold and creates a new record.
 *  - A hold for `door_key` (the operator acted before the settle completed): a
 *    probe in flight is awaited and its answer is this gesture's (the earlier
 *    record, marked below; or nothing created, and this gesture creates).
 *    Otherwise nothing new is sent. A replayable hold is replayed
 *    VERBATIM under its key (data_manager.replay) and its answer returned as
 *    this call's — the ledger answers the original's outcome (the record it
 *    created), or runs it once if it never landed. A pinned hold (the ledger
 *    repeats outcome_unknown, refused the replay, or the window closed) is
 *    answered ONCE more with nothing sent — `held_unknown_outcome`, the policy's
 *    reload-and-check — and then RELEASED: nothing can resolve it any more, and
 *    a hold kept for the tab's life (create_holds outlives every in-app
 *    navigation) would refuse every later creation at that door with a stale
 *    error. The operator has now been told twice; the next gesture is a
 *    deliberate new creation.
 * THE ANSWER OF A REPLAY IS THE EARLIER OPERATION'S (RCY-288 residual). A hold
 * lives up to the replay window and survives in-app navigation, so the gesture
 * that replays it may be a DELIBERATE new creation minutes later — after the
 * operator found and catalogued the record the lost answer created. The ledger
 * then answers that earlier record (`idempotent_replay`), and a door that
 * opened it as "the new record" (the section New, the thesaurus '+') or
 * rendered its stored answer as the current state (the portal/select '+')
 * misled the operator. So such an answer is MARKED `earlier_creation`
 * ({created}: when the earlier call was sent) and the operator is TOLD, here,
 * once, for every door: this is the record the earlier attempt made, nothing
 * new was created, repeat the action for another (the hold is gone: the next
 * gesture is a new operation). A door that renders the answer's payload as
 * current state reads the mark and re-reads instead (component_portal /
 * component_select add_new_element). A door that goes on to WRITE this
 * gesture's data into or around the created record (graph nexus, drop
 * cataloguing, presets, print layouts, notes/references, dataframe frames, tag
 * notes) STOPS on the mark (is_earlier_creation): the earlier record may be one
 * the operator has since catalogued, and this gesture created nothing — the
 * notice says so, and the repeat creates anew. Gate: the request_once census in
 * client_unknown_outcome_save.test.ts (every door reads the mark, or is a named
 * show-only door). A replay that EXECUTES (the original never landed) is this
 * gesture's own creation: not marked. One case stays ambiguous: a replay that
 * executes, loses ITS answer and is answered by its own same-key retry reads as
 * a ledger answer — marked, though the record carries the very operation the
 * earlier attempt sent (its time is the earlier call's send time).
 *
 * The hold is released by a success, or by a failure the LEDGER itself answered
 * (`idempotent_replay`: the original's own definite outcome — it did not run).
 * A replay refused BEFORE the ledger (auth, csrf, size) keeps it: the next gesture
 * replays again under the same key (the operator has logged in meanwhile), and until
 * then the automatic settle goes on asking (RCZ-205).
 *
 * door_key names ONE operation: the door AND what it creates (e.g.
 * 'portal.add_new_element|<id_base>|<target>'). Two different operations never
 * share a key; the same gesture repeated always does.
 *
 * A RUN is a creation of many records (a tool's import, RCZ-288): its door shows the
 * answer itself — the job to follow, the report — so it passes `run: true` and gets
 * the settled answer through `on_settled` like a first one; the operator is told the
 * answer is the earlier request's.
 *
 * @param {string} door_key
 * @param {Object} options - data_manager.request options (body, timeout, …), plus
 *   {Function} [on_settled] and {boolean} [run]
 * @returns {Promise<Object>} the envelope, like data_manager.request
 */
export const request_once = async function (door_key, request_options) {
	const running = running_creations.get(door_key);
	if (running) {
		const api_response = await running.promise;
		return request_failed(api_response) || is_earlier_creation(api_response)
			? api_response
			: { ...api_response, earlier_creation: { created: running.started, in_flight: true } };
	}

	const promise = run_creation(door_key, request_options);
	running_creations.set(door_key, { promise, started: Date.now() });
	try {
		return await promise;
	} finally {
		running_creations.delete(door_key);
	}
}; //end request_once

/**
 * RUN_CREATION
 * The one call a door has running (see request_once).
 * @param {string} door_key
 * @param {Object} request_options
 * @returns {Promise<Object>} the envelope
 */
const run_creation = async function (door_key, request_options) {
	// on_settled: the door's own refresh when the AUTOMATIC settle finds that the
	// earlier attempt created a record (the field or tree shows it) — not a
	// data_manager option
	const { on_settled = null, run = false, ...options } = request_options ?? {};
	const door = { on_settled, run };
	const held = create_holds.get(door_key);
	if (held) {
		// the operator acts: the automatic settle stops here (a probe in flight
		// is awaited — its answer is this gesture's — and no later one is sent)
		take_hold(held);
		if (held.settling) {
			// the probe is a background call: the operator waiting on it sees the
			// page's busy cue, like for any request
			const end_wait = request_activity.begin();
			try {
				await held.settling;
			} finally {
				end_wait();
			}
		}
		if (held.outcome?.state === 'created') {
			// the settle found the earlier record while the operator acted
			return mark_earlier_creation(held, held.outcome.api_response);
		}
	}
	if (held && held.outcome?.state !== 'none') {
		if (!is_replayable(held)) {
			create_holds.delete(door_key);
			console.warn(
				'[unknown_outcome] an earlier creation at this door has an unknown outcome that can no longer be replayed: nothing sent; reload and check the record before creating again',
				{
					door_key,
				},
			);
			return Object.assign(client_failure(held.error), { held_unknown_outcome: true });
		}
		const api_response = await data_manager.replay(held.replay);
		if (api_response?.error?.code !== ABANDONED_CODE) {
			settle_hold(door_key, held, api_response, door);
			return mark_earlier_creation(held, api_response);
		}
		// a probe closed the key before: the earlier attempt created nothing,
		// so this gesture creates (below, under a NEW key)
		create_holds.delete(door_key);
	}

	// stamped: a door asking ONE attempt (retries:1 — no key, no replay handle,
	// the pre-ledger "never retry a create" rule) gets one same-key resend
	// instead; the default (undefined) is already stamped
	const asked = options?.retries;
	const api_response = await data_manager.request({
		...options,
		retries: asked === undefined || asked === null ? asked : Math.max(2, Number(asked) || 2),
	});
	settle_hold(door_key, null, api_response, door);

	return api_response;
}; //end run_creation

/**
 * IS_EARLIER_CREATION
 * Whether a request_once answer is the EARLIER attempt's record (marked by
 * mark_earlier_creation): a door that writes this gesture's data into the
 * created record stops on it — this gesture created nothing.
 * @param {Object} api_response
 * @returns {boolean}
 */
export const is_earlier_creation = function (api_response) {
	return api_response?.earlier_creation !== undefined && api_response?.earlier_creation !== null;
}; //end is_earlier_creation

/**
 * EARLIER_CREATION_REMOVE_MS
 * How long the "this is the earlier record" notice stays: long enough to be
 * read after the door navigated or opened the record.
 */
const EARLIER_CREATION_REMOVE_MS = 20000;

/**
 * MARK_EARLIER_CREATION
 * The answer of a replayed hold, as the door receives it: a success the LEDGER
 * answered from the earlier call (`idempotent_replay`) is the EARLIER record —
 * marked `earlier_creation: {created}` and said to the operator (see
 * request_once). Anything else is returned untouched.
 * @param {Object} held - the hold that was replayed ({replay, error})
 * @param {Object} api_response
 * @returns {Object} the envelope (a marked copy for an earlier creation)
 */
export const mark_earlier_creation = function (held, api_response) {
	if (request_failed(api_response) || api_response?.idempotent_replay !== true) {
		return api_response;
	}
	const created = typeof held?.replay?.created === 'number' ? held.replay.created : null;
	const marked = { ...api_response, earlier_creation: { created } };
	if (held.run) tell_settled('earlier_run_confirmed', held);
	else tell_earlier_creation(created);
	return marked;
}; //end mark_earlier_creation

/**
 * TELL_EARLIER_CREATION
 * The ONE notice for every creating door: the record the door now shows or
 * opens is the one an earlier attempt created, whose answer was lost.
 * @param {number|null} created - when the earlier call was sent (ms epoch)
 * @returns {Object} the published payload
 */
const tell_earlier_creation = function (created) {
	const time =
		typeof created === 'number'
			? new Date(created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
			: '?';
	const template =
		(typeof get_label !== 'undefined' && get_label?.earlier_creation_replayed) ||
		'Your earlier attempt (at ${time}) had already created a record: its answer had been lost. This action created nothing new — repeat it to create another.';
	const payload = {
		msg: format_label(template, { time }),
		type: 'warning',
		remove_time: EARLIER_CREATION_REMOVE_MS,
	};
	event_manager.publish('notification', payload);
	return payload;
}; //end tell_earlier_creation

/**
 * SETTLE_HOLD
 * Hold, keep or release `door_key` from one answer (see request_once).
 * @param {string} door_key
 * @param {Object|null} held - the hold this answer replayed, or null
 * @param {Object} api_response
 * @param {Object} door - {on_settled: the door's refresh (see start_settle), run}
 * @returns {void}
 */
const settle_hold = function (door_key, held, api_response, door) {
	if (!request_failed(api_response)) {
		create_holds.delete(door_key);
		return;
	}
	if (outcome_unknown(api_response.error)) {
		const replay = held ? held.replay : api_response.replay || null;
		if (replay) {
			const hold = {
				replay,
				error: api_response.error,
				on_settled: typeof door.on_settled === 'function' ? door.on_settled : null,
				run: door.run,
				settling: null,
				timer: null,
				taken: false,
				outcome: null,
			};
			create_holds.set(door_key, hold);
			// RESOLVED AT ONCE (RCY-288 owner ruling 2026-12-13): no click needed
			start_settle(door_key, hold, 0);
		}
		return;
	}
	if (held && api_response.idempotent_replay === true) {
		create_holds.delete(door_key);
		return;
	}
	if (held) {
		// refused before the ledger: the gesture is over and nothing is known yet
		held.taken = false;
		start_settle(door_key, held, 1);
	}
}; //end settle_hold

/**
 * ABANDONED_CODE
 * The ledger's answer for a key a probe CLOSED: the original never ran and
 * never will (WC-2026-12-13-idempotency-probe).
 */
const ABANDONED_CODE = 'idempotency.abandoned';

/**
 * NEVER_STORED
 * The ledger's definite word that the held operation wrote nothing: its own refusal,
 * repeated (`idempotent_replay`), or its key closed before it ran.
 * @param {Object|null} api_response - the answer of a probe or a replay
 * @returns {boolean}
 */
export const never_stored = (api_response) =>
	request_failed(api_response) &&
	(api_response.idempotent_replay === true || api_response.error?.code === ABANDONED_CODE);

/**
 * TAKE_HOLD
 * The operator acts on a held door: the automatic settle sends nothing more for
 * this hold, and says nothing (the gesture's own answer does).
 * @param {Object} hold
 * @returns {void}
 */
const take_hold = function (hold) {
	hold.taken = true;
	if (hold.timer !== null) {
		clearTimeout(hold.timer);
		hold.timer = null;
	}
}; //end take_hold

/**
 * START_SETTLE
 * THE AUTOMATIC SETTLE of a lost creation (RCY-288 owner ruling 2026-12-13):
 * the client asks the server's ledger what became of the held call
 * (data_manager.probe — it never runs anything) and settles the hold on the
 * answer, with no click, so a later deliberate New always creates a new record:
 *  - the ledger holds the original's answer → it DID create record N: the hold
 *    is released and the operator told (earlier_creation_settled);
 *  - the ledger never saw the key → the probe CLOSED it (`idempotency.abandoned`):
 *    nothing was created, nor will be; released and told (earlier_creation_none);
 *  - a non-replayable answer (the original threw after it may have written, a
 *    restarted ledger) → the outcome cannot be learned: the operator is told to
 *    reload and check (earlier_creation_unknown) and the hold is RELEASED, so the
 *    next gesture creates (release_unknown; the same when the replay window
 *    closes). Only a gesture that had already TAKEN the hold gets the
 *    reload-and-check answer itself (`held_unknown_outcome`, request_once);
 *  - anything else (the original still running, the probe's own answer lost) →
 *    asked again after SETTLE_DELAYS_MS, while the hold is replayable.
 * An operator who acts before the settle completes takes the hold (take_hold):
 * the probe in flight is awaited and its answer becomes the gesture's — the
 * earlier record, marked and told by mark_earlier_creation — and no later probe
 * is sent (the gesture's replay settles it).
 * @param {string} door_key
 * @param {Object} hold
 * @param {number} attempt - 0 for the first probe (sent at once)
 * @returns {void}
 */
const start_settle = function (door_key, hold, attempt) {
	const run = () => {
		hold.timer = null;
		if (hold.taken || create_holds.get(door_key) !== hold) return;
		if (!is_replayable(hold)) {
			// the window closed with the outcome still unknown: said, released
			release_unknown(door_key, hold);
			return;
		}
		hold.settling = settle_once(door_key, hold, attempt).finally(() => {
			hold.settling = null;
		});
	};
	if (attempt === 0) {
		run();
		return;
	}
	const delay = SETTLE_DELAYS_MS[Math.min(attempt, SETTLE_DELAYS_MS.length) - 1];
	hold.timer = setTimeout(run, delay);
}; //end start_settle

/**
 * SETTLE_ONCE
 * One probe of `hold` and what its answer does (see start_settle).
 * @param {string} door_key
 * @param {Object} hold
 * @param {number} attempt
 * @returns {Promise<void>}
 */
const settle_once = async function (door_key, hold, attempt) {
	let api_response;
	try {
		api_response = await data_manager.probe(hold.replay);
	} catch (error) {
		console.warn('[unknown_outcome] automatic settle: the probe threw', { door_key, error });
		api_response = null;
	}
	if (create_holds.get(door_key) !== hold) return;
	// a RUN's own failure is its result too: its door shows it (some of its records
	// may be written)
	const run_answered = hold.run && api_response?.idempotent_replay === true;
	if (run_answered || (api_response && !request_failed(api_response))) {
		// the ledger's own answer: the earlier attempt created this record
		create_holds.delete(door_key);
		hold.outcome = { state: 'created', api_response };
		if (!hold.taken) {
			tell_settled(hold.run ? 'earlier_run_confirmed' : 'earlier_creation_settled', hold);
			refresh_door(door_key, hold);
		}
		return;
	}
	const code = api_response?.error?.code;
	// abandoned (the key closed: it never ran), or a FAILURE the ledger itself
	// answered (`idempotent_replay`: the earlier attempt's own definite refusal)
	if (code === ABANDONED_CODE || api_response?.idempotent_replay === true) {
		create_holds.delete(door_key);
		hold.outcome = { state: 'none' };
		if (!hold.taken) tell_settled('earlier_creation_none', hold);
		return;
	}
	if (NON_REPLAYABLE_CODES.has(code)) {
		// the ledger cannot tell (the earlier attempt threw after it may have
		// written; a restarted ledger): said once, released — the operator
		// reloads and checks, and the next gesture is a new creation
		hold.error = api_response.error;
		if (!hold.taken) release_unknown(door_key, hold);
		return;
	}
	if (!hold.taken) start_settle(door_key, hold, attempt + 1);
}; //end settle_once

/**
 * RELEASE_UNKNOWN
 * The settle cannot learn the outcome (a non-replayable answer, or the replay
 * window closed): the operator is told to reload and check — once — and the
 * hold is released, so the next deliberate gesture creates (owner ruling: a
 * later New always creates a new record).
 * @param {string} door_key
 * @param {Object} hold
 * @returns {void}
 */
const release_unknown = function (door_key, hold) {
	create_holds.delete(door_key);
	hold.outcome = { state: 'unknown' };
	tell_settled('earlier_creation_unknown', hold);
}; //end release_unknown

/**
 * REFRESH_DOOR
 * The door's own refresh after the automatic settle found the earlier record
 * (portal/select field, thesaurus children): it shows the record the notice
 * names. A throwing refresh is logged, never propagated into the settle.
 * @param {string} door_key
 * @param {Object} hold
 * @returns {void}
 */
const refresh_door = function (door_key, hold) {
	if (typeof hold.on_settled !== 'function') return;
	Promise.resolve()
		.then(() => hold.on_settled(hold.outcome.api_response))
		.catch((error) => {
			console.warn('[unknown_outcome] the door refresh after the settle failed', {
				door_key,
				error,
			});
		});
}; //end refresh_door

/**
 * TELL_SETTLED
 * What the automatic settle found, said once: the earlier attempt DID create a
 * record (its answer had been lost), or it created nothing. Either way a new
 * action now creates a new record.
 * @param {string} label_key - earlier_creation_settled | _none | _unknown | earlier_run_confirmed
 * @param {Object} hold
 * @returns {Object} the published payload
 */
const tell_settled = function (label_key, hold) {
	const created = hold.replay?.created;
	const time =
		typeof created === 'number'
			? new Date(created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
			: '?';
	const fallback = {
		earlier_creation_settled:
			'Your earlier attempt (at ${time}) did create a record: its answer had been lost and has now been confirmed. A new action creates a new record.',
		earlier_creation_none:
			'Your earlier attempt (at ${time}) created nothing: it never reached the server. Repeat the action to create the record.',
		earlier_creation_unknown:
			'Your earlier attempt (at ${time}) could not be confirmed: it may have created a record. Reload and check before creating it again.',
		earlier_run_confirmed:
			'The answer to your earlier request (at ${time}) had been lost: the server did run it, and this is its result. Nothing was started again.',
	}[label_key];
	const template = (typeof get_label !== 'undefined' && get_label?.[label_key]) || fallback;
	const payload = {
		msg: format_label(template, { time }),
		type: 'warning',
		remove_time: EARLIER_CREATION_REMOVE_MS,
	};
	event_manager.publish('notification', payload);
	return payload;
}; //end tell_settled

/**
 * REFRESH_AFTER_SETTLE
 * A field door's `on_settled` (portal/select '+'): the automatic settle found
 * that the earlier attempt created and linked a record, so the field re-reads
 * its current state and shows it. A destroyed instance is left alone.
 * @param {Object} instance - a component instance
 * @returns {Promise<boolean>|null}
 */
export const refresh_after_settle = function (instance) {
	if (!instance || instance.status === 'destroyed' || typeof instance.refresh !== 'function') {
		return null;
	}
	return instance.refresh({ destroy: false, build_autoload: true });
}; //end refresh_after_settle

/**
 * SETTLE_PENDING
 * Test seam: the automatic settle in flight for `door_key` (a promise), or null.
 * Never called by the application.
 * @param {string} door_key
 * @returns {Promise<void>|null}
 */
export const settle_pending = function (door_key) {
	return create_holds.get(door_key)?.settling ?? null;
}; //end settle_pending

/**
 * IS_IN_FLIGHT_CREATION
 * Whether a request_once answer belongs to another gesture still showing it (a double
 * click): a door that OPENS the record leaves it to that gesture.
 * @param {Object} api_response
 * @returns {boolean}
 */
export const is_in_flight_creation = function (api_response) {
	return api_response?.earlier_creation?.in_flight === true;
}; //end is_in_flight_creation

/**
 * HAS_CREATE_HOLD
 * Whether `door_key` holds an unknown-outcome creation (for a door that wants
 * to say so on its control). Read-only.
 * @param {string} door_key
 * @returns {boolean}
 */
export const has_create_hold = function (door_key) {
	return create_holds.has(door_key);
}; //end has_create_hold

/**
 * CLEAR_CREATE_HOLDS
 * Test seam: forget every hold (a suite leg must not leak its hold into the
 * next). Never called by the application.
 * @returns {void}
 */
export const clear_create_holds = function () {
	for (const hold of create_holds.values()) take_hold(hold);
	create_holds.clear();
	running_creations.clear();
}; //end clear_create_holds

// @license-end
