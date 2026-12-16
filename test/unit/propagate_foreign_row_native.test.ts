/**
 * tool_propagate_component_data over a MULTI-SECTION sqo: a row the write door
 * refuses is a skipped, REPORTED row with the tool's OWN sentence — never the
 * end of the run (W5 review 3 #5/#9, WC-2026-11-30-write-door-membership).
 *
 * authorizeRow builds each row's errors[] line from the fields the tool holds:
 *   - step 4b's membership refusal → `'<tipo>' is not a component of section
 *     '<row section>' (request.invalid_data)`;
 *   - a scope refusal (a row at section_id 0) → `out of the user scope`;
 *   - a grammar refusal of the row's address (section_id 1.5 — no search row
 *     carries one, so authorizeRow is driven directly) → `invalid record
 *     address (request.invalid)`.
 * The run goes on: the member rows after them are written.
 * A row whose WRITE throws (RCZ-272) reports the error's wire sentence, never
 * its raw text (a path, SQL) — the raw text goes to the log.
 *
 * HONEST LIMIT: the membership sentence uses the same words as the door's own
 * publicMessage today, so a mutant echoing that publicMessage is EQUIVALENT
 * here; what is pinned is the exact lines and the run's continuation (red when
 * the tool re-throws a request.invalid* refusal).
 *
 * Situation: scratch TLD zzqpr (situation.ts), the dd800 runs and their
 * activity swept after.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as matrixWrite from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { authorizeRow } from '../../tools/tool_propagate_component_data/server/index.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const OWNER = 'zzqpr1';
const TEXT = 'zzqpr2';
const OTHER = 'zzqpr10';
const USER_ID = -1;

const term = (text: string) => ({ 'lg-spa': text, 'lg-eng': text });
const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];

const s = situation({
	tld: 'zzqpr',
	name: 'propagate foreign row',
	nodes: [
		{
			tipo: OWNER,
			parent: 'test1',
			model: 'section',
			term: term('Owner'),
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: TEXT,
			parent: OWNER,
			model: 'component_input_text',
			order_number: 1,
			term: term('Text'),
		},
		{
			tipo: OTHER,
			parent: 'test1',
			model: 'section',
			term: term('Other'),
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: 'zzqpr11',
			parent: OTHER,
			model: 'component_input_text',
			order_number: 1,
			term: term('Other text'),
		},
	],
	records: [
		{ section_tipo: OWNER, section_id: 1, columns: { string: { [TEXT]: text('one') } } },
		{ section_tipo: OWNER, section_id: 2, columns: { string: { [TEXT]: text('two') } } },
		{ section_tipo: OTHER, section_id: 1, columns: { string: { zzqpr11: text('x') } } },
	],
});

interface PropagateResult {
	bulk_process_id: number;
	errors: string[];
	counter: number;
	records: number;
}

const bulkIds: number[] = [];

async function propagate(
	rows: readonly { section: string; id: number }[],
): Promise<PropagateResult> {
	const loaded = await getLoadedTool('tool_propagate_component_data');
	const handler = mustGet(
		loaded?.module.apiActions.propagate_component_data,
		'propagate_component_data',
	).handler;
	const response = await handler({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		background: false,
		options: {
			section_tipo: OWNER,
			component_tipo: TEXT,
			action: 'replace',
			lang: 'lg-nolan',
			propagate_data_value: [{ id: 1, lang: 'lg-nolan', value: 'propagated' }],
			sqo: {
				section_tipo: [...new Set(rows.map((row) => row.section))],
				filter_by_locators: rows.map((row) => ({
					section_tipo: row.section,
					section_id: String(row.id),
				})),
			},
		},
	});
	expect(response.ok, JSON.stringify(response)).toBe(true);
	const data = response.data as PropagateResult;
	bulkIds.push(Number(data.bulk_process_id));
	return data;
}

async function textOf(sectionTipo: string, id: number): Promise<unknown> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS value FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, id, TEXT],
	)) as { value: unknown }[];
	return rows[0]?.value ?? null;
}

describe.if(DB_READY)(
	'tool_propagate_component_data — a refused row is skipped and reported',
	() => {
		beforeAll(async () => {
			await dropSituation(s);
			await ensureSituation(s);
			// a row at section_id 0: a real matrix row the search returns, an address
			// the door's grammar refuses (not a record id)
			await sql.unsafe(
				`INSERT INTO matrix_test (section_tipo, section_id, string) VALUES ($1, 0, $2::text::jsonb)`,
				[OWNER, JSON.stringify({ [TEXT]: text('zero') })],
			);
		}, 60000);

		afterAll(async () => {
			await sql.unsafe(`DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = 0`, [
				OWNER,
			]);
			const bulkTable = mustGet(await getMatrixTableFromTipo('dd800'), 'dd800 table');
			for (const id of bulkIds) {
				await sql.unsafe(
					`DELETE FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
					[id],
				);
				await sql.unsafe(
					`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
					[id],
				);
			}
			expect(await sweepRecordActivityRows('dd800', bulkIds)).toBeGreaterThanOrEqual(
				bulkIds.length,
			);
			expect(await countRecordActivityRows('dd800', bulkIds)).toBe(0);
			expect(await dropSituation(s)).toBe(0);
			expect(await residueOf(s)).toBe(0);
		});

		test('the foreign row is one membership line; the member rows after it are written', async () => {
			const result = await propagate([
				{ section: OWNER, id: 1 },
				{ section: OTHER, id: 1 },
				{ section: OWNER, id: 2 },
			]);
			expect(result.records).toBe(3);
			expect(result.errors).toEqual([
				`section_id 1: '${TEXT}' is not a component of section '${OTHER}' (request.invalid_data)`,
			]);
			expect(result.counter).toBe(2);
			for (const id of [1, 2]) {
				expect(JSON.stringify(await textOf(OWNER, id))).toContain('propagated');
			}
			expect(await textOf(OTHER, 1)).toBeNull();
		});

		test('a row whose write throws reports the wire sentence, never the raw text (RCZ-272)', async () => {
			const secret = '/srv/private/dedalo/media relation "matrix_test" deadlock detected';
			const failing = spyOn(matrixWrite, 'readMatrixKeyForUpdate').mockImplementation(async () => {
				throw new Error(secret);
			});
			const log = spyOn(console, 'error').mockImplementation(() => undefined);
			let result: PropagateResult;
			try {
				result = await propagate([{ section: OWNER, id: 1 }]);
			} finally {
				failing.mockRestore();
				log.mockRestore();
			}
			expect(result.errors.length).toBe(1);
			expect(result.errors[0]).toStartWith('section_id 1: ');
			expect(result.errors[0]).not.toContain('/srv/private');
			expect(result.errors[0]).not.toContain('deadlock');
		});

		test('a row the write scope refuses is `out of the user scope`, the run goes on', async () => {
			// section_id 0: a matrix row the search returns, outside every write scope
			const result = await propagate([
				{ section: OWNER, id: 0 },
				{ section: OWNER, id: 1 },
			]);
			expect(result.records).toBe(2);
			expect(result.errors).toEqual(['section_id 0: out of the user scope']);
			expect(result.counter).toBe(1);
			expect(JSON.stringify(await textOf(OWNER, 0))).toContain('zero');
		});

		test('a grammar refusal of the row’s address is `invalid record address (<code>)`', async () => {
			// no search row carries a non-integer id: the row is handed to the door directly
			const verdict = await authorizeRow(
				await resolvePrincipal(USER_ID),
				{ section_tipo: OWNER, section_id: 1.5 },
				TEXT,
			);
			expect(verdict).toBe('invalid record address (request.invalid)');
			// and the membership line, from the same door
			const foreign = await authorizeRow(
				await resolvePrincipal(USER_ID),
				{ section_tipo: OTHER, section_id: 1 },
				TEXT,
			);
			expect(foreign).toBe(
				`'${TEXT}' is not a component of section '${OTHER}' (request.invalid_data)`,
			);
		});
	},
);
