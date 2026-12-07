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
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { utilsApiActions } from '../../src/core/api/handlers/dd_utils_api.ts';
import { widget as checkConfigWidget } from '../../src/core/area_maintenance/widgets/check_config.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { buildPageGlobals, buildPlainVars } from '../../src/core/resolve/environment.ts';
import {
	currentNotification,
	getServerState,
	setServerState,
} from '../../src/core/resolve/server_state.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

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
			options: {
				section_tipo: 'test3',
				section_id: null,
				component_tipo: null,
				action: 'delete_user_section_locks',
			},
		} as unknown as Rqo,
		{
			requestId: `banner-${crypto.randomUUID()}`,
			clientIp: '127.0.0.1',
			session: null,
			csrfCandidate: null,
			principal: ROOT,
		} as unknown as ApiRequestContext,
	);
	return answer.body as Record<string, unknown>;
}

// check_config's panel read probes the diffusion lang coherence (and the widget registry
// the diffusion server control), opening a pool per diffusion target: acquire the lane's
// suite MariaDB first (PUB-05) so those pools are proved to land there.
beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
}, 120_000); // a cold suite MariaDB lane installs and starts a server

describe('notification banner: one wire shape, never cleared by activity (RCX-139)', () => {
	test('a set message is served as {msg, class_name} by the environment AND the lock poll', async () => {
		const message = 'Planned downtime at 18:00 <b>today</b>';
		setServerState({ notification: message });
		const expected = { msg: message, class_name: 'warning' as const };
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

describe('the blank rule lives in one place (RCX-139 review #5)', () => {
	test('a whitespace-only message is NO message for the writer and every reader', async () => {
		const setNotification = checkConfigWidget.apiActions?.set_notification;
		if (setNotification === undefined)
			throw new Error('check_config.set_notification is not registered');
		for (const blank of ['   ', '\t\n', '', true] as const) {
			await setNotification({ value: blank } as never, {} as never);
			expect(getServerState().notification, `stored for ${JSON.stringify(blank)}`).toBe(false);
			expect(currentNotification()).toBe(false);
			expect(buildPlainVars(null, null).DEDALO_NOTIFICATION).toBe(null);
			const status = await checkConfigWidget.getValue?.({} as never, {} as never);
			const payload = (status as { data: { runtime_mode: { notification: boolean } } }).data;
			expect(payload.runtime_mode.notification).toBe(false);
		}
		// CONTROL: a real message is set for all of them
		await setNotification({ value: ' Downtime ' } as never, {} as never);
		expect(getServerState().notification).toBe(' Downtime ');
		expect(buildPlainVars(null, null).DEDALO_NOTIFICATION).toBe(' Downtime ');
		const status = await checkConfigWidget.getValue?.({} as never, {} as never);
		expect(
			(status as { data: { runtime_mode: { notification: boolean } } }).data.runtime_mode
				.notification,
		).toBe(true);
	});
});

describe('every door that emits dedalo_notification serves currentNotification() (review #8)', () => {
	const REPO_ROOT = join(import.meta.dir, '..', '..');
	const stripComments = (src: string): string =>
		src
			.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
			.split('\n')
			.map((line) => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
			.join('\n');
	// EVERY mention of the name in code (comments stripped) is a site — a quoted
	// key, a shorthand `{ dedalo_notification }`, a computed key, an assignment, a
	// string — and every site must be the ONE exact form (S3 #9: matching only
	// `name: value` let a shorthand or a quoted key dodge the census).
	const MENTION = /\bdedalo_notification\b/g;
	// the WHOLE value: the call, then the end of the property (`,` or `}`, across
	// whitespace and newlines) — `currentNotification() + x` or `?? null` is another value
	const EXACT = /^dedalo_notification\s*:\s*currentNotification\(\)\s*[,}]/;
	const violations = (source: string): string[] => {
		const out: string[] = [];
		for (const match of source.matchAll(MENTION)) {
			const at = match.index ?? 0;
			const before = source[at - 1] ?? '';
			const exact = !/[\w.'"`[$]/.test(before) && EXACT.test(source.slice(at));
			if (!exact) out.push(source.slice(Math.max(0, at - 12), at + 48).replace(/\s+/g, ' '));
		}
		return out;
	};
	const mentions = (source: string): number => [...source.matchAll(MENTION)].length;

	test('derived census over src/: every mention is `dedalo_notification: currentNotification()`', () => {
		let sites = 0;
		const wrong: string[] = [];
		for (const file of new Glob('src/**/*.ts').scanSync({ cwd: REPO_ROOT })) {
			const source = stripComments(readFileSync(join(REPO_ROOT, file), 'utf8'));
			sites += mentions(source);
			for (const v of violations(source)) wrong.push(`${file}: ${v}`);
		}
		expect(sites).toBeGreaterThanOrEqual(2);
		expect(wrong).toEqual([]);
	});

	test('controls: every dodge is seen, a comment is ignored, the exact form passes', () => {
		const seen = (src: string) => violations(stripComments(src)).length;
		expect(seen('extend: { dedalo_notification: null }')).toBe(1);
		expect(seen('const a = { dedalo_notification: getServerState().notification, x: 1 }')).toBe(1);
		expect(seen('const dedalo_notification = x; return { dedalo_notification }')).toBe(2);
		expect(seen("return { 'dedalo_notification': null }")).toBe(1);
		expect(seen('return { "dedalo_notification": currentNotification() }')).toBe(1);
		expect(seen("return { ['dedalo_notification']: null }")).toBe(1);
		expect(seen('body.dedalo_notification = null')).toBe(1);
		expect(seen('// dedalo_notification: null')).toBe(0);
		expect(mentions(stripComments('// dedalo_notification: null'))).toBe(0);
		expect(seen('{ dedalo_notification: currentNotification() }')).toBe(0);
		expect(seen('{ ...lockFields, dedalo_notification : currentNotification() }')).toBe(0);
		expect(seen('{ dedalo_notification: currentNotification(),\n x: 1 }')).toBe(0);
		expect(seen('{ dedalo_notification: currentNotification()\n}')).toBe(0);
		expect(seen("{ dedalo_notification: currentNotification() + ' x' }")).toBe(1);
		expect(seen('{ dedalo_notification: currentNotification() ?? null }')).toBe(1);
		expect(seen('{ dedalo_notification: currentNotification().msg }')).toBe(1);
		expect(seen('{ dedalo_notification: currentNotification()\n\t\t?? null }')).toBe(1);
	});
});
