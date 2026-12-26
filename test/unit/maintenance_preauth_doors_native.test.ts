/**
 * MAINTENANCE AND THE PRE-AUTH DOORS (RC deep audit RCX-290, RCX-292) —
 * through the real dispatcher (dispatchRqo → runAuthGates).
 *
 *  - RCX-290: maintenance held sessions but not the anonymous password-reset
 *    doors: confirm_password_reset rewrote dd133 (TM row, revocation) inside the
 *    window maintenance exists to keep write-free. Now an anonymous pre-auth
 *    action that is not declared idempotent is held — DERIVED from
 *    ACTION_IDEMPOTENCY, so a new pre-auth write is held by default. The census
 *    below pins which actions that holds today.
 *  - RCX-292: gate 2b refused EVERY action of a non-root session, so a browser
 *    holding one could neither log in as root nor log out. The caller's own
 *    login/logout passes now; every other action of that session is refused.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
	anonymousOpenUnderMaintenance,
	dispatchRqo,
	MAINTENANCE_OWN_SESSION_ACTIONS,
	NO_LOGIN_ACTIONS,
} from '../../src/core/api/dispatch.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/** A non-root account id no record holds: the gate keys on the session's user id. */
const CURATOR_ID = 987_321;

function contextOf(token: string | null): ApiRequestContext {
	const session = token === null ? null : getSession(token);
	return {
		requestId: 'maintenance_preauth_doors',
		clientIp: '198.51.100.90',
		session,
		sessionToken: token,
		csrfCandidate: session?.csrfToken ?? null,
	} as ApiRequestContext;
}

async function codeOf(actionKey: string, token: string | null, options = {}): Promise<string> {
	const [ddApi, action] = actionKey.split(':') as [string, string];
	const result = await dispatchRqo(
		{ action, dd_api: ddApi, prevent_lock: true, source: {}, options } as unknown as Rqo,
		contextOf(token),
	);
	const body = result.body as { ok?: boolean; error?: { code?: string } };
	return body.ok === false ? String(body.error?.code) : 'ok';
}

async function bodyOf(
	actionKey: string,
	token: string | null,
	options = {},
): Promise<{ ok?: boolean; data?: unknown; error?: { code?: string } } & Record<string, unknown>> {
	const [ddApi, action] = actionKey.split(':') as [string, string];
	const result = await dispatchRqo(
		{ action, dd_api: ddApi, prevent_lock: true, source: {}, options } as unknown as Rqo,
		contextOf(token),
	);
	return result.body as { ok?: boolean; error?: { code?: string } } & Record<string, unknown>;
}

afterEach(() => {
	setServerState({ maintenance_mode: false });
});

describe('RCX-290 — anonymous pre-auth writes are held under maintenance (derived)', () => {
	test('the census: the held pre-auth actions are the password-reset doors', () => {
		const held = [...NO_LOGIN_ACTIONS].filter((key) => !anonymousOpenUnderMaintenance(key)).sort();
		expect(held).toEqual([
			'dd_utils_api:confirm_password_reset',
			'dd_utils_api:request_password_reset',
		]);
	});

	test('every pre-auth action: held ones answer auth.maintenance, open ones reach their handler', async () => {
		setServerState({ maintenance_mode: true });
		// login is tried under root's name: any other one its own handler holds (below)
		const options = {
			username: 'root',
			auth: 'x',
			identifier: 'zz-nobody',
			code: 'x',
			password: 'x',
		};
		for (const key of NO_LOGIN_ACTIONS) {
			const code = await codeOf(key, null, options);
			expect([key, code === 'auth.maintenance']).toEqual([
				key,
				!anonymousOpenUnderMaintenance(key),
			]);
		}
	});

	test('control: with maintenance off the reset doors reach their handler', async () => {
		for (const key of [
			'dd_utils_api:request_password_reset',
			'dd_utils_api:confirm_password_reset',
		]) {
			expect(await codeOf(key, null, { identifier: 'zz-nobody' })).not.toBe('auth.maintenance');
		}
	});
});

describe('RCX-292 — a non-root session keeps its own login and logout under maintenance', () => {
	test('login: maintenance is said as maintenance, never as a wrong password', async () => {
		const attempt = { username: 'zz-no-such-user-5521', auth: 'x' };
		for (const token of [null, createSession(CURATOR_ID, 'zz_curator', false)]) {
			setServerState({ maintenance_mode: true });
			expect(await codeOf('dd_utils_api:login', token, attempt)).toBe('auth.maintenance');
			// control: lifted, the same attempt gets the ambiguous login failure
			setServerState({ maintenance_mode: false });
			expect(await codeOf('dd_utils_api:login', token, attempt)).toBe('auth.login_failed');
		}
	});

	test('quit ends the caller’s own session', async () => {
		const token = createSession(CURATOR_ID, 'zz_curator', false);
		setServerState({ maintenance_mode: true });
		expect(await codeOf('dd_utils_api:quit', token)).not.toBe('auth.maintenance');
		expect(getSession(token)).toBe(null);
	});

	test('the carve-out is PINNED: exactly these four, each reached by a non-root session under maintenance', async () => {
		expect([...MAINTENANCE_OWN_SESSION_ACTIONS].sort()).toEqual([
			'dd_utils_api:change_lang',
			'dd_utils_api:get_login_context',
			'dd_utils_api:login',
			'dd_utils_api:quit',
		]);
		const options: Record<string, object> = {
			'dd_utils_api:login': { username: 'zz-no-such-user-5522', auth: 'x' },
			'dd_utils_api:change_lang': { dedalo_application_lang: 'lg-eng' },
		};
		setServerState({ maintenance_mode: true });
		const outcomes: Record<string, unknown> = {};
		for (const key of MAINTENANCE_OWN_SESSION_ACTIONS) {
			const token = createSession(CURATOR_ID, 'zz_curator', false);
			const body = await bodyOf(key, token, options[key] ?? {});
			outcomes[key] = {
				ok: body.ok,
				code: body.error?.code ?? null,
				session_alive: getSession(token) !== null,
			};
		}
		// Each member reached ITS OWN handler and did its own thing: the read/lang
		// doors answer ok, quit ends the caller's session, login refuses a
		// non-root username in its handler (its activity row and held bucket), as maintenance.
		expect(outcomes).toEqual({
			'dd_utils_api:change_lang': { ok: true, code: null, session_alive: true },
			'dd_utils_api:get_login_context': { ok: true, code: null, session_alive: true },
			'dd_utils_api:login': { ok: false, code: 'auth.maintenance', session_alive: true },
			'dd_utils_api:quit': { ok: true, code: null, session_alive: false },
		});
	});

	test('every other action of that session is still refused (start, an authenticated read)', async () => {
		const token = createSession(CURATOR_ID, 'zz_curator', false);
		setServerState({ maintenance_mode: true });
		for (const key of ['dd_core_api:start', 'dd_utils_api:get_system_info']) {
			expect(MAINTENANCE_OWN_SESSION_ACTIONS.has(key)).toBe(false);
			expect([key, await codeOf(key, token)]).toEqual([key, 'auth.maintenance']);
		}
	});
});
