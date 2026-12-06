/**
 * The operator's notification banner reaches the client in ONE wire shape from
 * every door, and a component activation never clears it (RC deep audit RCX-139,
 * WC-2026-12-06-notification-banner-shape).
 *
 * Before: `set_notification` stored a bare string; the environment served that
 * string (the client read `.msg` → "Unknown notification"), and every
 * `update_lock_components_state` answer carried `dedalo_notification: null`, which
 * the client publishes on every component focus/blur — clearing the banner.
 *
 * Both doors are driven for real: buildPageGlobals (the page_globals door) and the
 * update_lock_components_state HANDLER (the poll door), with the state set through
 * setServerState — the per-run scratch state file (test preload), restored after.
 * The client rendering is gated in the browser suite (test_page.js, banner leg).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { utilsApiActions } from '../../src/core/api/handlers/dd_utils_api.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { buildPageGlobals } from '../../src/core/resolve/environment.ts';
import { currentNotification, getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import type { Principal } from '../../src/core/security/permissions.ts';

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const before = getServerState().notification;

afterAll(() => {
	setServerState({ notification: before });
});

/** The caller's own cleanup (no lock created, no record named): the poll the page sends. */
async function lockPoll(): Promise<Record<string, unknown>> {
	const handler = utilsApiActions.update_lock_components_state;
	if (handler === undefined) throw new Error('update_lock_components_state is not registered');
	const answer = await handler(
		{
			dd_api: 'dd_utils_api',
			action: 'update_lock_components_state',
			options: { section_tipo: 'test3', section_id: null, component_tipo: null, action: 'delete_user_section_locks' },
		} as unknown as Rqo,
		{ requestId: `banner-${crypto.randomUUID()}`, clientIp: '127.0.0.1', session: null, csrfCandidate: null, principal: ROOT } as unknown as ApiRequestContext,
	);
	return answer.body as Record<string, unknown>;
}

describe('notification banner: one wire shape, never cleared by activity (RCX-139)', () => {
	test('a set message is served as {msg, class_name} by the environment AND the lock poll', async () => {
		const message = 'Planned downtime at 18:00 <b>today</b>';
		setServerState({ notification: message });
		const expected = { msg: message, class_name: 'warning' };
		expect(currentNotification()).toEqual(expected);
		expect((await buildPageGlobals(null, null)).dedalo_notification).toEqual(expected);
		const poll = await lockPoll();
		expect(poll.ok).toBe(true);
		expect(poll.dedalo_notification).toEqual(expected);
	});

	test('no message (false, empty, blank) is false at both doors — never null, never a bare string', async () => {
		for (const value of [false, '', '   '] as const) {
			setServerState({ notification: value });
			expect((await buildPageGlobals(null, null)).dedalo_notification).toBe(false);
			expect((await lockPoll()).dedalo_notification).toBe(false);
		}
	});
});
