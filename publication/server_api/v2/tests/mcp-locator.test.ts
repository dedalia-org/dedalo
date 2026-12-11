/**
 * The MCP AV tools against the REST door's shape (RCY-275, RCY-278).
 *
 *   RCY-278 — get_av_indexation_fragment declared `z.number()` for tag_id/tc_in/tc_out where
 *             REST had `.int()` / `.min(0)`: a fractional tag_id reached the index-mark RegExp
 *             unescaped, `1.5` became `1<any>5`, and the passage of tag 105 was served. The two
 *             doors now share the objects (validators.ts mcpBounded / BOUNDED_PARAMETERS, the
 *             census tests/budget.test.ts walks), and the pattern builder refuses a non-integer.
 *   RCY-275 — get_av_fragment without `table` read the hardcoded ontology name `interview`,
 *             not the configured AV_TABLE: on another install, a 404 or the wrong table.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { avSchema, dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { ValidationError } from '../src/errors';
import { handleToolCall, toolsByName } from '../src/mcp/tools';
import { tagPassage } from '../src/services/av-indexation.service';
import { invalidateSchemaCache } from '../src/services/schema.service';
import { avIndexationParamsSchema, mcpBounded } from '../src/validators';

const DB = dbNames[0] as string;
const TEXT =
	'[TC_00:00:01.000_TC] [index-n-105]one-oh-five[/index-n-105] [index-n-1]one[/index-n-1]';

describe('RCY-278: the locator bounds are the REST bounds', () => {
	test('a fractional tag_id never matches another tag: refused, not tag 105', () => {
		expect(tagPassage(TEXT, 105)?.text).toBe('one-oh-five');
		expect(() => tagPassage(TEXT, 1.5)).toThrow(ValidationError);
	});

	test('the MCP tool declares the shared objects, which refuse what REST refuses', () => {
		const shape = toolsByName.get('get_av_indexation_fragment')?.inputSchema ?? {};
		expect(shape.tag_id).toBe(mcpBounded.tag_id);
		expect(shape.tc_in).toBe(mcpBounded.tc_in);
		expect(shape.tc_out).toBe(mcpBounded.tc_out);
		for (const [name, value] of [
			['tag_id', 1.5],
			['tc_in', -1],
			['tc_out', -0.5],
		] as const) {
			expect(mcpBounded[name].safeParse(value).success).toBe(false);
			expect(avIndexationParamsSchema.safeParse({ section_id: 1, [name]: value }).success).toBe(
				false,
			);
		}
	});

	test('through the MCP door, tag_id 1.5 is an error result before any statement', async () => {
		const sent: string[] = [];
		__setTestDbExecute(async (_db, sql) => {
			sent.push(sql);
			return [];
		});
		try {
			const result = await handleToolCall('get_av_indexation_fragment', {
				db: DB,
				section_id: 1,
				component_tipo: 'rsc36',
				tag_id: 1.5,
			});
			expect(result.content[0]?.text.startsWith('Error:')).toBe(true);
			expect(result.content[0]?.text).toContain('tag_id');
			expect(sent).toEqual([]);
		} finally {
			__setTestDbExecute(null);
		}
	});
});

describe('RCY-275: get_av_fragment defaults to the configured AV_TABLE', () => {
	const configured = avSchema.table;
	const tablesAsked: unknown[] = [];
	beforeAll(() => {
		(avSchema as { table: string }).table = 'zz_av_interviews';
		__setTestDbExecute(async (_db: string, sql: string, params: unknown[]): Promise<DbRow[]> => {
			if (sql.includes('INFORMATION_SCHEMA')) tablesAsked.push(...params);
			return [];
		});
	});
	afterEach(() => invalidateSchemaCache());
	afterAll(() => {
		(avSchema as { table: string }).table = configured;
		__setTestDbExecute(null);
	});

	test('a call naming no table reads AV_TABLE, never the ontology name `interview`', async () => {
		await handleToolCall('get_av_fragment', { db: DB, section_id: 1, terms: 'guerra' });
		expect(tablesAsked).toContain('zz_av_interviews');
		expect(tablesAsked).not.toContain('interview');
	});

	test('the advertised default names the configured table', () => {
		const table = toolsByName.get('get_av_fragment')?.inputSchema.table;
		expect(table?.description).toContain(configured);
	});
});
