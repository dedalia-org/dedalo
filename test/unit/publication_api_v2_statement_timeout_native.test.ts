/**
 * RCD-26 (audit 2026-11-27) — the Publication API v2's time bounds stop the DATABASE, not
 * just the client's wait. The REAL driver half of the package's own gate
 * (publication/server_api/v2/tests/statement-timeout.test.ts, DB-less).
 *
 * Before: `dbExecute` sent every statement bare. REQUEST_TIMEOUT_MS answered 504 through a
 * Promise.race that cannot cancel the handler, so the statement kept running on its pooled
 * connection; the MCP endpoint, exempt from the race, had no bound at all. Repeated slow
 * anonymous reads exhausted the pool.
 *
 * The situation: the lane's suite MariaDB (`requireSuiteMariadb`), the zzd situation's
 * first target database, and the API's REAL pool module run in a SUBPROCESS from its own
 * tree (it is an isolated app — never an engine import; see publication_api_v2_smoke) with
 * DB_POOL_MAX=1, so a statement still holding the one connection makes the next one WAIT.
 * The slow statement is `SELECT SLEEP(3)`; no table is read or written.
 *
 * Legs (each a measured outcome):
 *   S — per-statement bound alone (no request scope: the MCP case): the slow statement
 *       fails as a 504 TimeoutError near DB_STATEMENT_TIMEOUT_MS, and the next statement
 *       on the single connection answers at once.
 *   R — request deadline alone (DB_STATEMENT_TIMEOUT_MS=0): the request answers 504 at
 *       REQUEST_TIMEOUT_MS and the next statement answers at once — the server killed the
 *       abandoned statement at the deadline, it did not run on for 3 s.
 *   C — CONTROL: a fast bound statement with a `?` parameter returns its row unchanged.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const API_DIR = join(import.meta.dir, '..', '..', 'publication', 'server_api', 'v2');
/** The slow statement runs this long unless something kills it. */
const SLOW_SECONDS = 3;
const BOUND_MS = 300;

/** What the driver script prints: one entry per leg. */
interface LegResult {
	outcome: { name?: string; status?: number; rows?: unknown };
	elapsedMs: number;
	nextMs: number;
	nextRows: unknown;
}

/**
 * Runs in the API's own tree: the leg's statements through the REAL dbExecute, then one
 * fast statement on the same single-connection pool, timed.
 */
const DRIVER = `
import { dbExecute, closePools } from './src/db/pool';
import { raceWithTimeout } from './src/middleware/timeout';
const db = process.env.DB_NAMES;
const leg = process.env.LEG;
const slow = 'SELECT SLEEP(${SLOW_SECONDS}) AS s';
async function attempt(fn) {
  try { return { rows: await fn() }; }
  catch (error) { return { name: error?.name, status: error?.status }; }
}
const start = performance.now();
let outcome;
if (leg === 'S') outcome = await attempt(() => dbExecute(db, slow, [], 'bounded'));
if (leg === 'R') outcome = await attempt(() => raceWithTimeout(new Request('http://localhost/x'), async () => {
  await dbExecute(db, slow, [], 'bounded');
  return new Response('late');
}));
if (leg === 'C') outcome = await attempt(() => dbExecute(db, 'SELECT ? AS a', [7], 'bounded'));
const elapsedMs = performance.now() - start;
const before = performance.now();
const nextRows = await dbExecute(db, 'SELECT 1 AS one', [], 'bounded');
const nextMs = performance.now() - before;
console.log(JSON.stringify({ outcome, elapsedMs, nextMs, nextRows }));
await closePools();
`;

async function runLeg(leg: 'S' | 'R' | 'C', env: Record<string, string>): Promise<LegResult> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			// The suite server this process is ARMED at — socket only, no TCP fallback.
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			DB_POOL_MAX: '1',
			MCP_ENABLED: 'false',
			LEG: leg,
			...env,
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
	return JSON.parse(line) as LegResult;
}

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [TARGET_DATABASE]);
	if (!existsSync(join(API_DIR, 'node_modules')))
		throw new Error(
			'publication/server_api/v2 has no node_modules — install it: bun install --frozen-lockfile --cwd publication/server_api/v2',
		);
}, 120_000); // a cold suite MariaDB lane installs and starts a server

describe('RCD-26: the database stops when the bound fires', () => {
	test('S: DB_STATEMENT_TIMEOUT_MS kills the statement (no request scope — the MCP case)', async () => {
		const result = await runLeg('S', {
			DB_STATEMENT_TIMEOUT_MS: String(BOUND_MS),
			REQUEST_TIMEOUT_MS: '0',
		});
		expect(result.outcome).toEqual({ name: 'TimeoutError', status: 504 });
		expect(result.elapsedMs).toBeGreaterThanOrEqual(BOUND_MS - 50);
		expect(result.elapsedMs).toBeLessThan(SLOW_SECONDS * 1000 - 1000);
		// The one connection came back at once.
		expect(result.nextMs).toBeLessThan(1000);
		expect(result.nextRows).toEqual([{ one: 1 }]);
	}, 20_000);

	test('R: the request deadline also ends the abandoned statement', async () => {
		const result = await runLeg('R', {
			DB_STATEMENT_TIMEOUT_MS: '0',
			REQUEST_TIMEOUT_MS: String(BOUND_MS),
		});
		expect(result.outcome).toEqual({ name: 'TimeoutError', status: 504 });
		// The deadline is the ONLY bound here (DB_STATEMENT_TIMEOUT_MS=0), so it must be the
		// 300 ms one that answered — not an earlier abort that would satisfy the upper bound.
		expect(result.elapsedMs).toBeGreaterThanOrEqual(BOUND_MS - 50);
		expect(result.elapsedMs).toBeLessThan(SLOW_SECONDS * 1000 - 1000);
		// Old behaviour: the 504 came at the deadline but SLEEP held the only connection for
		// the full 3 s, so this waited ~2.7 s.
		expect(result.nextMs).toBeLessThan(1000);
		expect(result.nextRows).toEqual([{ one: 1 }]);
	}, 20_000);

	test('C: a fast bound statement with a ? parameter is served unchanged', async () => {
		const result = await runLeg('C', {
			DB_STATEMENT_TIMEOUT_MS: String(BOUND_MS),
			REQUEST_TIMEOUT_MS: '0',
		});
		expect(result.outcome).toEqual({ rows: [{ a: 7 }] });
		expect(result.nextRows).toEqual([{ one: 1 }]);
	}, 20_000);
});
