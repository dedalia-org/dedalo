/**
 * THE BODY-CAP SESSION PROBE IS READ-ONLY AND AGREES WITH getSession
 * (RCX-001 / D2; 712d168dc7 slices review S2 #2/#5/#12).
 *
 * The API body door picks its byte cap from `bodyCallerClass` BEFORE it reads a
 * body, through `sessionTokenIsLive` — a probe that must (a) never refresh
 * `last_seen` nor destroy an expired row (a refused or timed-out body must not
 * keep an idle session alive), and (b) answer exactly what `getSession` would,
 * for every liveness state, or a dead session would get the authenticated cap.
 *
 * Measured on the store's own clocks (sessionClocksForTests), over a matrix of
 * live / idle-expired / absolute-expired / destroyed / absent tokens; the probe
 * is asked FIRST (getSession destroys an expired row). Through the real door
 * too: an oversize anonymous-capped body refused for a live session's cookie
 * leaves its `last_seen` where it was.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { readNumber } from '../../src/config/readers.ts';
import { bodyCallerClass } from '../../src/core/security/session_gate.ts';
import {
	ageSessionForTests,
	createSession,
	destroySession,
	getSession,
	SESSION_COOKIE,
	SESSION_IDLE_TTL_SECONDS,
	sessionClocksForTests,
	sessionTokenIsLive,
} from '../../src/core/security/session_store.ts';

const ABSOLUTE_TTL = readNumber('SESSION_ABSOLUTE_TTL_SECONDS');
const tokens: string[] = [];
afterAll(() => {
	for (const token of tokens) destroySession(token);
});

function session(): string {
	const token = createSession(-1, 'root', true);
	tokens.push(token);
	return token;
}

/** The liveness matrix: each state built on a fresh row. */
const STATES: Record<string, () => string> = {
	live: () => session(),
	'live, idle just inside the TTL': () => {
		const token = session();
		ageSessionForTests(token, { lastSeenSecondsAgo: SESSION_IDLE_TTL_SECONDS - 60 });
		return token;
	},
	'idle-expired': () => {
		const token = session();
		ageSessionForTests(token, { lastSeenSecondsAgo: SESSION_IDLE_TTL_SECONDS + 60 });
		return token;
	},
	'absolute-expired (still in use)': () => {
		const token = session();
		ageSessionForTests(token, { createdSecondsAgo: ABSOLUTE_TTL + 60, lastSeenSecondsAgo: 1 });
		return token;
	},
	destroyed: () => {
		const token = session();
		destroySession(token);
		return token;
	},
	absent: () => 'no-such-session-token',
};

describe('the body-cap session probe', () => {
	test('the absolute TTL is configured, so the absolute leg discriminates', () => {
		expect(ABSOLUTE_TTL).toBeGreaterThan(0);
	});

	for (const [state, build] of Object.entries(STATES)) {
		test(`${state}: the probe answers what getSession answers, and touches nothing`, () => {
			const token = build();
			const before = sessionClocksForTests(token);
			const probed = sessionTokenIsLive(token);
			const cookieClass = bodyCallerClass(`${SESSION_COOKIE}=${token}`);
			// read-only: the row is exactly as it was (no last_seen touch, no destroy)
			expect(sessionClocksForTests(token)).toEqual(before);
			// agreement: asked AFTER the probe, since getSession destroys an expired row
			const live = getSession(token) !== null;
			expect(probed).toBe(live);
			expect(cookieClass).toBe(live ? 'live' : 'dead');
		});
	}

	test('a body REFUSED at the door does not refresh the session it carried', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const token = session();
		ageSessionForTests(token, { lastSeenSecondsAgo: 600 });
		const before = sessionClocksForTests(token);
		const response = await handleRequest(
			new Request('http://localhost/api/v1/json', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					cookie: `${SESSION_COOKIE}=${token}`,
					'Content-Length': String(512 * 1024 * 1024),
				},
				body: new ReadableStream<Uint8Array>({
					pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
				}),
				// @ts-expect-error — duplex is required by the fetch spec for a stream body
				duplex: 'half',
			}),
			{ requestId: 'liveness-probe', startedAt: 0 },
		);
		expect(((await response.json()) as { error?: { code?: string } }).error?.code).toBe(
			'request.body_too_large',
		);
		expect(sessionClocksForTests(token)).toEqual(before);
	});
});
