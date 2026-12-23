// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global */
/*eslint no-undef: "error"*/

/**
 * PUSH_WAIT
 * What the panel does after push_apis answers `running` (C8 S1 F2: "Push started
 * and still running after 60 s … reload this panel" — the push took 2.5 minutes
 * and the operator was left to reload by hand until it showed).
 *
 * A FIRST push of a release is long by nature: the work system installs the v2
 * API's dependencies and packs them, and the host unpacks some 40 000 files
 * before it boots the release once on a scratch port (measured on the campaign
 * VMs: 82 s + 66 s). The server cannot hold one request that long (its idle
 * timeout), so it answers `running` after a bounded wait and the round goes on.
 * This module keeps the promise the old sentence handed to the operator: it
 * re-reads the widget value until `api_lockstep.running` is false, then reads
 * the outcome from the rows the push recorded (each host and API's last push).
 *
 * apply_rules and rollback_api answer the same way when the host takes minutes: the
 * round is read on the host's own row (`rules_apply`, `rollback`), by the same poll.
 *
 * No imports: the pure readers are unit-tested from test/unit
 * (publication_host_push_wait_client.test.ts).
 */

/** Between two reads of the widget value. */
export const PUSH_POLL_MS = 5 * 1000;
/** After this the wait stops and says so: a v2 dependency build is bounded at 10 min, an agent install at 15. */
export const PUSH_WAIT_MAX_MS = 30 * 60 * 1000;
/** The same for a host round: above the engine's own waits (nginx map then include; a rollback). */
export const RULES_WAIT_MAX_MS = 40 * 60 * 1000;

/**
 * PUSH_ENDED
 * Pure: has the push this value reports ended? true / false, or null when the
 * value cannot say (a failed read, a server without `running`): the caller
 * keeps waiting on a failed read and gives up on a server that never says.
 * @param {Object|null|undefined} value - the widget value
 * @returns {boolean|null}
 */
export const push_ended = function (value) {
	const running = value?.api_lockstep?.running;
	return typeof running === 'boolean' ? !running : null;
}; //end push_ended

/**
 * PUSH_OUTCOME
 * Pure: what the ended push left, for one host (or every host when
 * `host_name` is null) — `ok` only when nothing was refused and every API the
 * host serves is in step with the engine's release; each line names the host,
 * the API, the recorded last push and, for a failure, the engine's sentence.
 * @param {Object|null|undefined} panel - value.api_lockstep
 * @param {string|null} host_name
 * @returns {{state: 'ok'|'failed', text: string}}
 */
export const push_outcome = function (panel, host_name) {
	if (panel?.refused) {
		return { state: 'failed', text: `Nothing was pushed: ${panel.refused}` };
	}
	const rows = (Array.isArray(panel?.rows) ? panel.rows : []).filter(
		(row) => row && row.state !== 'not_served' && (host_name === null || row.host === host_name),
	);
	if (rows.length === 0) {
		return { state: 'failed', text: 'The push ended and recorded nothing for this host.' };
	}
	const lines = rows.map((row) => {
		const pushed = row.last_push || {};
		const head = `${row.host} · ${row.api}: ${pushed.state || 'not pushed'} ${pushed.release || ''}`.trim();
		const why = row.state === 'ok' ? '' : ` — ${row.last_push_reason || pushed.error || row.state}`;
		return head + why;
	});
	return {
		state: rows.every((row) => row.state === 'ok') ? 'ok' : 'failed',
		text: lines.join('\n'),
	};
}; //end push_outcome

/**
 * HOST_ROUND
 * Pure: the host row's last round of one kind (`rules_apply` | `rollback`), or null (a
 * failed read, a host no longer listed, a server restarted meanwhile: it forgets the round).
 * @param {Object|null|undefined} value - the widget value
 * @param {string} host_name
 * @param {'rules_apply'|'rollback'} field
 * @returns {{state: 'running'|'ok'|'failed', text?: string}|null}
 */
export const host_round = function (value, host_name, field) {
	const hosts = Array.isArray(value?.hosts) ? value.hosts : [];
	return hosts.find((host) => host?.name === host_name)?.[field] ?? null;
}; //end host_round

/**
 * WAIT_FOR_PUSH
 * Re-reads the widget value every `poll_ms` until the round ended or `max_ms`
 * passed. `ended(value)` reads it: a push by default (push_ended).
 * `on_tick(elapsed_ms)` runs before each wait (the caller shows the
 * elapsed time). A failed read is one missed tick, never the end: one that
 * throws, or one that resolves without a value or with `self.read_error` set
 * (area_maintenance get_value: a failed request never throws).
 * @param {Object} self - the widget instance (get_value)
 * @param {{ended?: function, on_tick?: function, poll_ms?: number, max_ms?: number, sleep?: function}} [options]
 * @returns {Promise<{ended: boolean, value: Object|null, elapsed_ms: number}>}
 */
export const wait_for_push = async function (self, options = {}) {
	const poll_ms = options.poll_ms ?? self.push_poll_ms ?? PUSH_POLL_MS;
	const max_ms = options.max_ms ?? self.push_wait_max_ms ?? PUSH_WAIT_MAX_MS;
	const read_ended = options.ended ?? push_ended;
	const sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
	let elapsed_ms = 0;
	while (elapsed_ms < max_ms) {
		if (typeof options.on_tick === 'function') options.on_tick(elapsed_ms);
		await sleep(poll_ms);
		elapsed_ms += poll_ms;
		let value = null;
		try {
			value = await self.get_value();
		} catch (error) {
			console.error('publication_hosts: reading the push state failed:', error);
			continue;
		}
		// get_value does not throw on a failed request: it resolves without data and leaves the
		// ApiError on read_error. Either is a missed tick, never "a server that does not say".
		if (self.read_error != null || value == null) {
			console.error('publication_hosts: reading the push state failed:', self.read_error);
			continue;
		}
		const ended = read_ended(value);
		if (ended === true) return { ended: true, value: value, elapsed_ms: elapsed_ms };
		// a server that does not say whether a push runs: nothing to wait on
		if (ended === null) return { ended: false, value: value, elapsed_ms: elapsed_ms };
	}
	return { ended: false, value: null, elapsed_ms: elapsed_ms };
}; //end wait_for_push

/**
 * FOLLOW_PUSH
 * The whole follow-up of a `running` answer: wait, then the outcome. While it
 * waits `show(text)` gets the elapsed time; a wait that gives up says the push
 * goes on and where its outcome will be.
 * @param {Object} self
 * @param {string|null} host_name
 * @param {function(string): void} show
 * @returns {Promise<{state: 'ok'|'failed'|'running', text: string}>}
 */
export const follow_push = async function (self, host_name, show) {
	const waited = await wait_for_push(self, {
		on_tick: (elapsed_ms) =>
			show(
				`Still running: ${Math.round(elapsed_ms / 1000)} s. A first push of a release builds the API's dependencies and copies them to the host: it takes minutes. This panel shows the outcome when it ends.`,
			),
	});
	if (!waited.ended) {
		return {
			state: 'running',
			text: `Still running after ${Math.round(waited.elapsed_ms / 1000)} s, and this panel stopped waiting. The push goes on: its outcome is recorded per host and API (Publication APIs, Last push), shown when this panel is reloaded.`,
		};
	}
	const outcome = push_outcome(waited.value?.api_lockstep, host_name);
	return {
		state: outcome.state,
		text: `Ended after ${Math.round(waited.elapsed_ms / 1000)} s more.\n${outcome.text}`,
	};
}; //end follow_push

/** What each round waits for on the host, and where to look when this panel stopped waiting. */
const ROUND_WAITS = {
	rules_apply: {
		running: 'The host waits for its web server.',
		lost: "The host's own row shows which media rules it holds.",
	},
	rollback: {
		running: 'The host tries the previous release, restarts the API and checks it.',
		lost: "The host's own row shows which release each API serves.",
	},
};

/**
 * FOLLOW_ROUND
 * The follow-up of an apply_rules or rollback_api answered `running`, as follow_push: wait,
 * then the sentence the round ended with.
 * @param {Object} self
 * @param {string} host_name
 * @param {function(string): void} show
 * @param {'rules_apply'|'rollback'} field
 * @returns {Promise<{state: 'ok'|'failed'|'running', text: string}>}
 */
const follow_round = async function (self, host_name, show, field) {
	const waits = ROUND_WAITS[field];
	const waited = await wait_for_push(self, {
		max_ms: self.push_wait_max_ms ?? RULES_WAIT_MAX_MS,
		ended: (value) => {
			const round = host_round(value, host_name, field);
			return round === null ? null : round.state !== 'running';
		},
		on_tick: (elapsed_ms) =>
			show(
				`Still running: ${Math.round(elapsed_ms / 1000)} s. ${waits.running} This panel shows the outcome when it ends.`,
			),
	});
	if (!waited.ended) {
		return {
			state: 'running',
			text: `The outcome was not read after ${Math.round(waited.elapsed_ms / 1000)} s, and this panel stopped waiting. ${waits.lost}`,
		};
	}
	const round = host_round(waited.value, host_name, field);
	return {
		state: round.state,
		text: `Ended after ${Math.round(waited.elapsed_ms / 1000)} s more.\n${round.text}`,
	};
}; //end follow_round

/** The follow-up of an apply_rules answered `running`. */
export const follow_rules = (self, host_name, show) =>
	follow_round(self, host_name, show, 'rules_apply');

/** The follow-up of a rollback_api answered `running`. */
export const follow_rollback = (self, host_name, show) =>
	follow_round(self, host_name, show, 'rollback');

// @license-end
