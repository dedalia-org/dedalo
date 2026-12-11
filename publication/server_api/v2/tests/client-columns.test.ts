/**
 * RCY-273 — a column the CLIENT names is proven and typed before it reaches a statement.
 *
 *   - a `table.column` resolve target proved its TABLE exists but only its column's GRAMMAR:
 *     `informant.nosuch` reached the non-key tally, MariaDB answered 1054, and the request was a
 *     logged 500 relation-resolution-failed any anonymous caller could mint. Now a 400.
 *   - a fragments `?column=` naming a DATE/DATETIME column was projected raw: Dédalo's partial
 *     dates (`1984-00-00`) came back from the driver as an Invalid Date and normalizeValues threw
 *     (an unhandled 500 — the TODO-106 defect). The same for a `table.<date column>` resolve
 *     target's tally `match_value`. Both now read the column as its stored text.
 *
 * The seam plays the driver: a temporal column projected raw comes back as an Invalid Date,
 * `CAST(… AS CHAR)` as the stored text; a statement naming an unknown column is errno 1054.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { ValidationError } from '../src/errors';
import { resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0] as string;
const STORED_DATE = '1984-00-00';

const SCHEMA: Record<string, Array<[string, string]>> = {
	people: [
		['section_id', 'int'],
		['born', 'date'],
		['bio', 'text'],
	],
};

/** A column's value as the driver hands it back for `sql`'s projection of it. */
function driverValue(sql: string, column: string, stored: unknown): unknown {
	const type = SCHEMA.people?.find(([name]) => name === column)?.[1];
	if (type !== 'date') return stored;
	return sql.includes(`CAST(\`${column}\` AS CHAR)`) ||
		sql.includes(`CAST(t.\`${column}\` AS CHAR)`)
		? stored
		: new Date(Number.NaN);
}

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return (SCHEMA[String(params[0])] ?? []).map(([name, type]) => ({
			COLUMN_NAME: name,
			DATA_TYPE: type,
		}));
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	if (sql.includes('`nosuch`'))
		throw Object.assign(new Error("Unknown column 'nosuch'"), { errno: 1054 });
	if (sql.includes('AS match_value') && sql.includes('COUNT(DISTINCT')) {
		return [
			{
				match_value: driverValue(sql, 'born', STORED_DATE),
				match_key: 'k',
				matches: 2,
				kept_section_id: 2,
			},
		] as DbRow[];
	}
	const row = { section_id: 2, born: STORED_DATE, bio: `born ${STORED_DATE}` };
	const names = [...(/^\s*SELECT (.+?) FROM/s.exec(sql)?.[1] ?? '').matchAll(/`(\w+)`/g)].map(
		(match) => match[1] as string,
	);
	return [
		Object.fromEntries(
			[...new Set(names)].map((name) => [
				name,
				driverValue(sql, name, row[name as keyof typeof row]),
			]),
		),
	] as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

let ipSeq = 0;
const get = (path: string) =>
	handler(
		new Request(`http://localhost${path}`, {
			headers: { 'x-forwarded-for': `198.18.73.${++ipSeq}` },
		}),
	);

describe('RCY-273: a resolve target column is proven to exist', () => {
	test('{"rel":"people.nosuch"} is the caller\'s 400, before any read of the column', async () => {
		const thrown = await resolveRelations(
			DB,
			[{ section_id: 1, rel: '[2]' }],
			'{"rel":"people.nosuch"}',
			[],
		).catch((error: unknown) => error);
		expect(thrown).toBeInstanceOf(ValidationError);
		expect((thrown as Error).message).toContain('nosuch');
	});

	test('a target over a DATE column tallies its stored text, never an Invalid Date', async () => {
		const notices: never[] = [];
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 1, rel: `["${STORED_DATE}"]` }],
			'{"rel":"people.born"}',
			notices,
		);
		const resolved = (row?.rel as Array<Record<string, unknown>> | undefined)?.[0];
		expect(resolved?.born).toBe(STORED_DATE);
		expect((notices as Array<{ value: unknown }>)[0]?.value).toBe(STORED_DATE);
	});
});

describe('RCY-273: a fragments ?column= naming a DATE column reads its stored text', () => {
	test('GET …/fragments?column=born answers 200 with the stored partial date', async () => {
		const res = await get(`/${DB}/tables/people/records/2/fragments?terms=1984&column=born`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { data: Array<{ text: string }> };
		expect(body.data[0]?.text).toContain('<mark>1984</mark>-00-00');
	});
});
