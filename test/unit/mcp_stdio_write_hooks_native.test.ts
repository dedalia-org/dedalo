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
 * point runs before connecting the transport) fills all three registrations of
 * `registerWriteProcessHooks`: a record event AND a media-ingest event each land
 * a real `rag_index_queue` marker in the suite database, the media-index ops
 * are registered, and the native diffusion SQL-delete executor is handed to its
 * slot (observed at the registration door, which is stubbed so the executor
 * does not stay registered for later files — the slot has no reader).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareStdioMcp } from '../../src/ai/mcp/server.ts';
import { ensureRagQueueTable } from '../../src/ai/rag/queue.ts';
import { sql } from '../../src/core/db/postgres.ts';
import * as diffusionDelete from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	getNativeMediaIndexOps,
	registerNativeMediaIndex,
	resetNativeMediaIndexForTests,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	fireMediaIngestEvent,
	registerMediaIngestHook,
} from '../../src/core/media/ingest/ingest_event.ts';
import {
	fireRagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
} from '../../src/core/section_record/save_event.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { executeSqlDeleteTargets } from '../../src/diffusion/targets/mariadb/delete_record.ts';

const SECTION = 'test3';
const RECORD = 946761;
const PRIOR_ENV = {
	rag: process.env.DEDALO_RAG_ENABLED,
	user: process.env.DEDALO_MCP_USER_ID,
};
const priorHook = registeredRagRecordHook();
const priorMediaIndex = getNativeMediaIndexOps();
const INGEST = {
	componentTipo: 'test99',
	sectionTipo: SECTION,
	sectionId: RECORD,
	model: 'component_image',
};

async function clearMarkers(): Promise<void> {
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
}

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
	registerMediaIngestHook(null);
	resetNativeMediaIndexForTests();
});

afterAll(async () => {
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
	registerRagRecordHook(priorHook);
	registerMediaIngestHook(null);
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
	test('before: a cleared process drops a record event and a media-ingest event silently (the defect, made visible)', async () => {
		expect(registeredRagRecordHook()).toBeNull();
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		await fireMediaIngestEvent(INGEST);
		expect(await markers()).toBe(0);
	});

	test('prepareStdioMcp fills all three registrations', async () => {
		const sqlDelete = spyOn(diffusionDelete, 'registerNativeDiffusionSqlDelete').mockImplementation(
			() => {},
		);
		try {
			const server = await prepareStdioMcp();
			expect(server).toBeDefined();
			// diffusion delete: the native executor reached its slot's door
			expect(sqlDelete.mock.calls).toEqual([[executeSqlDeleteTargets]]);
		} finally {
			sqlDelete.mockRestore();
		}
		// media index
		expect(getNativeMediaIndexOps()).not.toBeNull();
		// RAG save/delete hook: a record event lands a marker
		expect(registeredRagRecordHook()).not.toBeNull();
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		expect(await markers()).toBe(1);
		// RAG media-ingest hook: an upload event lands a marker of its own
		await clearMarkers();
		await fireMediaIngestEvent(INGEST);
		expect(await markers()).toBe(1);
	});
});

/**
 * THE TWIN, until `startServer` calls `registerWriteProcessHooks` (follow-up of
 * the server-boot owner): the web server registers the same write-side hooks
 * inline. Each registration this list makes must also be made by `src/server.ts`
 * and the reverse, so the two lists cannot drift — a hook added to one process
 * and not the other is the RCY-239 defect again.
 */
describe('write_process_boot and startServer register the same write-side hooks', () => {
	const ROOT = join(import.meta.dir, '../..');
	const REGISTRATIONS = /\b(initRagHooks|register[A-Z][\w$]*)\(/g;
	/** Registration calls of a file — its own local helpers are wrappers, not hooks. */
	const calls = (rel: string) => {
		const source = readFileSync(join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
		const local = new Set(
			[...source.matchAll(/function\s+([\w$]+)\s*\(/g)].map((m) => m[1] as string),
		);
		return new Set(
			[...source.matchAll(REGISTRATIONS)]
				.map((match) => match[1] as string)
				.filter((name) => !local.has(name)),
		);
	};
	test('every registration of the stdio list is in startServer', () => {
		const list = calls('src/write_process_boot.ts');
		expect([...list].sort()).toEqual([
			'initRagHooks',
			'registerNativeDiffusionSqlDelete',
			'registerNativeMediaIndex',
		]);
		const server = calls('src/server.ts');
		for (const name of list)
			expect({ name, inServer: server.has(name) }).toEqual({ name, inServer: true });
	});
	test('every write-side hook startServer registers is in the stdio list', () => {
		const list = calls('src/write_process_boot.ts');
		const server = calls('src/server.ts');
		// Write-side slots only: the hooks a record/media write FIRES into.
		const WRITE_SIDE = [
			'initRagHooks',
			'registerNativeDiffusionSqlDelete',
			'registerNativeMediaIndex',
			'registerMediaIngestHook',
			'registerRagRecordHook',
		];
		for (const name of WRITE_SIDE.filter((hook) => server.has(hook))) {
			expect({ name, inStdio: list.has(name) }).toEqual({ name, inStdio: true });
		}
	});
});
