/**
 * A SESSION'S NAVIGATION MAP IS BOUNDED (RC deep audit RCX-135).
 *
 * A list read stores the caller's SQO on the session (passthrough keys and
 * unbounded strings included), and getSession parses the whole map on EVERY
 * later request of that session. Any reader could park ~1 GB there and stall
 * the shared event loop per request. The bound lives at the ONE writer
 * (rewriteSessionSqo) and the ONE parser (getSession): a map past
 * SESSION_SQO_MAX_CHARS is not stored, and a row already past it is dropped
 * unparsed.
 *
 * Driven through the real list read (dispatchRqo, dd_core_api read, the
 * session-save path) and at the store door itself.
 */

import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	createSession,
	destroySession,
	getSession,
	SESSION_DB_PATH,
	SESSION_SQO_MAX_CHARS,
	setSessionSqo,
} from '../../src/core/security/session_store.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'test3';
const OVERSIZED = 'x'.repeat(SESSION_SQO_MAX_CHARS + 1);
const tokens: string[] = [];

function freshSession(): string {
	const token = createSession(-1, 'root', true);
	tokens.push(token);
	return token;
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const warn = console.warn;
	console.warn = () => {};
	try {
		return await run();
	} finally {
		console.warn = warn;
	}
}

afterAll(() => {
	for (const token of tokens) destroySession(token);
});

describe('the store door', () => {
	test('an entry that would push the map past the cap is not stored; a normal one is', async () => {
		const token = freshSession();
		const session = getSession(token);
		if (session === null) throw new Error('no session');
		setSessionSqo(session, 'zz_small', { section_tipo: [SECTION], limit: 10 });
		await quietly(async () =>
			setSessionSqo(session, 'zz_big', { section_tipo: [SECTION], junk: OVERSIZED }),
		);
		const stored = getSession(token)?.sqoSession ?? {};
		expect(Object.keys(stored)).toEqual(['zz_small']);
		expect(session.sqoSession?.zz_big).toBeUndefined();
	});

	test('a row already past the cap (written before the bound) is dropped unparsed', async () => {
		const token = freshSession();
		const db = new Database(SESSION_DB_PATH);
		try {
			db.query('UPDATE sessions SET sqo_session = ? WHERE token_hash = ?').run(
				JSON.stringify({ zz_old: { junk: OVERSIZED } }),
				new Bun.CryptoHasher('sha256').update(token).digest('hex'),
			);
		} finally {
			db.close();
		}
		const warned: string[] = [];
		const realWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warned.push(args.map(String).join(' '));
		};
		try {
			const session = getSession(token);
			expect(session).not.toBe(null);
			expect(session?.sqoSession ?? {}).toEqual({});
			expect(warned.filter((line) => line.includes('oversized sqo_session'))).toHaveLength(1);
			// RCY-386: dropped from the ROW, once — not re-selected and re-logged per request
			const check = new Database(SESSION_DB_PATH, { readonly: true });
			try {
				const row = check
					.query('SELECT sqo_session FROM sessions WHERE token_hash = ?')
					.get(new Bun.CryptoHasher('sha256').update(token).digest('hex')) as {
					sqo_session: string | null;
				};
				expect(row.sqo_session).toBeNull();
			} finally {
				check.close();
			}
			warned.length = 0;
			expect(getSession(token)?.sqoSession ?? {}).toEqual({});
			expect(warned.filter((line) => line.includes('oversized sqo_session'))).toHaveLength(0);
		} finally {
			console.warn = realWarn;
		}
	});
});

describe('through the real list read', () => {
	test('a list read carrying a huge passthrough key stores nothing for that section', async () => {
		const token = freshSession();
		const session = getSession(token);
		const principal = await resolvePrincipal(-1);
		const context = {
			requestId: 'session_sqo_bound',
			clientIp: '127.0.0.1',
			session,
			sessionToken: token,
			csrfCandidate: session?.csrfToken ?? null,
			principal,
		} as unknown as ApiRequestContext;
		const listRead = (junk: string) =>
			quietly(() =>
				dispatchRqo(
					{
						action: 'read',
						dd_api: 'dd_core_api',
						prevent_lock: true,
						source: {
							typo: 'source',
							type: 'section',
							action: 'search',
							model: 'section',
							tipo: SECTION,
							section_tipo: SECTION,
							mode: 'list',
						},
						sqo: { section_tipo: [SECTION], limit: 1, offset: 0, junk },
					} as unknown as Rqo,
					context,
				),
			);
		// CONTROL (non-vacuity): a normal list read IS stored on the session.
		await listRead('small');
		expect((getSession(token)?.sqoSession?.[SECTION] as { junk?: string } | undefined)?.junk).toBe(
			'small',
		);
		// The oversized one is refused at the writer: the stored entry is still the control's.
		await listRead(OVERSIZED);
		expect((getSession(token)?.sqoSession?.[SECTION] as { junk?: string } | undefined)?.junk).toBe(
			'small',
		);
	}, 60_000);
});

describe('an edit read inherits the stored navigation, never its page size (RDA-666)', () => {
	const contextOf = async (token: string) => {
		const session = getSession(token);
		return {
			requestId: 'session_sqo_edit',
			clientIp: '127.0.0.1',
			session,
			sessionToken: token,
			csrfCandidate: session?.csrfToken ?? null,
			principal: await resolvePrincipal(-1),
		} as never;
	};
	const read = async (token: string, source: Record<string, unknown>, sqo = {}) => {
		const { body } = await dispatchRqo(
			{
				action: 'read',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				source: { typo: 'source', action: 'search', section_tipo: SECTION, ...source },
				sqo: { section_tipo: [SECTION], ...sqo },
				// one plain column: the section's own would ask an external service
				show: { ddo_map: [{ tipo: 'test52', section_tipo: SECTION, parent: SECTION }] },
			} as never,
			await contextOf(token),
		);
		const data = (body as { data?: { data?: { typo?: string; entries?: unknown[] }[] } }).data;
		return (data?.data ?? []).find((item) => item.typo === 'sections')?.entries ?? [];
	};

	test('a stored list page of 5 opens ONE record in edit, and still pages the list', async () => {
		const token = freshSession();
		const list = { model: 'section', tipo: SECTION, mode: 'list' };
		expect(await read(token, list, { limit: 5, offset: 0 })).toHaveLength(5);
		expect(await read(token, list)).toHaveLength(5); // CONTROL: the list keeps its page
		expect(await read(token, { ...list, mode: 'edit' })).toHaveLength(1);
	}, 60_000);

	test('a page stored under a component opens ONE row in edit, whatever its request calls itself', async () => {
		const token = freshSession();
		const session = getSession(token);
		if (session === null) throw new Error('no session');
		setSessionSqo(session, 'test52', { section_tipo: [SECTION], limit: 5, offset: 0 });
		const component = { model: 'component_input_text', tipo: 'test52' };
		expect(await read(token, { ...component, mode: 'list' })).toHaveLength(5); // CONTROL
		expect(await read(token, { ...component, mode: 'edit' })).toHaveLength(1);
	}, 60_000);

	test('a component read naming itself a section stores no navigation', async () => {
		const token = freshSession();
		await read(token, { model: 'section', tipo: 'test52', mode: 'list' }, { limit: 5, offset: 0 });
		expect(Object.keys(getSession(token)?.sqoSession ?? {})).not.toContain('test52');
	}, 60_000);
});
