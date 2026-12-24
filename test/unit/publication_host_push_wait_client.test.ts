/**
 * THE PANEL WAITS FOR A PUSH THAT OUTLIVES ITS BOUNDED ANSWER (C8 S1 F2).
 *
 * Measured 2026-11-30 (Ubuntu 24.04, journal of the agent): First use's push answered "still
 * running after 60 s … reload this panel" and ended 2.5 minutes after it began — 82 s on the work
 * system (the v2 dependencies installed and packed) + 67.6 s in the agent's release.install (some
 * 40 000 files unpacked; the scratch boot itself took under a second). That is what a FIRST push
 * of a release costs; the defect was handing the wait to the operator.
 *
 * client/…/publication_hosts/js/push_wait.js: `push_ended` reads api_lockstep.running,
 * `push_outcome` reads what the ended round recorded, `wait_for_push` polls. Held here with a
 * counted clock (no timer); the browser suite (test_publication_host_setup.js) holds the DOM side.
 */
import { describe, expect, test } from 'bun:test';
import {
	follow_push,
	follow_rollback,
	follow_rules,
	PUSH_POLL_MS,
	PUSH_WAIT_MAX_MS,
	push_ended,
	push_outcome,
	wait_for_push,
} from '../../client/dedalo/core/area_maintenance/widgets/publication_hosts/js/push_wait.js';

const panel = (
	running: boolean | undefined,
	rows: unknown[] = [],
	refused: string | null = null,
) => ({
	api_lockstep: { running, refused, rows },
});
const row = (
	host: string,
	api: string,
	state: string,
	last_push: unknown,
	reason: string | null = null,
) => ({
	host,
	api,
	state,
	last_push,
	last_push_reason: reason,
});
const OK = { state: 'ok', release: '7.0.0_abc1234', error: null, at: 'T' };

/**
 * A failed read AS THE REAL get_value MAKES IT (area_maintenance.js): data_manager.request never
 * throws — the read resolves null (no response data) and leaves its ApiError on `read_error`.
 */
const FAILED_READ = Symbol('failed read');

/** A widget whose reads are scripted; `sleep` is counted, never waited. */
function widget(reads: Array<unknown | Error>) {
	const slept: number[] = [];
	let asked = 0;
	const self: { read_error: unknown; get_value: () => Promise<unknown> } = {
		read_error: null,
		get_value: async () => {
			asked += 1;
			const next = reads.shift();
			if (next instanceof Error) throw next;
			if (next === FAILED_READ) {
				self.read_error = { code: 'client.network', message: 'network' };
				return null;
			}
			self.read_error = null;
			return next;
		},
	};
	return {
		slept,
		asked: () => asked,
		self,
		sleep: async (ms: number) => {
			slept.push(ms);
		},
	};
}

describe('push_ended: only the server says whether a push runs', () => {
	test('running true → not ended; false → ended; a value that does not say → null', () => {
		expect(push_ended(panel(true))).toBe(false);
		expect(push_ended(panel(false))).toBe(true);
		for (const silent of [panel(undefined), {}, null, undefined, { api_lockstep: null }]) {
			expect(push_ended(silent as never)).toBeNull();
		}
	});
});

describe('push_outcome: what the ended round recorded', () => {
	test("ok only when every API the host serves is in step; one host's rows only; not_served is no line", () => {
		const rows = [
			row('pub_a', 'v2', 'ok', OK),
			row('pub_a', 'v1', 'not_served', null),
			row(
				'pub_b',
				'v2',
				'failed',
				{ state: 'failed', release: 'r', error: 'code:x' },
				'The host refused it.',
			),
		];
		expect(push_outcome(panel(false, rows).api_lockstep, 'pub_a')).toEqual({
			state: 'ok',
			text: 'pub_a · v2: ok 7.0.0_abc1234',
		});
		const all = push_outcome(panel(false, rows).api_lockstep, null);
		expect(all.state).toBe('failed');
		expect(all.text).toBe(
			'pub_a · v2: ok 7.0.0_abc1234\npub_b · v2: failed r — The host refused it.',
		);
	});

	test('MUTATION: a refusal, a mismatch, a recorded failure without a sentence, and no row at all are never ok', () => {
		expect(
			push_outcome(panel(false, [row('a', 'v2', 'ok', OK)], 'drift').api_lockstep, 'a'),
		).toEqual({
			state: 'failed',
			text: 'Nothing was pushed: drift',
		});
		expect(push_outcome(panel(false, [row('a', 'v2', 'mismatch', OK)]).api_lockstep, 'a')).toEqual({
			state: 'failed',
			text: 'a · v2: ok 7.0.0_abc1234 — mismatch',
		});
		expect(
			push_outcome(
				panel(false, [
					row('a', 'v2', 'failed', { state: 'failed', release: null, error: 'code:x' }),
				]).api_lockstep,
				'a',
			).text,
		).toBe('a · v2: failed — code:x');
		expect(
			push_outcome(panel(false, [row('a', 'v2', 'unknown', null)]).api_lockstep, 'a').text,
		).toBe('a · v2: not pushed — unknown');
		for (const empty of [panel(false, []).api_lockstep, null, undefined]) {
			expect(push_outcome(empty as never, 'a').state).toBe('failed');
		}
		expect(push_outcome(panel(false, [row('b', 'v2', 'ok', OK)]).api_lockstep, 'a').state).toBe(
			'failed',
		);
	});
});

describe('wait_for_push: polls until the server says the push ended', () => {
	test('reads again every poll until running is false; each tick is told the elapsed time first', async () => {
		const ended = panel(false, [row('a', 'v2', 'ok', OK)]);
		const w = widget([panel(true), panel(true), ended, panel(true)]);
		const ticks: number[] = [];
		const waited = await wait_for_push(w.self, {
			sleep: w.sleep,
			on_tick: (elapsed: number) => ticks.push(elapsed),
		});
		expect(waited).toEqual({ ended: true, value: ended, elapsed_ms: 3 * PUSH_POLL_MS });
		expect(w.asked()).toBe(3);
		expect(w.slept).toEqual([PUSH_POLL_MS, PUSH_POLL_MS, PUSH_POLL_MS]);
		expect(ticks).toEqual([0, PUSH_POLL_MS, 2 * PUSH_POLL_MS]);
	});

	test('MUTATION: a read that throws is a missed tick, never the end', async () => {
		const ended = panel(false);
		const w = widget([new Error('network'), panel(true), ended]);
		const waited = await wait_for_push(w.self, { sleep: w.sleep, poll_ms: 10 });
		expect(waited).toEqual({ ended: true, value: ended, elapsed_ms: 30 });
	});

	// Review 5efca2cddb..1f2927897d #3: the real get_value does not throw on a failed read (it
	// resolves null and sets read_error), so the first failed poll ended the wait as "a server that
	// does not say".
	test('MUTATION: a read that FAILS as the real one does (null + read_error) is a missed tick, never the end', async () => {
		const ended = panel(false);
		const w = widget([FAILED_READ, panel(true), FAILED_READ, ended]);
		const waited = await wait_for_push(w.self, { sleep: w.sleep, poll_ms: 10 });
		expect(waited).toEqual({ ended: true, value: ended, elapsed_ms: 40 });
		expect(w.asked()).toBe(4);
	});

	test('MUTATION: a read that resolves with no value at all (no read_error) is a missed tick too — only a value that lacks running ends the wait', async () => {
		const ended = panel(false);
		const w = widget([null, undefined, ended]);
		const waited = await wait_for_push(w.self, { sleep: w.sleep, poll_ms: 10 });
		expect(waited).toEqual({ ended: true, value: ended, elapsed_ms: 30 });
	});

	test('MUTATION: a value left stale by a failed read is not trusted — read_error alone makes the tick a miss', async () => {
		// a widget whose failed read still hands back some value: the error decides, not the value
		const ended = panel(false);
		const w = widget([panel(undefined), ended]);
		const self = { ...w.self, read_error: null as unknown };
		let first = true;
		self.get_value = async () => {
			const value = await w.self.get_value();
			self.read_error = first ? { code: 'client.network' } : null;
			first = false;
			return value;
		};
		const waited = await wait_for_push(self, { sleep: w.sleep, poll_ms: 10 });
		expect(waited).toEqual({ ended: true, value: ended, elapsed_ms: 20 });
	});

	test('MUTATION: bounded — it stops at max_ms and does not claim the push ended', async () => {
		const w = widget(Array.from({ length: 50 }, () => panel(true)));
		const waited = await wait_for_push(w.self, { sleep: w.sleep, poll_ms: 10, max_ms: 40 });
		expect(waited).toEqual({ ended: false, value: null, elapsed_ms: 40 });
		expect(w.asked()).toBe(4);
		// the default bound covers a dependency build plus an agent install: publication_host_timeout_nesting
		expect(PUSH_WAIT_MAX_MS).toBeGreaterThanOrEqual(35 * 60 * 1000);
	});

	test('MUTATION: a server that does not say whether a push runs is not waited on, and not read as ended', async () => {
		const silent = panel(undefined);
		const w = widget([silent, panel(false)]);
		const waited = await wait_for_push(w.self, { sleep: w.sleep, poll_ms: 10 });
		expect(waited).toEqual({ ended: false, value: silent, elapsed_ms: 10 });
		expect(w.asked()).toBe(1);
	});
});

describe('follow_push: the wait, then the outcome — or the truth that it is still going', () => {
	test("ended: the host's outcome and how long it took; while waiting, the elapsed time is shown", async () => {
		const w = widget([panel(true), panel(false, [row('a', 'v2', 'ok', OK)])]);
		const shown: string[] = [];
		const self = { ...w.self, push_poll_ms: 1000 };
		const original = globalThis.setTimeout;
		// follow_push takes no sleep seam: the real timer is replaced for this leg only
		globalThis.setTimeout = ((fn: () => void) => original(fn, 0)) as never;
		try {
			const outcome = await follow_push(self, 'a', (text: string) => shown.push(text));
			expect(outcome).toEqual({
				state: 'ok',
				text: 'Ended after 2 s more.\na · v2: ok 7.0.0_abc1234',
			});
			expect(shown.map((text) => text.split('.')[0])).toEqual([
				'Still running: 0 s',
				'Still running: 1 s',
			]);
			const gaveUp = await follow_push(
				{ get_value: async () => panel(true), push_poll_ms: 1000, push_wait_max_ms: 2000 },
				'a',
				() => {},
			);
			expect(gaveUp.state).toBe('running');
			expect(gaveUp.text).toContain('Still running after 2 s');
			expect(gaveUp.text).toContain('The push goes on');
		} finally {
			globalThis.setTimeout = original;
		}
	});
});

describe('follow_rules: an apply_rules that outlived its bounded answer', () => {
	const hosts = (rules_apply: unknown) => ({
		hosts: [{ name: 'other' }, { name: 'a', rules_apply }],
	});
	const follow = (reads: Array<unknown | Error>, shown: string[] = []) => {
		const w = widget(reads);
		return follow_rules(
			{ ...w.self, get_value: w.self.get_value, push_poll_ms: 1 },
			'a',
			(t: string) => shown.push(t),
		);
	};

	test('waits while the host row says running, then tells how the round ended', async () => {
		const shown: string[] = [];
		const running = hosts({ state: 'running' });
		const ok = await follow(
			[running, new Error('network'), hosts({ state: 'ok', text: 'OK. Applied.' })],
			shown,
		);
		expect(ok.state).toBe('ok');
		expect(ok.text).toEndWith('OK. Applied.');
		expect(shown).toHaveLength(3);
		const failed = await follow([running, hosts({ state: 'failed', text: 'Error. Refused.' })]);
		expect(failed).toMatchObject({ state: 'failed' });
		expect(failed.text).toEndWith('Error. Refused.');
	});

	test('RDA-838: a rollback is followed on its own field of the row', async () => {
		const row = (rollback: unknown) => ({ hosts: [{ name: 'a', rules_apply: null, rollback }] });
		const w = widget([row({ state: 'running' }), row({ state: 'ok', text: 'OK. Rolled back.' })]);
		const answer = await follow_rollback(
			{ ...w.self, get_value: w.self.get_value, push_poll_ms: 1 },
			'a',
			() => {},
		);
		expect(answer).toMatchObject({ state: 'ok' });
		expect(answer.text).toEndWith('OK. Rolled back.');
	});

	test('MUTATION: a round the server no longer knows is never told as an outcome', async () => {
		for (const gone of [hosts(null), { hosts: [] }]) {
			const answer = await follow([hosts({ state: 'running' }), gone]);
			expect(answer.state).toBe('running');
			expect(answer.text).toContain('The outcome was not read');
		}
	});
});
