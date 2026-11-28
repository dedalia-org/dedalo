/**
 * WC-059 OUTCOME for the delete door — a temporal instance cannot delete a record.
 *
 * RCD-05 lifted the delete orchestration (engine + Activity DELETE row) out of
 * dd_core_api into src/core/section/record/delete_door.ts. That door takes no RQO
 * source, so the temporal refusal can only live at the RQO door that calls it.
 * temporal_instance_tripwire pins WHERE the check is; this gate proves WHAT it does:
 * through the real dispatch, `source.is_temporal: true` is refused before any
 * write (row kept, no DELETE activity row), and the SAME request without the flag
 * deletes (control — the refusal is the flag's, not the request's).
 *
 * Situation: two scratch records in the disposable test3 section (matrix_test),
 * minted through the engine, swept with their activity/TM rows after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const SECTION = 'test3';
const TABLE = 'matrix_test';
let refusedId = 0;
let controlId = 0;

interface DeleteBody {
	ok?: boolean;
	data?: unknown;
	error?: { code?: string };
}

async function dispatchDelete(sectionId: number, temporal: boolean): Promise<DeleteBody> {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const context = {
		requestId: 'temporal_delete_test',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(-1),
	};
	const rqo = {
		action: 'delete',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			section_tipo: SECTION,
			tipo: SECTION,
			section_id: sectionId,
			delete_mode: 'delete_record',
			...(temporal ? { is_temporal: true } : {}),
		},
	} as unknown as Rqo;
	return (await dispatchRqo(rqo, context)).body as DeleteBody;
}

async function rowExists(sectionId: number): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

beforeAll(async () => {
	await assertTestDatabase('temporal_delete_refused_native');
	const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
	refusedId = await createSectionRecord(SECTION, -1);
	controlId = await createSectionRecord(SECTION, -1);
});

afterAll(async () => {
	for (const id of [refusedId, controlId]) if (id > 0) await cleanScratchRecord(SECTION, id);
	await sweepRecordActivityRows(
		SECTION,
		[refusedId, controlId].filter((id) => id > 0),
	);
});

describe('WC-059: the delete door refuses a temporal instance (outcome)', () => {
	test('is_temporal delete is refused before any write: row kept, no DELETE activity row', async () => {
		expect(await rowExists(refusedId)).toBe(true);
		const before = await countRecordActivityRows(SECTION, [refusedId]);
		const body = await dispatchDelete(refusedId, true);
		expect(body.ok).toBe(false);
		expect(body.error?.code).toBe('request.invalid_source');
		expect(await rowExists(refusedId)).toBe(true);
		expect(await countRecordActivityRows(SECTION, [refusedId])).toBe(before);
	});

	test('control: the same request without the flag deletes through the door (row gone, row logged)', async () => {
		const before = await countRecordActivityRows(SECTION, [controlId]);
		const body = await dispatchDelete(controlId, false);
		expect(body.ok).toBe(true);
		expect(body.data).toEqual([controlId]);
		expect(await rowExists(controlId)).toBe(false);
		expect(await countRecordActivityRows(SECTION, [controlId])).toBeGreaterThan(before);
	});
});
