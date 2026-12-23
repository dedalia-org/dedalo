/**
 * RCY-314 (RCX-287) — a CSRF-EXEMPT action arrives as JSON, through the real HTTP door.
 *
 * The exempt actions (dispatch.ts CSRF_EXEMPT_ACTIONS: login, the recovery doors, the
 * master surfaces…) carry no token because a cross-site page cannot send them. The body
 * door parsed ANY Content-Type, so a cross-site `<form enctype=text/plain>` whose one
 * field spells an RQO reached login and stored the attacker's session in the visitor's
 * browser (login CSRF). THE CLASS, census-driven: EVERY exempt action, sent as each body
 * type a plain cross-site form can produce (or none), is refused `auth.csrf_failed`
 * before its handler runs; the same action as JSON passes the gate (control).
 *
 * RCZ-112/276: the census is the EFFECTIVE token-free set, not the declared one — an
 * anonymous caller (a cross-site POST never carries the Lax session cookie) runs every
 * NO_LOGIN action with no token, so `change_lang` (NO_LOGIN, not exempt) is in it.
 *
 * P3-26 — THE LOGGED-IN HALF, by outcome: with a session and no token, every pre-auth or
 * exempt action is refused `auth.csrf_failed` exactly when `runsWithoutCsrfToken(key, false)`
 * says it is token-checked — the predicate gate 3 calls and the API reference's CSRF column
 * reads. `change_lang` (NO_LOGIN, not exempt) is the case no gate drove before.
 */
import { describe, expect, test } from 'bun:test';
import {
	CSRF_EXEMPT_ACTIONS,
	NO_LOGIN_ACTIONS,
	runsWithoutCsrfToken,
} from '../../src/core/api/dispatch.ts';
import {
	createSession,
	getSession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const CTX = { requestId: 'csrf-exempt-json', startedAt: 0 };
/** What a plain cross-site form can send without a preflight, and no type at all. */
const FORM_TYPES = [
	'text/plain',
	'text/plain;charset=UTF-8',
	'application/x-www-form-urlencoded',
	null,
] as const;

function post(body: string, contentType: string | null): Request {
	const headers: Record<string, string> = {};
	if (contentType !== null) headers['Content-Type'] = contentType;
	return new Request('http://localhost/api/v1/json', { method: 'POST', headers, body });
}

/** Every action an ANONYMOUS caller runs with no token (the gate's census, RCZ-276). */
const TOKEN_FREE = [...new Set([...CSRF_EXEMPT_ACTIONS, ...NO_LOGIN_ACTIONS])];

function rqoFor(actionKey: string): string {
	const [dd_api, action] = actionKey.split(':');
	const options =
		action === 'login'
			? { username: 'zz-csrf-314', auth: 'Wrong-Passw0rd-314' }
			: action === 'change_lang'
				? { dedalo_application_lang: 'lg-spa' }
				: {};
	return JSON.stringify({ dd_api, action, options });
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const [warn, error, log] = [console.warn, console.error, console.log];
	console.warn = () => {};
	console.error = () => {};
	console.log = () => {};
	try {
		return await run();
	} finally {
		console.warn = warn;
		console.error = error;
		console.log = log;
	}
}

async function codeOf(response: Response): Promise<string | undefined> {
	return ((await response.json()) as { error?: { code?: string } }).error?.code;
}

describe.if(DB_READY)('every CSRF-exempt action: a form-shaped body is refused at the gate', () => {
	test('the census is not empty (login and recovery are in it)', () => {
		expect(CSRF_EXEMPT_ACTIONS.has('dd_utils_api:login')).toBe(true);
		expect(CSRF_EXEMPT_ACTIONS.has('dd_utils_api:confirm_password_reset')).toBe(true);
	});

	// RCZ-276: the census is the EFFECTIVE set — every action the dispatcher lets an
	// anonymous caller run without a token is in it (change_lang the member the declared
	// set lacked), and nothing a session's token check still covers is.
	test('the census is the effective token-free set (NO_LOGIN ∪ exempt), change_lang included', () => {
		expect(TOKEN_FREE).toContain('dd_utils_api:change_lang');
		expect(CSRF_EXEMPT_ACTIONS.has('dd_utils_api:change_lang')).toBe(false);
		for (const actionKey of TOKEN_FREE) expect(runsWithoutCsrfToken(actionKey, true)).toBe(true);
		// with a session, a NO_LOGIN action that is not exempt is token-checked (gate 3)
		expect(runsWithoutCsrfToken('dd_utils_api:change_lang', false)).toBe(false);
		expect(runsWithoutCsrfToken('dd_core_api:read', true)).toBe(false);
	});

	for (const actionKey of TOKEN_FREE) {
		test(`${actionKey}: text/plain, form-urlencoded and no type → 403 auth.csrf_failed`, async () => {
			const { handleRequest } = await import('../../src/server.ts');
			for (const type of FORM_TYPES) {
				const response = await quietly(() => handleRequest(post(rqoFor(actionKey), type), CTX));
				expect({ type, status: response.status, code: await codeOf(response) }).toEqual({
					type,
					status: 403,
					code: 'auth.csrf_failed',
				});
				expect(response.headers.get('set-cookie')).toBeNull();
			}
		}, 30_000);
	}

	test('control: the same login as application/json (any case, a charset) reaches the handler', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		for (const type of ['application/json', 'Application/JSON; charset=utf-8']) {
			const response = await quietly(() =>
				handleRequest(post(rqoFor('dd_utils_api:login'), type), CTX),
			);
			expect({ type, code: await codeOf(response) }).toEqual({ type, code: 'auth.login_failed' });
		}
	}, 30_000);

	test('control: an anonymous change_lang as application/json reaches the handler (the login panel)', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const response = await quietly(() =>
			handleRequest(post(rqoFor('dd_utils_api:change_lang'), 'application/json'), CTX),
		);
		expect((await response.json()) as { ok?: boolean }).toMatchObject({ ok: true });
		expect(response.headers.get('set-cookie')).toContain('dedalo_lang=');
	}, 30_000);
});

describe.if(DB_READY)(
	'a LOGGED-IN caller with no token: refused exactly where the predicate checks',
	() => {
		/** A JSON request carrying a root session cookie and, unless one is given, NO token. */
		function loggedIn(body: string, sessionToken: string, csrfToken?: string): Request {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Cookie: `${SESSION_COOKIE}=${sessionToken}`,
			};
			if (csrfToken !== undefined) headers['X-Dedalo-Csrf-Token'] = csrfToken;
			return new Request('http://localhost/api/v1/json', { method: 'POST', headers, body });
		}

		/**
		 * The session stamp: on a success and on the auth.csrf_failed handshake, never on
		 * another refusal (SEC7-006 — a failure envelope hands no token over).
		 */
		type Envelope = {
			ok?: boolean;
			error?: { code?: string };
			csrf_token?: string;
			session_user_id?: number;
		};

		const checked = TOKEN_FREE.filter((key) => !runsWithoutCsrfToken(key, false));
		const exempt = TOKEN_FREE.filter((key) => runsWithoutCsrfToken(key, false));

		test('both halves are populated (change_lang checked, login exempt)', () => {
			expect(checked).toContain('dd_utils_api:change_lang');
			expect(exempt).toContain('dd_utils_api:login');
		});

		for (const actionKey of checked) {
			test(`${actionKey}: a session and no token → 403 auth.csrf_failed (gate 3)`, async () => {
				const { handleRequest } = await import('../../src/server.ts');
				const token = createSession(-1, 'root', true);
				const response = await quietly(() =>
					handleRequest(loggedIn(rqoFor(actionKey), token), CTX),
				);
				const body = (await response.json()) as Envelope;
				expect({
					status: response.status,
					code: body.error?.code,
					sessionUser: body.session_user_id,
				}).toEqual({ status: 403, code: 'auth.csrf_failed', sessionUser: -1 });
			}, 30_000);
		}

		test('control: the same logged-in change_lang WITH its valid token runs (the 403 is the missing token)', async () => {
			const { handleRequest } = await import('../../src/server.ts');
			const token = createSession(-1, 'root', true);
			const csrf = getSession(token)?.csrfToken as string;
			expect(typeof csrf).toBe('string');
			const response = await quietly(() =>
				handleRequest(loggedIn(rqoFor('dd_utils_api:change_lang'), token, csrf), CTX),
			);
			expect((await response.json()) as Envelope).toMatchObject({ ok: true, session_user_id: -1 });
		}, 30_000);

		for (const actionKey of exempt) {
			test(`${actionKey}: a session and no token passes the token gate (exempt)`, async () => {
				const { handleRequest } = await import('../../src/server.ts');
				const token = createSession(-1, 'root', true);
				const response = await quietly(() =>
					handleRequest(loggedIn(rqoFor(actionKey), token), CTX),
				);
				// The token gate let the request through (the checked half shows this same request
				// shape resolves the session): the handler may still refuse on its own terms (the
				// master surfaces answer 403 on a non-master server), but never with the token code.
				const body = (await response.json()) as Envelope;
				expect(body.error?.code).not.toBe('auth.csrf_failed');
				expect(body.session_user_id).toBe(body.ok === true ? -1 : undefined);
				expect(body.csrf_token === undefined).toBe(body.ok !== true);
			}, 30_000);
		}
	},
);
