/**
 * RCY-020 — what the result budget CHARGES is what the response SERIALISES.
 *
 * Defect class: a weight estimated AFTER decode, on a different shape than the one charged at
 * the read (db/pool.ts chargeResult weighs the RAW row: a JSON-in-TEXT cell is a string, by
 * length). resolve.service placeRows charges every copy of a shared resolved row beyond its
 * first, but it weighed the row after parseJsonStrings: a multi-megabyte relation array or
 * thesaurus `indexation` became one non-string value at the 8-byte scalar cost. One anonymous
 * request placing a popular term under a thousand holders serialised gigabytes past the
 * 32 MiB budget instead of answering 413.
 *
 * The seam below plays a record-keyed table `terms` whose row 1 carries a large JSON array in
 * TEXT (as the driver hands it back) and `holders` whose cells all name that row.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { ResponseTooLargeError } from '../src/errors';
import {
	currentResultSpent,
	estimateResultBytes,
	withRequestBudget,
} from '../src/security/request-budget';
import { resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache, tableExists } from '../src/services/schema.service';

const DB = dbNames[0] as string;

/** ~100 KB of locators, stored as JSON text — the `indexation` of a popular thesaurus term. */
const INDEXATION = JSON.stringify(
	Array.from({ length: 1500 }, (_, i) => ({
		section_tipo: 'test3',
		section_id: String(i),
		tag_id: `t${i}`,
	})),
);

const termRow = () => ({ section_id: 1, term: 'popular term', indexation: INDEXATION });

const COLUMNS_OF: Record<string, string[]> = { terms: ['section_id', 'term', 'indexation'] };

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return (COLUMNS_OF[String(params[0])] ?? []).map((name) => ({
			COLUMN_NAME: name,
			DATA_TYPE: 'text',
		}));
	}
	if (sql.includes('INFORMATION_SCHEMA.STATISTICS')) return [];
	// A fresh driver row per read, as MariaDB answers: JSON is TEXT, never an object.
	if (/FROM `terms` WHERE `section_id` IN/.test(sql))
		return params.map(Number).includes(1) ? [termRow()] : [];
	return [];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

const holders = (n: number) =>
	Array.from({ length: n }, (_, i) => ({ section_id: i + 1, rel: JSON.stringify([1]) }));

/** Resolve `rows` inside a request budget of `bytes`; the error it stopped with, or null. */
async function resolveUnder(
	rows: Record<string, unknown>[],
	bytes: number,
): Promise<{ error: unknown; charged: number }> {
	return withRequestBudget(
		async () => {
			// The existence lookup is warmed outside the measured part: only resolution is weighed.
			await tableExists(DB, 'terms');
			const before = currentResultSpent()?.bytes ?? 0;
			const error = await resolveRelations(DB, rows, JSON.stringify({ rel: 'terms' }), []).then(
				() => null,
				(thrown: unknown) => thrown,
			);
			return { error, charged: (currentResultSpent()?.bytes ?? 0) - before };
		},
		10_000,
		{ rows: 20_000, bytes },
	);
}

describe('RCY-020: a shared resolved row is charged per copy at its serialised weight', () => {
	test('one JSON-valued row under 200 holders (~20 MB serialised) is a 413 under a 1 MB budget', async () => {
		const { error } = await resolveUnder(holders(200), 1024 * 1024);
		expect(error).toBeInstanceOf(ResponseTooLargeError);
	});

	test('CONTROL: the same row under 5 holders (~0.5 MB) fits the 1 MB budget and is served', async () => {
		const { error } = await resolveUnder(holders(5), 1024 * 1024);
		expect(error).toBeNull();
	});

	test('charged tracks the serialised body: within the estimate of JSON punctuation, never a scalar cost', async () => {
		const rows = holders(20);
		const { error, charged } = await resolveUnder(rows, Number.MAX_SAFE_INTEGER);
		expect(error).toBeNull();
		const serialised = JSON.stringify(rows).length;
		// The estimate counts text by length and leaves out JSON punctuation (request-budget.ts),
		// so the charge may sit a little UNDER the body — a few bytes per key, never the body's
		// size. On old code this ratio was ~0.0005 (each copy charged at ~40 bytes).
		expect(charged / serialised).toBeGreaterThan(0.95);
	});

	test('a decoded JSON value is weighed by its content, not at the scalar cost', () => {
		const decoded = { indexation: JSON.parse(INDEXATION) as unknown };
		const raw = { indexation: INDEXATION };
		// Content without punctuation: below the raw text, but of the same order — never 8 bytes.
		expect(estimateResultBytes([decoded])).toBeGreaterThan(estimateResultBytes([raw]) / 2);
	});

	test("a driver result array's enumerable extras (count, command) are not weighed — JSON never emits them", () => {
		const rows = [{ a: 'xyz' }, { a: 'q' }];
		const driverResult = Object.assign([...rows], { count: 2, command: 'SELECT' });
		// The probe (SQL) measures the rows alone: so must the estimate it is compared with.
		expect(estimateResultBytes(driverResult)).toBe(estimateResultBytes(rows));
		expect(estimateResultBytes(rows)).toBe(1 + 3 + 1 + 1);
	});
});

// RDA-460: one unit — the UTF-8 bytes of the JSON — so an answer that fits is never refused.
describe('RDA-460: a value weighs what it occupies in the JSON', () => {
	const inJson = (value: string) => Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
	test.each([
		'plain',
		'a "quoted" \\ word',
		'line\nbreak\ttab\r\f\b',
		'\u0001\u001f',
		'ñ Ω 漢 😀',
		'[sic] he said "no"',
	])('text: %j', (value) => {
		expect(estimateResultBytes([{ v: value }]) - 1).toBe(inJson(value));
	});
	test('a JSON cell weighs its raw bytes: decoded, its quotes are structure, not escapes', () => {
		const ids = JSON.stringify(Array.from({ length: 1000 }, (_, i) => String(i)));
		expect(estimateResultBytes([{ v: ids }]) - 1).toBe(ids.length);
	});
});
