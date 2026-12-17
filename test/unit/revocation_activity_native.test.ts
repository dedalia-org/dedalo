/**
 * THE REVOCATION'S ACTIVITY ROW (security/revocation.ts auditRevocation, 2026-12-10).
 *
 * A revocation that TOOK something (sessions, recovery codes) or FAILED (RCZ-278: driven
 * by a store that throws, with nothing taken) writes one
 * dd42 'LOG OUT' row: WHO = the account that lost its access, `by` = the acting
 * principal read at revoke time, counts only. Nothing taken → no row; a caller that
 * writes its own row (`callerAudits`, the root CLI) → no row.
 *
 * Sessions only (the sqlite store), no user record: the account id is a number the
 * gate picks; the activity rows it causes are swept.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { revokeAccountAccess } from '../../src/core/security/revocation.ts';
import * as sessionMedia from '../../src/core/security/session_media.ts';
import { createSession } from '../../src/core/security/session_store.ts';
import {
	activityMark,
	activityRowsSince,
	sweepSeenActivityRows,
} from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const LOG_OUT = 2;
const ACCOUNT = 900_000_000 + (process.pid % 100_000);
const ADMIN = ACCOUNT + 1;

afterAll(async () => {
	await sweepSeenActivityRows();
});

describe.if(DB_READY)('revocation → Activity LOG OUT row', () => {
	test('sessions taken → one row naming the account, the actor, the counts, the host', async () => {
		createSession(ACCOUNT, 'zzrevoke', false);
		createSession(ACCOUNT, 'zzrevoke', false);
		const mark = await activityMark();
		const outcome = runWithRequestContext(
			{
				principal: { userId: ADMIN, isGlobalAdmin: true, isDeveloper: false },
				session: null,
				requestId: 'revocation_activity',
				clientIp: '198.51.100.4',
			},
			() => revokeAccountAccess(ACCOUNT, 'gate: account deactivated'),
		);
		expect(outcome.sessions).toBe(2);
		await outcome.activity;
		const rows = await activityRowsSince(mark, LOG_OUT, ACCOUNT);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.where).toBe('dd229');
		expect(rows[0]?.host).toBe('198.51.100.4');
		expect(rows[0]?.data).toMatchObject({
			cause: 'revocation',
			reason: 'gate: account deactivated',
			user_id: ACCOUNT,
			by: ADMIN,
			sessions_ended: 2,
			resets_dropped: 0,
			acting_session_kept: false,
			failed: false,
		});
	});

	// RCZ-278: the FAILED arm alone schedules the row — nothing taken (sessions 0, resets 0),
	// the store throwing at the first take. The account's access may still be live, and
	// this row is the only durable trace an operator gets.
	test('a FAILED revocation (nothing taken) → one row, failed: true, the FAILED message', async () => {
		const mark = await activityMark();
		const quiet = spyOn(console, 'error').mockImplementation(() => undefined);
		const broken = spyOn(sessionMedia, 'endUserSessionsDetail').mockImplementation(() => {
			throw new Error('SQLITE_FULL: database or disk is full (gate)');
		});
		let outcome: ReturnType<typeof revokeAccountAccess>;
		let calls = 0;
		try {
			outcome = runWithRequestContext(
				{
					principal: { userId: ADMIN, isGlobalAdmin: true, isDeveloper: false },
					session: null,
					requestId: 'revocation_activity_failed',
					clientIp: '198.51.100.5',
				},
				() => revokeAccountAccess(ACCOUNT, 'gate: store failed'),
			);
			calls = broken.mock.calls.length;
		} finally {
			broken.mockRestore();
			quiet.mockRestore();
		}
		expect(calls).toBe(1);
		expect(outcome).toMatchObject({ failed: true, sessions: 0, resets: 0 });
		await outcome.activity;
		const rows = await activityRowsSince(mark, LOG_OUT, ACCOUNT);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.where).toBe('dd229');
		expect(rows[0]?.host).toBe('198.51.100.5');
		expect(rows[0]?.data).toMatchObject({
			msg: 'Access revocation FAILED',
			cause: 'revocation',
			reason: 'gate: store failed',
			user_id: ACCOUNT,
			by: ADMIN,
			sessions_ended: 0,
			resets_dropped: 0,
			failed: true,
		});
	});

	test('nothing taken → no row; callerAudits → no row', async () => {
		const mark = await activityMark();
		const idle = revokeAccountAccess(ACCOUNT, 'gate: nothing open');
		expect(idle.sessions).toBe(0);
		expect(idle.activity).toBeUndefined();

		createSession(ACCOUNT, 'zzrevoke', false);
		const own = revokeAccountAccess(ACCOUNT, 'gate: caller audits', { callerAudits: true });
		expect(own.sessions).toBe(1);
		expect(own.activity).toBeUndefined();
		expect(await activityRowsSince(mark, LOG_OUT, ACCOUNT)).toEqual([]);
	});
});
