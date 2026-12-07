/**
 * RCD-26 review — a statement time limit STOPS the request; "resolution is decoration" does
 * not swallow it.
 *
 * The best-effort catches (resolve.service: forward / nested / inverse resolution;
 * av-indexation: the thesaurus terms lookup) rethrew only BudgetExceededError. A statement
 * MariaDB killed at max_statement_time (errno 1969 → TimeoutError in db/pool.ts) was skipped
 * like an unresolvable cell: the request answered 200 — or the MCP tool call succeeded —
 * with the raw ids left in place, where the documented outcome is 504 / a failed tool call.
 *
 * Each leg kills exactly the statement the best-effort path issues (the seam throws what the
 * real driver path throws: mapStatementError of a 1969) and asserts the stop reaches the
 * caller. The control leg pins the other side (TODO-109): an ordinary failure of the same
 * statement is NOT a stop — it fails the request as relation-resolution-failed (500), never
 * the raw ids under a 200.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { avSchema, dbNames } from '../src/config';
import { __setTestDbExecute, mapStatementError } from '../src/db/pool';
import {
	BudgetExceededError,
	isRequestStop,
	RelationResolutionError,
	TimeoutError,
} from '../src/errors';
import { handleToolCall } from '../src/mcp/tools';
import { getAvIndexationFragment } from '../src/services/av-indexation.service';
import { resolveInverseRelations, resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];

// Tables OF THIS GATE'S OWN: the schema service caches introspection per `<db>:<table>`
// process-wide, so a name another file stubs would leak this gate's shape into it.
const SOURCE = 'zz_stop_probe';
const TARGET = 'zz_stop_target';
const NESTED = 'zz_stop_nested';

/** What the real driver path throws for a statement MariaDB killed at its time limit. */
const killed = () =>
	mapStatementError(Object.assign(new Error('Query execution was interrupted'), { errno: 1969 }));

afterEach(() => {
	__setTestDbExecute(null);
	// The AV legs answer the schema lookups for shared names (the AV_* tables): never left cached.
	invalidateSchemaCache();
});

/**
 * Seam for the AV legs: the media table and a thesaurus table exist (so the terms statement is
 * built — discovered or configured), the media row loads; the terms statement fails with `failure()`.
 */
function avTermsFail(failure: () => unknown) {
	const thesaurus = avSchema.thesaurusTables?.[0] ?? 'zz_stop_thesaurus';
	const columns: Record<string, string[]> = {
		[avSchema.mediaTable]: ['section_id', avSchema.transcriptionColumn],
		[thesaurus]: ['term_id', 'term', 'indexation'],
	};
	__setTestDbExecute(async (_db, sql, params = []) => {
		if (sql.includes('indexation LIKE')) throw failure();
		if (sql.includes('INFORMATION_SCHEMA.TABLES'))
			return Object.keys(columns).map((name) => ({ TABLE_NAME: name, TABLE_ROWS: 1 }));
		if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
			const tables = params.length > 0 ? [String(params[0])] : Object.keys(columns);
			return tables.flatMap((table) =>
				(columns[table] ?? []).map((name) => ({
					TABLE_NAME: table,
					COLUMN_NAME: name,
					DATA_TYPE: 'text',
				})),
			);
		}
		return [{ section_id: 3, [avSchema.transcriptionColumn]: '' }];
	});
}

/** Seam: statements naming `victim` fail with `failure()`; everything else answers `rows(sql)`. */
function killStatementsOn(
	victim: string,
	failure: () => unknown,
	rows: (sql: string) => Record<string, unknown>[] = () => [],
) {
	const sent: string[] = [];
	__setTestDbExecute(async (_db, sql) => {
		sent.push(sql);
		if (sql.includes(`\`${victim}\``)) throw failure();
		// A row read is measured before it is sent (db/pool.ts ReadDeclaration): the schema
		// lookup that names its projection answers every gate table with one column.
		if (sql.includes('INFORMATION_SCHEMA.COLUMNS'))
			return [{ COLUMN_NAME: 'section_id', DATA_TYPE: 'int' }];
		return rows(sql);
	});
	return sent;
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
		return null;
	} catch (error) {
		return error;
	}
}

describe('isRequestStop — the errors no best-effort catch may skip', () => {
	test('budget 429 and timeout 504 stop the request; anything else does not', () => {
		expect(isRequestStop(new BudgetExceededError('x'))).toBe(true);
		expect(isRequestStop(new TimeoutError())).toBe(true);
		expect(isRequestStop(killed())).toBe(true);
		expect(isRequestStop(new Error('no such table'))).toBe(false);
	});
});

describe('a killed resolution statement surfaces as 504, never as an unresolved 200', () => {
	test('forward resolution (resolve_relations)', async () => {
		const sent = killStatementsOn(TARGET, killed);
		const thrown = await rejection(() =>
			resolveRelations(
				DB,
				[{ section_id: 1, image: '[7]' }],
				JSON.stringify({ image: TARGET }),
				[],
			),
		);
		expect(sent.some((sql) => sql.includes(`\`${TARGET}\``))).toBe(true);
		expect(thrown).toBeInstanceOf(TimeoutError);
		expect((thrown as TimeoutError).status).toBe(504);
	});

	test('nested resolution (dot notation, one level down)', async () => {
		killStatementsOn(NESTED, killed, (sql) =>
			sql.includes(`\`${TARGET}\``) ? [{ section_id: 7, docs: '[9]' }] : [],
		);
		const thrown = await rejection(() =>
			resolveRelations(
				DB,
				[{ section_id: 1, image: '[7]' }],
				JSON.stringify({ image: TARGET, 'image.docs': NESTED }),
				[],
			),
		);
		expect(thrown).toBeInstanceOf(TimeoutError);
	});

	test('inverse resolution (resolve_inverse_relations)', async () => {
		killStatementsOn(TARGET, killed);
		const thrown = await rejection(() =>
			resolveInverseRelations(
				DB,
				[
					{
						section_id: 1,
						dd_relations: JSON.stringify([{ section_tipo: 'test3', section_id: 5 }]),
					},
				],
				JSON.stringify({ test3: TARGET }),
			),
		);
		expect(thrown).toBeInstanceOf(TimeoutError);
	});

	test('a past-deadline refusal (TimeoutError before the statement) is a stop too', async () => {
		killStatementsOn(TARGET, () => new TimeoutError());
		const thrown = await rejection(() =>
			resolveRelations(
				DB,
				[{ section_id: 1, image: '[7]' }],
				JSON.stringify({ image: TARGET }),
				[],
			),
		);
		expect(thrown).toBeInstanceOf(TimeoutError);
	});

	test('AV indexation: a killed terms lookup is not "no thesaurus tables"', async () => {
		// The fragment row itself loads; only the terms statement (the UNION over the thesaurus
		// tables, the one with the LIKE pattern) is killed.
		avTermsFail(killed);
		const thrown = await rejection(() =>
			getAvIndexationFragment(DB, {
				section_id: 3,
				section_tipo: 'test3',
				component_tipo: 'test17',
				tag_id: 1,
				tc_in: 0,
				tc_out: 5,
			}),
		);
		expect(thrown).toBeInstanceOf(TimeoutError);
	});
});

describe('MCP — the path with no request race: a killed statement fails the tool call', () => {
	test('get_record with resolve_relations answers an error result, not the raw ids', async () => {
		killStatementsOn(TARGET, killed, (sql) => {
			if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
				return [
					{ TABLE_NAME: SOURCE, COLUMN_NAME: 'section_id', DATA_TYPE: 'int' },
					{ TABLE_NAME: SOURCE, COLUMN_NAME: 'image', DATA_TYPE: 'text' },
				];
			}
			if (sql.includes('INFORMATION_SCHEMA.TABLES')) return [{ TABLE_NAME: SOURCE, TABLE_ROWS: 1 }];
			if (sql.includes(`\`${SOURCE}\``)) return [{ section_id: 1, image: '[7]' }];
			return [];
		});
		const result = await handleToolCall('get_record', {
			db: DB,
			table: SOURCE,
			section_id: 1,
			resolve_relations: JSON.stringify({ image: TARGET }),
		});
		const text = result.content[0]?.text ?? '';
		expect(text.startsWith('Error:')).toBe(true);
		expect(text).toContain('time limit');
	});
});

describe('control — an ordinary failure is not a stop, and not swallowed either', () => {
	test('a non-stop error on the same statement fails the request with 500, never the raw ids', async () => {
		killStatementsOn(TARGET, () => new Error('Table does not exist'));
		const thrown = await rejection(() =>
			resolveRelations(
				DB,
				[{ section_id: 1, image: '[7]' }],
				JSON.stringify({ image: TARGET }),
				[],
			),
		);
		expect(thrown).toBeInstanceOf(RelationResolutionError);
		expect((thrown as RelationResolutionError).status).toBe(500);
		expect((thrown as RelationResolutionError).extensions).toEqual({
			relation: { path: 'image', target: TARGET },
		});
	});

	test('AV terms: an ordinary failure still serves the fragment without terms', async () => {
		avTermsFail(() => new Error('Table does not exist'));
		const fragment = await getAvIndexationFragment(DB, {
			section_id: 3,
			section_tipo: 'test3',
			component_tipo: 'test17',
			tag_id: 1,
			tc_in: 0,
			tc_out: 5,
		});
		expect(fragment.terms).toEqual([]);
	});
});
