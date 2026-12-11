/**
 * RCX-269 — the existence guard is not a row count, and a cache miss is filled ONCE.
 *
 * assertTableExists ran getTable, which paid an exact `SELECT COUNT(*)` on every 30 s miss,
 * in front of every records/search/fragments read, with no in-flight de-duplication: N
 * concurrent requests on a cold table were N parallel full scans, and a table whose count
 * outran the statement bound answered 504 on every read path although the read itself was
 * cheap. The gates below count the statements the seam actually receives.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import { TTLCache } from '../src/db/schema-cache';
import type { DbRow } from '../src/db/types';
import {
	assertTableExists,
	getTable,
	invalidateSchemaCache,
	tableHasColumn,
} from '../src/services/schema.service';

const DB = dbNames[0];
const seen: string[] = [];
let columnsDelayMs = 0;
let columnsFailures = 0;

async function seam(_db: string, sql: string): Promise<DbRow[]> {
	seen.push(sql);
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		if (columnsDelayMs > 0) await Bun.sleep(columnsDelayMs);
		if (columnsFailures > 0) {
			columnsFailures--;
			throw new Error('transient');
		}
		return [
			{ COLUMN_NAME: 'section_id', DATA_TYPE: 'int' },
			{ COLUMN_NAME: 'lang', DATA_TYPE: 'varchar' },
		];
	}
	if (sql.includes('COUNT(*)')) return [{ total: 42 }];
	return [];
}

const counts = () => ({
	columns: seen.filter((sql) => sql.includes('INFORMATION_SCHEMA.COLUMNS')).length,
	count: seen.filter((sql) => sql.includes('COUNT(*)')).length,
});

beforeEach(() => {
	__setTestDbExecute(seam);
	invalidateSchemaCache();
	seen.length = 0;
	columnsDelayMs = 0;
	columnsFailures = 0;
});
afterAll(() => __setTestDbExecute(null));

describe('existence is not counting (RCX-269)', () => {
	test('assertTableExists / tableHasColumn never run COUNT(*)', async () => {
		await assertTableExists(DB, 'probe');
		expect(await tableHasColumn(DB, 'probe', 'lang')).toBe(true);
		expect(counts()).toEqual({ columns: 1, count: 0 });
	});

	test('only GET /tables/:table (getTable) pays the exact count', async () => {
		const info = await getTable(DB, 'probe');
		expect(info.row_count).toBe(42);
		expect(counts().count).toBe(1);
	});

	test('an unknown table is still a 404 from the existence probe', async () => {
		__setTestDbExecute(async (_db, sql) => {
			seen.push(sql);
			return [];
		});
		await expect(assertTableExists(DB, 'nope')).rejects.toThrow('Unknown table: nope');
		expect(counts().count).toBe(0);
	});
});

describe('a cache miss is filled once, however many requests arrive (single-flight)', () => {
	test('ten concurrent guards on a cold table issue ONE columns statement', async () => {
		columnsDelayMs = 20;
		await Promise.all(Array.from({ length: 10 }, () => assertTableExists(DB, 'probe')));
		expect(counts().columns).toBe(1);
	});

	test('ten concurrent getTable on a cold table issue one columns and one count', async () => {
		columnsDelayMs = 20;
		await Promise.all(Array.from({ length: 10 }, () => getTable(DB, 'probe')));
		expect(counts()).toEqual({ columns: 1, count: 1 });
	});

	test('a failed fill is not cached and does not fail the waiters for good', async () => {
		columnsDelayMs = 10;
		columnsFailures = 1;
		const results = await Promise.allSettled(
			Array.from({ length: 10 }, () => assertTableExists(DB, 'probe')),
		);
		// The leader's own fill failed; the nine waiters succeeded through ONE retry, led by one
		// of them under its own bounds (RCY-284: each used to run its own fill — 1 + 9 reads).
		expect(results.filter((r) => r.status === 'fulfilled').length).toBe(9);
		expect(counts().columns).toBe(2);
		// …and the retry's value was cached: no further read.
		await assertTableExists(DB, 'probe');
		expect(counts().columns).toBe(2);
	});
});

describe('TTLCache.getOrFill', () => {
	test('shares one in-flight fill and caches its value', async () => {
		const cache = new TTLCache<number>(30);
		let fills = 0;
		const fill = async () => {
			fills++;
			await Bun.sleep(5);
			return 7;
		};
		const values = await Promise.all([cache.getOrFill('k', fill), cache.getOrFill('k', fill)]);
		expect(values).toEqual([7, 7]);
		expect(await cache.getOrFill('k', fill)).toBe(7);
		expect(fills).toBe(1);
	});

	test('a value the predicate refuses is returned but not cached', async () => {
		const cache = new TTLCache<number[]>(30);
		let fills = 0;
		const fill = async () => {
			fills++;
			return [];
		};
		await cache.getOrFill('k', fill, (value) => value.length > 0);
		await cache.getOrFill('k', fill, (value) => value.length > 0);
		expect(fills).toBe(2);
	});
});
