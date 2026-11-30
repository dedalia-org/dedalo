/**
 * W7 review #5 / #7 (RC deep audit 2026-11-29) — the Publication API v2 bounds a READ before
 * it happens, and matches av-indexation terms IN SQL. The REAL-driver half of the package's
 * DB-less gates (publication/server_api/v2/tests/response-bounds.test.ts: the oversized read
 * is never sent; integration.test.ts: the route wiring).
 *
 * #5 Before: the result budget was charged only after a whole result set was in memory —
 *    `limit=1000` of 500 KB transcriptions read ~500 MB before its 413. Now a row read is
 *    first sent as a result-size PROBE (db/result-probe.ts) and refused before it is sent.
 * #7 Before: the terms lookup read up to 500 coarse LIKE candidates WITH their whole
 *    indexation cells (megabytes for a popular term) and matched app-side; a LIMIT with no
 *    ORDER BY dropped real matches past the 500th candidate without a signal. Now JSON_TABLE
 *    matches ONE locator on every key in MariaDB and only term_id/term come back.
 *
 * Situation: the lane's suite MariaDB (requireSuiteMariadb), the zzd situation's first target
 * database, three scratch tables created here and dropped after (`api_rb_*`); the API's REAL
 * pool runs in a SUBPROCESS from its own tree (an isolated app, never an engine import) with
 * DB_POOL_MAX=1, so one session serves every statement and its Bytes_sent counter MEASURES
 * what the server shipped.
 *
 * Legs (each a measured outcome):
 *   P — the probe measures exactly what the read returns: rows, and for a text projection the
 *       very estimate the post-read charge computes (multibyte text included).
 *   B — inside a request budget of 1 MB, a 40 × 50 000-char page is refused with the 413 and
 *       the server shipped almost nothing (the page was never sent); CONTROL: 10 rows fit and
 *       are read (the server shipped them).
 *   T — the terms of (section_id 1, test36, tag 3): exactly the terms with ONE locator carrying
 *       every key (numbers and strings alike), none of the RCX-264 traps, and the two real
 *       matches survive 600 large coarse candidates ordered before them.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const API_DIR = join(import.meta.dir, '..', '..', 'publication', 'server_api', 'v2');
const SRC = 'api_rb_src';
const TERMS_A = 'api_rb_terms_a';
const TERMS_B = 'api_rb_terms_b';
const SRC_ROWS = 40;
const TEXT_CHARS = 50_000;
const DECOYS = 600;

/** The transcription of row `i`: TEXT_CHARS characters, multibyte ones included. */
const transcription = (i: number) => `${i}ñ`.padEnd(TEXT_CHARS, 'á·x');

const DRIVER = `
import { dbExecute, closePools } from './src/db/pool';
import { executeQuery } from './src/db/query-builder';
import { resultProbeSql, probedResultOf } from './src/db/result-probe';
import { termsForLocatorSql } from './src/services/av-indexation.service';
import { withRequestBudget, estimateResultBytes } from './src/security/request-budget';
const db = process.env.DB_NAMES;
const leg = process.env.LEG;
const sent = async () => Number((await dbExecute(db, "SHOW SESSION STATUS LIKE 'Bytes_sent'", [], 'bounded'))[0].Value);
async function attempt(fn) {
  try { return { value: await fn() }; }
  catch (error) { return { name: error?.name, status: error?.status }; }
}
let out;
if (leg === 'P') {
  const page = 'SELECT lang, transcription FROM \`${SRC}\` WHERE section_id <= ? ORDER BY section_id LIMIT ? OFFSET ?';
  const params = [30, 25, 3];
  const probed = probedResultOf(await dbExecute(db, resultProbeSql(page, ['lang', 'transcription']), params, 'bounded'));
  const rows = await dbExecute(db, page, params, 'bounded');
  out = { probed, rows: rows.length, bytes: estimateResultBytes(rows) };
}
if (leg === 'B') {
  const columns = ['section_id', 'lang', 'transcription'];
  const limits = { rows: 20000, bytes: 1_000_000 };
  const before = await sent();
  const refused = await attempt(() => withRequestBudget(() => executeQuery({ db, table: '${SRC}', tableColumns: columns, limit: ${SRC_ROWS} }), 500, limits));
  const refusedSent = (await sent()) - before;
  const start = await sent();
  const served = await attempt(() => withRequestBudget(() => executeQuery({ db, table: '${SRC}', tableColumns: columns, limit: 10 }), 500, limits));
  const servedSent = (await sent()) - start;
  out = { refused, refusedSent, served: served.value?.rows.length ?? served, servedSent };
}
if (leg === 'T') {
  const tables = ['\`${TERMS_A}\`', '\`${TERMS_B}\`'];
  const ids = async (key) => {
    const statement = termsForLocatorSql(tables, key);
    return (await dbExecute(db, statement.sql, statement.params, 'bounded')).map(row => row.term_id).sort();
  };
  out = {
    any: await ids({ section_id: 1, component_tipo: 'test36', tag_id: 3 }),
    test3: await ids({ section_id: 1, section_tipo: 'test3', component_tipo: 'test36', tag_id: 3 }),
    wild: await ids({ section_id: 1, component_tipo: 'test_6', tag_id: 3 }),
  };
}
console.log(JSON.stringify(out));
await closePools();
`;

async function runLeg(leg: 'P' | 'B' | 'T'): Promise<Record<string, unknown>> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			DB_POOL_MAX: '1',
			DB_STATEMENT_TIMEOUT_MS: '0',
			MCP_ENABLED: 'false',
			LEG: leg,
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.trim().split('\n').pop() ?? '';
	if (code !== 0 || !line.startsWith('{'))
		throw new Error(
			`driver leg ${leg} exited ${code}: ${stderr.slice(-2000)} ${stdout.slice(-500)}`,
		);
	return JSON.parse(line) as Record<string, unknown>;
}

type Loc = {
	section_tipo: string;
	section_id: string | number;
	component_tipo: string;
	tag_id: string | number;
};
const loc = (
	section_tipo: string,
	section_id: string | number,
	component_tipo: string,
	tag_id: string | number,
): Loc => ({ section_tipo, section_id, component_tipo, tag_id });

/** [table, term_id, indexation cell]. The decoys sort BEFORE the real matches (`a…` < `z…`). */
function termRows(): [string, string, string][] {
	const padding = Array.from({ length: 300 }, (_, i) => loc('test3', 1000 + i, 'test36', 9));
	const rows: [string, string, string][] = [];
	for (let i = 0; i < DECOYS; i++) {
		// The old coarse pre-filter's catch: section_id 1 AND tag_id 3 somewhere, never together.
		const cell = [loc('test3', '1', 'test36', '1'), ...padding, loc('test3', '9', 'test36', '3')];
		rows.push([TERMS_A, `a_decoy_${String(i).padStart(4, '0')}`, JSON.stringify(cell)]);
	}
	rows.push(
		[TERMS_B, 'z_match_strings', JSON.stringify([...padding, loc('test3', '1', 'test36', '3')])],
		[TERMS_B, 'z_match_numbers', JSON.stringify([loc('test3', 1, 'test36', 3)])],
		[TERMS_B, 'z_other_section', JSON.stringify([loc('test9', '1', 'test36', '3')])],
		[TERMS_B, 'z_trap_component', JSON.stringify([loc('test3', '1', 'test99', '3')])],
		[TERMS_B, 'z_trap_object', JSON.stringify(loc('test3', '1', 'test36', '3'))],
		[TERMS_B, 'z_trap_invalid', `[${JSON.stringify(loc('test3', '1', 'test36', '3'))}`],
		[TERMS_B, 'z_trap_null', 'null'],
	);
	return rows;
}

async function dropTables(): Promise<void> {
	const pool = getTargetPool(TARGET_DATABASE);
	for (const table of [SRC, TERMS_A, TERMS_B])
		await pool.unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
}

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [TARGET_DATABASE]);
	if (!existsSync(join(API_DIR, 'node_modules')))
		throw new Error(
			'publication/server_api/v2 has no node_modules — install it: bun install --frozen-lockfile --cwd publication/server_api/v2',
		);
	await dropTables();
	const pool = getTargetPool(TARGET_DATABASE);
	await pool.unsafe(
		`CREATE TABLE \`${SRC}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, transcription MEDIUMTEXT, PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (let i = 1; i <= SRC_ROWS; i++)
		await pool.unsafe(`INSERT INTO \`${SRC}\` VALUES (?, 'lg-eng', ?)`, [i, transcription(i)]);
	for (const table of [TERMS_A, TERMS_B])
		await pool.unsafe(
			`CREATE TABLE \`${table}\` (term_id VARCHAR(64) NOT NULL PRIMARY KEY, term VARCHAR(255), indexation MEDIUMTEXT) DEFAULT CHARSET=utf8mb4`,
			[],
		);
	for (const [table, termId, cell] of termRows())
		await pool.unsafe(`INSERT INTO \`${table}\` VALUES (?, ?, ?)`, [
			termId,
			`term ${termId}`,
			cell,
		]);
}, 120_000);

afterAll(async () => {
	await dropTables();
}, 60_000);

describe('Publication API v2: a read is bounded before it happens (W7 #5, #7)', () => {
	test('P: the probe measures exactly what the read returns', async () => {
		const result = (await runLeg('P')) as {
			probed: { rows: number; bytes: number };
			rows: number;
			bytes: number;
		};
		expect(result.rows).toBe(25);
		expect(result.probed).toEqual({ rows: result.rows, bytes: result.bytes });
	}, 30_000);

	test('B: an over-budget page is refused before the server ships it; a page that fits is read', async () => {
		const result = (await runLeg('B')) as {
			refused: { name?: string; status?: number };
			refusedSent: number;
			served: number;
			servedSent: number;
		};
		expect(result.refused).toEqual({ name: 'ResponseTooLargeError', status: 413 });
		// The 40 × 50 000-char page (~2–4 MB on the wire) was never shipped: only the probe's
		// one row and the status reads crossed.
		expect(result.refusedSent).toBeLessThan(20_000);
		expect(result.served).toBe(10);
		expect(result.servedSent).toBeGreaterThan(10 * TEXT_CHARS);
	}, 30_000);

	test('T: terms match ONE locator on every key, in SQL, past any candidate count', async () => {
		const result = (await runLeg('T')) as { any: string[]; test3: string[]; wild: string[] };
		expect(result.any).toEqual(['z_match_numbers', 'z_match_strings', 'z_other_section']);
		expect(result.test3).toEqual(['z_match_numbers', 'z_match_strings']);
		// A LIKE wildcard in the caller's component_tipo is matched literally, never as a pattern.
		expect(result.wild).toEqual([]);
	}, 60_000);
});
