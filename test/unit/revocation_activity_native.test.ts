/**
 * THE REVOCATION'S ACTIVITY ROW (security/revocation.ts auditRevocation, 2026-12-10).
 *
 * A revocation that TOOK something (sessions, recovery codes) or FAILED writes one
 * dd42 'LOG OUT' row: WHO = the account that lost its access, `by` = the acting
 * principal read at revoke time, counts only. Nothing taken → no row; a caller that
 * writes its own row (`callerAudits`, the root CLI) → no row.
 *
 * Sessions only (the sqlite store), no user record: the account id is a number the
 * gate picks; the activity rows it causes are swept.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { revokeAccountAccess } from '../../src/core/security/revocation.ts';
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
