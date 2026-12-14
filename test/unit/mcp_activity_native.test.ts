/**
 * AI WRITES IN ACTIVITY (src/ai/mcp/activity.ts, 2026-12-10).
 *
 * Every MCP / agent write executes through registry.runTool, which appends ONE
 * Activity row per successful write call (`via:'mcp'`, the tool, the record, the
 * field as asked — never the value). A call that wrote nothing appends none.
 *
 *   - CENSUS: every write spec declares its row, or is named below as audited by
 *     its own engine (a new write tool cannot ship silent);
 *   - the `wrote` predicates against each handler's no-op answer, and a failing
 *     audit never failing the applied write;
 *   - BEHAVIOUR through the real runTool on scratch records of the `test` TLD:
 *     set_field / portal_link / portal_unlink → one SAVE row each on the RESOLVED
 *     field; find_or_create → a row when it created, none when it found; refused
 *     calls → none; the host is the request scope's client. Every record's own
 *     NEW row is swept too.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { logToolActivity } from '../../src/ai/mcp/activity.ts';
import { getToolSpec, runTool, TOOL_REGISTRY } from '../../src/ai/mcp/registry.ts';
import type { ToolSpec } from '../../src/ai/mcp/tool_spec.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	activityMark,
	activityRowsSince,
	sweepRecordActivityRows,
	sweepSeenActivityRows,
} from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

/** Write tools whose ENGINE writes the Activity row itself — named, with where. */
const ENGINE_AUDITED: Record<string, string> = {
	dedalo_create_record: 'NEW — section/record/create_record.ts',
	dedalo_duplicate_record: 'NEW — section/record/duplicate_record.ts',
	dedalo_delete_record: 'DELETE — section/record/delete_door.ts',
};

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const SECTION = 'test3';
const TABLE = 'matrix_test';
const TEXT_FIELD = 'test52';
const PORTAL_FIELD = 'test80';
const SAVE = 5;
const IP = '192.0.2.44';
const created: number[] = [];

afterAll(async () => {
	await sweepSeenActivityRows();
	// the records' own NEW rows (written before any mark) and anything else naming them
	await sweepRecordActivityRows(SECTION, created);
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
});

/** A registered spec, or a loud failure (a renamed tool must not pass vacuously). */
function spec(name: string): ToolSpec {
	const found = getToolSpec(name);
	if (found === undefined) throw new Error(`no MCP tool '${name}'`);
	return found;
}

const inScope = <T>(fn: () => Promise<T>): Promise<T> =>
	runWithRequestContext(
		{ principal: SUPERUSER, session: null, requestId: 'mcp_activity', clientIp: IP },
		fn,
	);

describe('census — no write tool ships without an Activity row', () => {
	test('every write spec declares `activity`, or its engine audits it (named)', () => {
		const silent = TOOL_REGISTRY.filter(
			(entry) =>
				entry.write && entry.activity === undefined && ENGINE_AUDITED[entry.name] === undefined,
		).map((entry) => entry.name);
		expect(silent).toEqual([]);
	});

	test('every declaring tool REQUIRES section_tipo (its row names the section — O16-01)', () => {
		const lacking = TOOL_REGISTRY.filter((entry) => entry.activity !== undefined)
			.filter(
				(entry) =>
					z
						.object(entry.inputShape)
						.safeParse({})
						.error?.issues.some((issue) => issue.path[0] === 'section_tipo') !== true,
			)
			.map((entry) => entry.name);
		expect(lacking).toEqual([]);
	});

	test('no stale entry; no read tool declares a row', () => {
		for (const name of Object.keys(ENGINE_AUDITED)) {
			expect(spec(name).write, name).toBe(true);
			expect(spec(name).activity, name).toBeUndefined();
		}
		expect(
			TOOL_REGISTRY.filter((entry) => !entry.write && entry.activity).map((entry) => entry.name),
		).toEqual([]);
	});
});

describe('the `wrote` predicates and the never-throw rule (pure)', () => {
	test('each declared predicate answers what its handler returns on a no-op', () => {
		const wrote = (name: string, result: unknown) => spec(name).activity?.wrote?.(result);
		expect(wrote('dedalo_save_component', { ok: true, data: null })).toBe(true);
		expect(wrote('dedalo_save_component', { ok: false, message: 'x', data: null })).toBe(false);
		expect(wrote('dedalo_portal_unlink', { unlinked: true, tipo: PORTAL_FIELD })).toBe(true);
		expect(wrote('dedalo_portal_unlink', { unlinked: false, tipo: PORTAL_FIELD })).toBe(false);
		expect(wrote('dedalo_find_or_create', { section_id: 1, created: true })).toBe(true);
		expect(wrote('dedalo_find_or_create', { section_id: 1, created: false })).toBe(false);
	});

	test('a failing audit never fails the applied write (no throw, logged)', async () => {
		const logged: string[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
		try {
			await logToolActivity(
				'dedalo_probe',
				{
					what: 'SAVE',
					wrote: () => {
						throw new Error('seam: the predicate broke');
					},
				},
				SUPERUSER.userId,
				{ section_tipo: SECTION },
				{},
			);
		} finally {
			console.error = original;
		}
		expect(logged.some((line) => line.includes('dedalo_probe'))).toBe(true);
	});
});

describe.if(DB_READY)('behaviour through runTool', () => {
	const gates = { allowWrite: true };
	const call = (name: string, input: Record<string, unknown>) =>
		inScope(() => runTool(spec(name), SUPERUSER, input, gates));
	/** This file's MCP SAVE rows above `mark` (other gates write -1 SAVE rows too). */
	const mcpRows = async (mark: number) =>
		(await activityRowsSince(mark, SAVE, SUPERUSER.userId)).filter(
			(row) => row.data.via === 'mcp' && created.includes(Number(row.data.section_id)),
		);
	async function scratchRecord(): Promise<number> {
		const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
		const id = await createSectionRecord(SECTION, SUPERUSER.userId);
		created.push(id);
		return id;
	}

	test('set_field → ONE SAVE row on the RESOLVED field (no value); refused calls → none', async () => {
		const id = await scratchRecord();
		const mark = await activityMark();
		const set = await call('dedalo_set_field', {
			section_tipo: SECTION,
			section_id: id,
			field: TEXT_FIELD,
			value: 'mcp activity probe value',
			mode: 'replace',
		});
		expect(set.ok).toBe(true);
		// refused before any write: unlink of nothing, remove without item_id
		const unlink = await call('dedalo_portal_unlink', {
			section_tipo: SECTION,
			section_id: id,
			field: PORTAL_FIELD,
			target: { section_tipo: SECTION, section_id: id },
		});
		expect(unlink.ok).toBe(false);
		const refused = await call('dedalo_save_component', {
			section_tipo: SECTION,
			tipo: TEXT_FIELD,
			section_id: id,
			action: 'remove',
		});
		expect(refused.ok).toBe(false);

		const rows = await mcpRows(mark);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.where).toBe(TEXT_FIELD);
		expect(rows[0]?.host).toBe(IP);
		expect(rows[0]?.data).toEqual({
			msg: 'AI tool write',
			via: 'mcp',
			tool: 'dedalo_set_field',
			section_tipo: SECTION,
			section_id: id,
			field: TEXT_FIELD,
			mode: 'replace',
			tipo: TEXT_FIELD,
		});
		expect(JSON.stringify(rows)).not.toContain('mcp activity probe value');
	});

	test('portal_link + portal_unlink → one row each, WHERE = the link field', async () => {
		const host = await scratchRecord();
		const target = await scratchRecord();
		const mark = await activityMark();
		const locator = { section_tipo: SECTION, section_id: target };
		const address = { section_tipo: SECTION, section_id: host, field: PORTAL_FIELD };
		expect((await call('dedalo_portal_link', { ...address, target: locator })).ok).toBe(true);
		expect((await call('dedalo_portal_unlink', { ...address, target: locator })).ok).toBe(true);
		const rows = await mcpRows(mark);
		expect(rows.map((row) => [row.data.tool, row.where, row.data.section_id])).toEqual([
			['dedalo_portal_link', PORTAL_FIELD, host],
			['dedalo_portal_unlink', PORTAL_FIELD, host],
		]);
	});

	test('find_or_create: created → one row with the NEW id; found → none', async () => {
		const unique = `mcp-activity-foc-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
		const input = {
			section_tipo: SECTION,
			match: [{ field: TEXT_FIELD, value: unique, lang: 'lg-spa' }],
		};
		const mark = await activityMark();
		const first = await call('dedalo_find_or_create', input);
		const firstId = (first.data as { section_id: number; created: boolean }).section_id;
		expect((first.data as { created: boolean }).created).toBe(true);
		created.push(firstId);
		const again = await call('dedalo_find_or_create', input);
		expect((again.data as { created: boolean; section_id: number }).created).toBe(false);
		const rows = await mcpRows(mark);
		expect(rows.map((row) => [row.data.tool, row.where, row.data.section_id])).toEqual([
			['dedalo_find_or_create', SECTION, firstId],
		]);
	});
});
