/**
 * RCD-09 residual — an Activity row (dd542) NEVER stores an empty dd544 host.
 *
 * The scopes that open their own request context (reconcile scheduler, RAG
 * image/embed source, read_floor, media jobs, export grid) carry
 * `clientIp: ''` (stdio MCP already sets 'unknown' itself) — "no client". Before this gate the empty string passed
 * through hostFromClientIp (`?? 'unknown'` catches only null/undefined) and the
 * row stored dd544 = '' — an IP column that says nothing, spelled differently
 * from the CLI/script rows ('unknown', delete_door / create_record docs).
 *
 * The law is held at ONE place — logActivity normalizes entry.host through
 * hostFromClientIp — so every emitter, including the ones that pass a host
 * literally, stores the same marker (UNKNOWN_ACTIVITY_HOST).
 *
 * Legs: the pure mapping; logActivity with a blank host; and the OUTCOME door —
 * createSectionRecord (the NEW emitter) inside a scheduler-shaped scope
 * (`clientIp: ''`) stores 'unknown'. Scratch: one test3 record + the rows this
 * file appended, deleted in afterAll.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	hostFromClientIp,
	logActivity,
	UNKNOWN_ACTIVITY_HOST,
} from '../../src/core/api/handlers/activity_log.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const USER_ID = -1;
const MARK = `__rcd09_host_${process.pid}_${Date.now()}__`;

const activityIds: number[] = [];
let recordId = 0;

async function hostsOf(where: string, params: unknown[]): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id, string->'dd544'->0->>'value' AS host FROM matrix_activity
		 WHERE section_tipo = 'dd542' AND ${where}`,
		params,
	)) as { section_id: number; host: string | null }[];
	activityIds.push(...rows.map((row) => Number(row.section_id)));
	return rows.map((row) => String(row.host));
}

afterAll(async () => {
	if (recordId > 0) await cleanScratchRecord(SECTION, recordId, TABLE);
	for (const id of activityIds) {
		await sql.unsafe(
			`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id = $1`,
			[id],
		);
	}
});

describe('activity host marker (RCD-09 residual)', () => {
	test('the marker is the spelling CLI/script rows already use', () => {
		expect(UNKNOWN_ACTIVITY_HOST).toBe('unknown');
	});

	test('hostFromClientIp: absent or blank → the marker; loopback → localhost; else verbatim', () => {
		expect(hostFromClientIp(undefined)).toBe(UNKNOWN_ACTIVITY_HOST);
		expect(hostFromClientIp(null)).toBe(UNKNOWN_ACTIVITY_HOST);
		expect(hostFromClientIp('')).toBe(UNKNOWN_ACTIVITY_HOST);
		expect(hostFromClientIp('   ')).toBe(UNKNOWN_ACTIVITY_HOST);
		expect(hostFromClientIp('127.0.0.1')).toBe('localhost');
		expect(hostFromClientIp('::1')).toBe('localhost');
		expect(hostFromClientIp('203.0.113.7')).toBe('203.0.113.7');
		expect(hostFromClientIp('cli')).toBe('cli');
		expect(hostFromClientIp('localhost')).toBe('localhost');
	});

	test('logActivity stores the marker for a blank host; a real host verbatim (control)', async () => {
		const entry = (suffix: string, host: string) => ({
			what: 'NEW',
			tipo: SECTION,
			userId: USER_ID,
			host,
			data: { msg: `${MARK}${suffix}`, section_id: 1 },
		});
		await logActivity(entry('empty', ''));
		await logActivity(entry('blank', ' \t'));
		await logActivity(entry('real', '203.0.113.7'));
		const byMsg = (suffix: string) =>
			hostsOf(`misc->'dd551'->0->'value'->>'msg' = $1`, [`${MARK}${suffix}`]);
		expect(await byMsg('empty')).toEqual([UNKNOWN_ACTIVITY_HOST]);
		expect(await byMsg('blank')).toEqual([UNKNOWN_ACTIVITY_HOST]);
		expect(await byMsg('real')).toEqual(['203.0.113.7']);
	});

	test("a NEW row created inside a no-client scope (clientIp '') stores the marker", async () => {
		recordId = await runWithRequestContext(
			{ session: null, requestId: `rcd09:${MARK}`, clientIp: '' },
			() => createSectionRecord(SECTION, USER_ID),
		);
		expect(recordId).toBeGreaterThan(0);
		const hosts = await hostsOf(
			`string->'dd546'->0->>'value' = $1
			 AND relation->'dd545'->0->>'section_id' = '3'
			 AND misc->'dd551'->0->'value'->>'section_id' = $2`,
			[SECTION, String(recordId)],
		);
		expect(hosts).toEqual([UNKNOWN_ACTIVITY_HOST]);
	});
});
