/**
 * THE STDIO MCP PROCESS HOLDS THE WRITE-SIDE HOOKS (RCY-239).
 *
 * `bun run src/ai/mcp/server.ts` is a process of its own. Its write tools reach
 * the record chokepoint, which fires the RAG save/delete seam, the media-ingest
 * seam and the diffusion delete propagation — module-level slots registered at
 * boot. Only `startServer` registered them, so in the stdio process every
 * `fireRagRecordEvent` returned silently: an edit or redaction made through the
 * MCP never queued a re-index and the old text stayed retrievable.
 *
 * Outcome: with every slot cleared, `prepareStdioMcp` (exactly what the entry
 * point runs before connecting the transport) leaves the RAG hook and the
 * media-index ops registered, and a record event then lands a real
 * `rag_index_queue` marker in the suite database.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { prepareStdioMcp } from '../../src/ai/mcp/server.ts';
import { ensureRagQueueTable } from '../../src/ai/rag/queue.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	getNativeMediaIndexOps,
	registerNativeMediaIndex,
	resetNativeMediaIndexForTests,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	fireRagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
} from '../../src/core/section_record/save_event.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const SECTION = 'test3';
const RECORD = 946761;
const PRIOR_ENV = {
	rag: process.env.DEDALO_RAG_ENABLED,
	user: process.env.DEDALO_MCP_USER_ID,
};
const priorHook = registeredRagRecordHook();
const priorMediaIndex = getNativeMediaIndexOps();

async function markers(): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2',
		[SECTION, RECORD],
	)) as Array<{ n: number }>;
	return rows[0]?.n ?? 0;
}

beforeAll(async () => {
	await assertTestDatabase('mcp_stdio_write_hooks_native');
	await ensureRagQueueTable();
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
	process.env.DEDALO_RAG_ENABLED = 'true';
	process.env.DEDALO_MCP_USER_ID = '-1';
	// A fresh process: no slot filled.
	registerRagRecordHook(null);
	resetNativeMediaIndexForTests();
});

afterAll(async () => {
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
	registerRagRecordHook(priorHook);
	resetNativeMediaIndexForTests();
	if (priorMediaIndex !== null) registerNativeMediaIndex(priorMediaIndex);
	for (const [key, value] of [
		['DEDALO_RAG_ENABLED', PRIOR_ENV.rag],
		['DEDALO_MCP_USER_ID', PRIOR_ENV.user],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('the stdio MCP process registers the write-side hooks (RCY-239)', () => {
	test('before: a cleared process drops a record event silently (the defect, made visible)', async () => {
		expect(registeredRagRecordHook()).toBeNull();
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		expect(await markers()).toBe(0);
	});

	test('prepareStdioMcp fills the slots, and a write event lands a queue marker', async () => {
		const server = await prepareStdioMcp();
		expect(server).toBeDefined();
		expect(registeredRagRecordHook()).not.toBeNull();
		expect(getNativeMediaIndexOps()).not.toBeNull();
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		expect(await markers()).toBe(1);
	});
});
