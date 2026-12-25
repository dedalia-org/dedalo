// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * THREAD_SYNC
 * One conversation can be open in several places at once: the menu panel, the tool's modal,
 * another browser window. Each holds its own copy and they share one stored record, so a
 * save never replaces what somebody else saved meanwhile: it adds this copy's own new
 * entries after it (RDA-1367).
 *
 * A thread remembers, in `synced`, the stored revision it last read or wrote, how many of
 * its messages that covered, and the history of that moment.
 *
 * @module thread_sync
 */

/** The revision of a stored thread; one stored before there were revisions is 0. */
const revision_of = (stored) => Number(stored.revision) || 0;

const as_array = (value) => (Array.isArray(value) ? value : []);

const same_entry = (a, b) => a.role === b.role && a.text === b.text;

/**
 * SYNCED_STATE
 * What `thread.synced` is right after a read or a write.
 * @param {Object} thread - {messages, history}
 * @param {number} revision
 * @returns {Object} {revision, messages, history}
 */
export const synced_state = (thread, revision) => ({
	revision: revision,
	messages: thread.messages.length,
	history: thread.history,
}); //end synced_state

/**
 * THREAD_FROM_STORED
 * @param {string} id
 * @param {Object} stored - the stored record, or {}
 * @returns {Object} {id, messages, history, model_id, turn, synced}
 */
export const thread_from_stored = (id, stored) => {
	const thread = {
		id: id,
		messages: as_array(stored.messages),
		history: as_array(stored.history),
		model_id: stored.model_id || null,
		turn: null, // {abort, deciding?} while a turn runs
	};
	thread.synced = synced_state(thread, revision_of(stored));

	return thread;
}; //end thread_from_stored

/**
 * NEW_HISTORY
 * The entries of `history` that came after `before`. The server answers a history with its
 * oldest entries dropped, so `history` opens with some TAIL of `before` (the longest that
 * fits is the one it kept), and the rest is new.
 * @param {Array} before - [{role, text}]
 * @param {Array} history
 * @returns {Array}
 */
export const new_history = (before, history) => {
	for (let dropped = 0; dropped < before.length; dropped++) {
		const kept = before.slice(dropped);
		if (kept.every((entry, i) => history[i] && same_entry(entry, history[i]))) {
			return history.slice(kept.length);
		}
	}
	return history;
}; //end new_history

/**
 * TAKE_STORED
 * Bring a thread up to what is stored, with its own unsaved entries after it.
 * @param {Object} thread - changed in place
 * @param {Object} stored
 * @returns {boolean} true when somebody else had written: the thread is not what it was
 */
export const take_stored = (thread, stored) => {
	if (revision_of(stored) === thread.synced.revision) return false;

	const messages = as_array(stored.messages);
	const history = as_array(stored.history);
	const own = thread.messages.slice(thread.synced.messages);
	const own_text = new_history(thread.synced.history, thread.history);
	thread.messages = messages.concat(own);
	thread.history = history.concat(own_text);
	thread.synced = {
		revision: revision_of(stored),
		messages: messages.length,
		history: history,
	};

	return true;
}; //end take_stored
